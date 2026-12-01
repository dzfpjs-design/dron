#!/usr/bin/env python3
"""Live video + telemetry ingest for the local player.

Video: user-supplied RTSP/HTTP/HLS URL. RTSP is remuxed with ffmpeg
because browsers cannot play RTSP directly. No default RTSP path is
invented for the C640-SE.

Telemetry:
  - mavlink-udp / mavlink-tcp: public MAVLink framing (X500 is documented
    as MAVLink-compatible; actual host/port must be provided)
  - json-lines: newline JSON using the same field names as the river CSVs
  - replay-csv: clocked replay of recorded CSVs + bundled video, for tests
    without the aircraft
"""
from __future__ import annotations

import csv
import json
import os
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path
from typing import Callable

from mavlink import decode_messages

FFMPEG = shutil.which("ffmpeg") or os.path.expanduser("~/.local/bin/ffmpeg")


class LiveHub:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.status = "idle"
        self.detail = "未连接。本机还没有接入真实飞机。"
        self.kind = ""
        self.video_url = ""
        self.hls_dir: Path | None = None
        self.ffmpeg: subprocess.Popen | None = None
        self.thread: threading.Thread | None = None
        self.stop = threading.Event()
        self.latest: dict = {}
        self.packets = 0
        self.errors = 0
        self.started_at = 0.0

    def snapshot(self) -> dict:
        with self.lock:
            return {
                "status": self.status,
                "detail": self.detail,
                "kind": self.kind,
                "videoUrl": self.video_url,
                "hlsUrl": "/api/live/hls/playlist.m3u8" if self.hls_dir and (self.hls_dir / "playlist.m3u8").is_file() else None,
                "packets": self.packets,
                "errors": self.errors,
                "latest": dict(self.latest) if self.latest else None,
                "uptimeSec": (time.time() - self.started_at) if self.started_at else 0,
                "ffmpeg": bool(FFMPEG) and Path(FFMPEG).is_file(),
                "aircraftConnected": False,
            }

    def push(self, sample: dict) -> None:
        with self.lock:
            self.latest = {**self.latest, **sample, "recv_unix": time.time()}
            self.packets += 1

    def disconnect(self) -> None:
        self.stop.set()
        proc = self.ffmpeg
        self.ffmpeg = None
        if proc and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except Exception:
                proc.kill()
        self.status = "idle"
        self.detail = "已断开。"
        self.kind = ""
        self.video_url = ""

    def connect(self, cfg: dict, replay_paths: dict | None = None) -> dict:
        self.disconnect()
        self.stop = threading.Event()
        self.packets = 0
        self.errors = 0
        self.latest = {}
        self.started_at = time.time()
        kind = str(cfg.get("kind") or "mavlink-udp")
        self.kind = kind
        self.video_url = str(cfg.get("videoUrl") or "")
        if self.video_url:
            self._start_video(self.video_url)
        if kind == "replay-csv":
            if not replay_paths:
                raise RuntimeError("没有可用于测试回放的 CSV。")
            self.status = "replaying"
            self.detail = "正在用本机录像和 CSV 测试实时通路，这不是真实飞机。"
            self.thread = threading.Thread(target=self._replay_csv, args=(replay_paths,), daemon=True)
            self.thread.start()
            return self.snapshot()
        host = str(cfg.get("host") or "127.0.0.1")
        port = int(cfg.get("port") or 14550)
        if kind == "mavlink-udp":
            self.status = "listening"
            self.detail = f"正在监听 MAVLink UDP {host}:{port}。尚未从真实 X500 验证。"
            self.thread = threading.Thread(target=self._udp_mavlink, args=(host, port), daemon=True)
            self.thread.start()
        elif kind == "mavlink-tcp":
            self.status = "connecting"
            self.detail = f"正在连接 MAVLink TCP {host}:{port}。尚未从真实 X500 验证。"
            self.thread = threading.Thread(target=self._tcp_mavlink, args=(host, port), daemon=True)
            self.thread.start()
        elif kind == "json-lines":
            self.status = "listening"
            self.detail = f"正在监听 JSON 行 TCP {host}:{port}（使用本程序字段名）。"
            self.thread = threading.Thread(target=self._tcp_json, args=(host, port), daemon=True)
            self.thread.start()
        else:
            raise RuntimeError(f"未知遥测类型：{kind}")
        return self.snapshot()

    def _start_video(self, url: str) -> None:
        lower = url.lower()
        if lower.startswith("http://") or lower.startswith("https://"):
            # Browser can often play HLS/MP4 directly; still expose the URL.
            self.video_url = url
            return
        if not lower.startswith("rtsp://"):
            return
        if not FFMPEG or not Path(FFMPEG).is_file():
            self.detail += " 本机没有 ffmpeg，无法把 RTSP 转成浏览器可播的 HLS。"
            return
        dest = Path.home() / "Library/Caches/DroneVideoProjector/live-hls"
        if os.name == "nt":
            dest = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "DroneVideoProjector" / "live-hls"
        if dest.exists():
            for old in dest.glob("*"):
                try:
                    old.unlink()
                except OSError:
                    pass
        dest.mkdir(parents=True, exist_ok=True)
        self.hls_dir = dest
        cmd = [
            FFMPEG, "-hide_banner", "-loglevel", "error",
            "-rtsp_transport", "tcp", "-i", url,
            "-an", "-c:v", "copy",
            "-f", "hls", "-hls_time", "1", "-hls_list_size", "8",
            "-hls_flags", "delete_segments+append_list+independent_segments",
            str(dest / "playlist.m3u8"),
        ]
        self.ffmpeg = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.detail += f" 已用 ffmpeg 把 RTSP 转到本地 HLS（{dest}）。"

    def _udp_mavlink(self, host: str, port: int) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.bind((host, port))
            sock.settimeout(0.5)
            self.status = "listening"
            buf = bytearray()
            while not self.stop.is_set():
                try:
                    data, _ = sock.recvfrom(4096)
                except socket.timeout:
                    continue
                except OSError:
                    break
                buf.extend(data)
                for msg in decode_messages(buf):
                    self.push(msg)
        except OSError as exc:
            self.status = "error"
            self.detail = f"UDP 监听失败：{exc}"
            self.errors += 1
        finally:
            sock.close()

    def _tcp_mavlink(self, host: str, port: int) -> None:
        try:
            sock = socket.create_connection((host, port), timeout=5)
        except OSError as exc:
            self.status = "error"
            self.detail = f"TCP 连接失败：{exc}"
            self.errors += 1
            return
        sock.settimeout(0.5)
        self.status = "connected"
        buf = bytearray()
        try:
            while not self.stop.is_set():
                try:
                    data = sock.recv(4096)
                except socket.timeout:
                    continue
                if not data:
                    break
                buf.extend(data)
                for msg in decode_messages(buf):
                    self.push(msg)
        finally:
            sock.close()
            if not self.stop.is_set():
                self.status = "error"
                self.detail = "MAVLink TCP 已断开。"

    def _tcp_json(self, host: str, port: int) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((host, port))
            sock.listen(1)
            sock.settimeout(0.5)
            self.status = "listening"
            while not self.stop.is_set():
                try:
                    conn, _ = sock.accept()
                except socket.timeout:
                    continue
                conn.settimeout(0.5)
                self.status = "connected"
                leftover = b""
                try:
                    while not self.stop.is_set():
                        try:
                            data = conn.recv(4096)
                        except socket.timeout:
                            continue
                        if not data:
                            break
                        leftover += data
                        while b"\n" in leftover:
                            line, leftover = leftover.split(b"\n", 1)
                            line = line.strip()
                            if not line:
                                continue
                            try:
                                sample = json.loads(line.decode("utf-8"))
                                if isinstance(sample, dict):
                                    sample.setdefault("type", "json")
                                    self.push(sample)
                            except json.JSONDecodeError:
                                self.errors += 1
                finally:
                    conn.close()
        except OSError as exc:
            self.status = "error"
            self.detail = f"JSON 监听失败：{exc}"
            self.errors += 1
        finally:
            sock.close()

    def _replay_csv(self, paths: dict) -> None:
        def load(path: Path) -> list[dict]:
            text = path.read_text(encoding="utf-8-sig")
            rows = list(csv.DictReader(text.splitlines()))
            return rows

        gps = load(Path(paths["gps"])) if paths.get("gps") else []
        body = load(Path(paths["body"])) if paths.get("body") else []
        if not gps:
            self.status = "error"
            self.detail = "回放 CSV 里没有 GPS。"
            return
        def sec(row: dict) -> float:
            try:
                return float(row.get("seconds_from_record_command_second_approx") or 0)
            except ValueError:
                return 0.0
        gps = sorted(gps, key=sec)
        body_by = {}
        for row in body:
            body_by.setdefault(sec(row), []).append(row)
        t0 = time.time()
        start = sec(gps[0])
        i = 0
        self.status = "replaying"
        while not self.stop.is_set() and i < len(gps):
            now = start + (time.time() - t0)
            row = gps[i]
            if sec(row) > now:
                time.sleep(0.02)
                continue
            sample = {
                "type": "gps",
                "latitude_deg": _num(row, "latitude_deg"),
                "longitude_deg": _num(row, "longitude_deg"),
                "alt_msl_m": _num(row, "alt_msl_m"),
                "course_over_ground_deg": _num(row, "course_over_ground_deg"),
                "seconds_from_record": sec(row),
                "source": "replay-csv",
            }
            bodies = body_by.get(sec(row)) or []
            if bodies:
                b = bodies[0]
                sample.update({
                    "type": "fused",
                    "roll_deg": _num(b, "roll_deg"),
                    "pitch_deg": _num(b, "pitch_deg"),
                    "yaw_deg": _num(b, "yaw_deg"),
                })
            self.push(sample)
            i += 1
        if not self.stop.is_set():
            self.status = "idle"
            self.detail = "CSV 回放结束。"


def _num(row: dict, key: str) -> float:
    try:
        return float(row.get(key) or "nan")
    except ValueError:
        return float("nan")
