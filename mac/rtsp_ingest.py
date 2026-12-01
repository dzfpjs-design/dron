#!/usr/bin/env python3
"""Multi-channel RTSP ingest: pull video + telemetry, remux to fMP4, forward to the player.

This is a local pull service. It does not invent a vendor cloud URL.
Users supply RTSP URLs and a separate telemetry endpoint.
Browsers cannot play RTSP, so each channel is remuxed to fragmented MP4
for Media Source Extensions (lower delay than 1-second HLS).
"""
from __future__ import annotations

import csv
import hmac
import json
import math
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import parse_qs, unquote, urlparse, urlunparse, quote

from mavlink import decode_messages
from lan_discover import LanDiscoverer, is_local_sim_rtsp, lan_ifaces

HERE = Path(__file__).resolve().parent
FFMPEG = shutil.which("ffmpeg") or os.path.expanduser("~/.local/bin/ffmpeg")
FFPROBE = shutil.which("ffprobe") or os.path.expanduser("~/.local/bin/ffprobe")
APP_SUPPORT = Path.home() / "Library/Application Support/DroneVideoProjector"
if sys.platform != "darwin":
    if os.name == "nt":
        APP_SUPPORT = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "DroneVideoProjector"
    else:
        APP_SUPPORT = Path.home() / ".local/share/DroneVideoProjector"
TOOLS = APP_SUPPORT / "tools"
CONFIG_PATH = APP_SUPPORT / "ingest-config.json"
PID_PATH = APP_SUPPORT / "rtsp-ingest.pid"
DEFAULT_PORT = int(os.environ.get("DRONE_INGEST_PORT", "47401"))
DEFAULT_RTSP_PORT = int(os.environ.get("DRONE_SIM_RTSP_PORT", "8554"))
DEFAULT_RTMP_PORT = int(os.environ.get("DRONE_SIM_RTMP_PORT", "1935"))
FIELD_MTX_YML = "mediamtx-field.yml"


def ffmpeg_ok() -> bool:
    return bool(FFMPEG) and Path(FFMPEG).is_file()


def mediamtx_bin() -> Path | None:
    for cand in (TOOLS / "mediamtx", Path("/opt/homebrew/bin/mediamtx"), Path("/usr/local/bin/mediamtx")):
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand
    found = shutil.which("mediamtx")
    return Path(found) if found else None


def lan_ipv4_addresses() -> list[str]:
    """Real LAN IPv4 addresses; skip loopback, link-local, CGNAT and utun/awdl/llw."""
    ips: list[str] = []
    for item in lan_ifaces():
        ip = str(item.get("ip") or "")
        iface = str(item.get("iface") or "").lower()
        if not ip or ip.startswith(("127.", "169.254.", "198.18.")):
            continue
        if iface.startswith(("utun", "awdl", "llw", "lo")):
            continue
        if ip not in ips:
            ips.append(ip)
    return ips


def preferred_lan_ip() -> str:
    ips = lan_ipv4_addresses()
    return ips[0] if ips else ""


def sanitize_rtmp_path(raw: str, allow_empty: bool = False) -> str:
    text = re.sub(r"[^A-Za-z0-9_-]+", "", str(raw or "").strip())
    if not text:
        return "" if allow_empty else "drone1"
    if text.lower().startswith("rtmp"):
        text = "drone1"
    # Never collide with the local demo publisher paths /ch1, /ch2, ...
    if re.fullmatch(r"ch\d+", text, flags=re.I):
        text = "drone" + re.sub(r"^ch", "", text, flags=re.I)
    return text[:48]


def allocate_rtmp_path(existing: list[dict], cid: str = "", suggested: str = "") -> str:
    used = {sanitize_rtmp_path(str(c.get("rtmpPath") or ""), allow_empty=True) for c in existing}
    used.discard("")
    if suggested:
        cand = sanitize_rtmp_path(suggested, allow_empty=True)
        if cand and cand not in used:
            return cand
    n = 1
    m = re.match(r"ch(\d+)$", str(cid or ""), flags=re.I)
    if m:
        n = int(m.group(1))
    while True:
        cand = f"drone{n}"
        if cand not in used:
            return cand
        n += 1


def republish_rtsp_url(path: str, rtsp_port: int | None = None) -> str:
    port = int(rtsp_port or DEFAULT_RTSP_PORT)
    return f"rtsp://127.0.0.1:{port}/{sanitize_rtmp_path(path)}"


def rtmp_push_url(path: str, ip: str = "", rtmp_port: int | None = None) -> str:
    host = ip or preferred_lan_ip() or "127.0.0.1"
    port = int(rtmp_port or DEFAULT_RTMP_PORT)
    return f"rtmp://{host}:{port}/{sanitize_rtmp_path(path)}"


def channel_has_video(ch: dict) -> bool:
    if str(ch.get("videoKind") or "") == "rtmp-push" and str(ch.get("rtmpPath") or "").strip():
        return True
    return bool(str(ch.get("rtspUrl") or "").strip())


def channel_has_telemetry(ch: dict) -> bool:
    if str(ch.get("telemetryKind") or "") in {"", "none"}:
        return False
    return bool(ch.get("telemetryEnabled"))


def is_real_channel(ch: dict) -> bool:
    if not isinstance(ch, dict):
        return False
    url = str(ch.get("rtspUrl") or "")
    if is_local_sim_rtsp(url) and str(ch.get("videoKind") or "") != "rtmp-push":
        return False
    return channel_has_video(ch) or channel_has_telemetry(ch)


def mediamtx_config_text(rtsp_port: int, rtmp_port: int) -> str:
    return "\n".join([
        "logLevel: warn",
        "logDestinations: [stdout]",
        f"rtspAddress: :{rtsp_port}",
        "rtmp: yes",
        f"rtmpAddress: :{rtmp_port}",
        "hls: no",
        "webrtc: no",
        "srt: no",
        "playback: no",
        "api: no",
        "metrics: no",
        "pprof: no",
        "paths:",
        "  all_others:",
        "",
    ])


def _pids_listening(port: int) -> list[tuple[int, str]]:
    try:
        out = subprocess.check_output(
            ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-Fpc"],
            text=True,
            stderr=subprocess.DEVNULL,
        )
    except (OSError, subprocess.CalledProcessError):
        return []
    found: list[tuple[int, str]] = []
    pid = 0
    cmd = ""
    for line in out.splitlines():
        if line.startswith("p"):
            if pid:
                found.append((pid, cmd))
            try:
                pid = int(line[1:])
            except ValueError:
                pid = 0
            cmd = ""
        elif line.startswith("c"):
            cmd = line[1:]
    if pid:
        found.append((pid, cmd))
    return found


class MediaMtxSupervisor:
    """Keep one MediaMTX that accepts RTMP :1935 and republishes RTSP :8554."""

    def __init__(self) -> None:
        self.proc: subprocess.Popen | None = None
        self.rtsp_port = DEFAULT_RTSP_PORT
        self.rtmp_port = DEFAULT_RTMP_PORT
        self.detail = "尚未启动。"
        self.lock = threading.Lock()

    def snapshot(self) -> dict:
        ips = lan_ipv4_addresses()
        return {
            "rtspPort": self.rtsp_port,
            "rtmpPort": self.rtmp_port,
            "rtspListening": _port_open(self.rtsp_port),
            "rtmpListening": _port_open(self.rtmp_port),
            "lanIps": ips,
            "preferredLanIp": ips[0] if ips else "",
            "detail": self.detail,
            "binary": bool(mediamtx_bin()),
        }

    def rtmp_ok(self) -> bool:
        return _port_open(self.rtsp_port) and _port_open(self.rtmp_port)

    def ensure(self) -> dict:
        with self.lock:
            return self._ensure_locked()

    def _cfg_path(self) -> Path:
        TOOLS.mkdir(parents=True, exist_ok=True)
        return TOOLS / FIELD_MTX_YML

    def _write_cfg(self) -> Path:
        path = self._cfg_path()
        path.write_text(mediamtx_config_text(self.rtsp_port, self.rtmp_port), encoding="utf-8")
        return path

    def _ensure_locked(self) -> dict:
        if self.rtmp_ok():
            self.detail = f"本机已在 RTMP :{self.rtmp_port} 接收推流，并在 RTSP :{self.rtsp_port} 转出。"
            return self.snapshot()
        bin_ = mediamtx_bin()
        if not bin_:
            self.detail = "没有 MediaMTX，无法在本机接收 RTMP 推流。"
            return self.snapshot()
        # RTSP is up but RTMP is not: restart only our MediaMTX so the new config can enable :1935.
        if _port_open(self.rtsp_port) and not _port_open(self.rtmp_port):
            ours = []
            for pid, cmd in _pids_listening(self.rtsp_port):
                if "mediamtx" in (cmd or "").lower():
                    ours.append(pid)
            if not ours:
                self.detail = f"端口 {self.rtsp_port} 已被其他程序占用，无法改开 RTMP 接收。"
                return self.snapshot()
            self._stop_pids(ours)
            time.sleep(0.25)
        if self.proc and self.proc.poll() is None and not self.rtmp_ok():
            self._stop_pids([self.proc.pid])
            self.proc = None
            time.sleep(0.2)
        cfg = self._write_cfg()
        if self.rtmp_ok():
            self.detail = f"本机已在 RTMP :{self.rtmp_port} 接收推流，并在 RTSP :{self.rtsp_port} 转出。"
            return self.snapshot()
        logf = open(TOOLS / "mediamtx-field.log", "ab")
        self.proc = subprocess.Popen([str(bin_), str(cfg)], stdout=logf, stderr=subprocess.STDOUT)
        deadline = time.time() + 5
        while time.time() < deadline:
            if self.proc.poll() is not None:
                self.detail = "MediaMTX 启动失败，见 tools/mediamtx-field.log"
                return self.snapshot()
            if self.rtmp_ok():
                break
            time.sleep(0.1)
        if self.rtmp_ok():
            self.detail = f"本机已在 RTMP :{self.rtmp_port} 接收推流，并在 RTSP :{self.rtsp_port} 转出。"
        else:
            self.detail = f"MediaMTX 已启动，但尚未同时监听 RTMP :{self.rtmp_port} 和 RTSP :{self.rtsp_port}。"
        return self.snapshot()

    def _stop_pids(self, pids: list[int]) -> None:
        for pid in pids:
            try:
                os.kill(pid, 15)
            except OSError:
                continue
        deadline = time.time() + 2
        alive = set(pids)
        while time.time() < deadline and alive:
            still = set()
            for pid in alive:
                try:
                    os.kill(pid, 0)
                    still.add(pid)
                except OSError:
                    pass
            alive = still
            if alive:
                time.sleep(0.05)
        for pid in alive:
            try:
                os.kill(pid, 9)
            except OSError:
                pass
        if self.proc and self.proc.pid in pids:
            self.proc = None


_MTX: MediaMtxSupervisor | None = None


def get_mtx() -> MediaMtxSupervisor:
    global _MTX
    if _MTX is None:
        _MTX = MediaMtxSupervisor()
    return _MTX


def ensure_mediamtx() -> dict:
    return get_mtx().ensure()


def redact_url(url: str) -> str:
    try:
        u = urlparse(url)
    except Exception:
        return "(invalid-url)"
    if u.password or u.username:
        host = u.hostname or ""
        if u.port:
            host = f"{host}:{u.port}"
        netloc = f"{u.username or ''}:***@{host}" if u.username else f"***@{host}"
        return urlunparse((u.scheme, netloc, u.path, u.params, u.query, u.fragment))
    return url


def inject_auth(url: str, username: str, password: str) -> str:
    if not username:
        return url
    u = urlparse(url)
    host = u.hostname or ""
    if u.port:
        host = f"{host}:{u.port}"
    netloc = f"{quote(username, safe='')}:{quote(password, safe='')}@{host}"
    return urlunparse((u.scheme, netloc, u.path, u.params, u.query, u.fragment))


def _num(row: dict, key: str) -> float:
    try:
        return float(row.get(key) or "nan")
    except (TypeError, ValueError):
        return float("nan")


def default_config() -> dict:
    return {
        "token": "",
        "channels": [
            default_channel("ch1", "无人机 1"),
            default_channel("ch2", "无人机 2"),
        ],
    }


def default_channel(cid: str, name: str) -> dict:
    return {
        "id": cid,
        "enabled": cid == "ch1",
        "name": name,
        "rtspUrl": "",
        "rtspTransport": "tcp",
        "username": "",
        "password": "",
        "transcode": "copy",
        "videoKind": "rtsp-pull",
        "rtmpPath": "",
        "telemetryKind": "mavlink-udp",
        "telemetryEnabled": False,
        "telemetryHost": "127.0.0.1",
        "telemetryPort": 14550,
        "telemetryUrl": "",
        "telemetryPath": "",
        "takeoffAltM": 3.0,
        "takeoffSpeedMps": 2.0,
        "groundHoldSec": 0.0,
        "simEastOffsetM": 0.0,
        "simNorthOffsetM": 0.0,
    }


def normalize_config(raw: dict | None) -> dict:
    base = default_config()
    if not raw:
        return base
    if isinstance(raw.get("token"), str):
        base["token"] = raw["token"]
    incoming = raw.get("channels")
    if not isinstance(incoming, list) or not incoming:
        return base
    channels = []
    seen = set()
    for i, item in enumerate(incoming[:32]):
        if not isinstance(item, dict):
            continue
        cid = str(item.get("id") or f"ch{i+1}")
        if cid in seen:
            n = 1
            while f"ch{n}" in seen:
                n += 1
            cid = f"ch{n}"
        seen.add(cid)
        ch = default_channel(cid, str(item.get("name") or f"无人机 {i+1}"))
        for key in ch:
            if key in item and item[key] is not None:
                ch[key] = item[key]
        ch["id"] = cid
        ch["enabled"] = bool(item.get("enabled", True))
        try:
            ch["telemetryPort"] = int(ch["telemetryPort"] or 14550)
        except (TypeError, ValueError):
            ch["telemetryPort"] = 14550
        for k in ("takeoffAltM", "takeoffSpeedMps", "groundHoldSec", "simEastOffsetM", "simNorthOffsetM"):
            try:
                ch[k] = float(ch[k] or 0)
            except (TypeError, ValueError):
                ch[k] = 0.0
        ch["rtmpPath"] = sanitize_rtmp_path(str(ch.get("rtmpPath") or ""), allow_empty=True)
        kind = str(item.get("videoKind") or ch.get("videoKind") or "").strip()
        if kind not in {"rtsp-pull", "rtmp-push", "none"}:
            kind = "rtmp-push" if ch["rtmpPath"] else "rtsp-pull"
        ch["videoKind"] = kind
        if kind == "rtmp-push" and ch["rtmpPath"] and not str(ch.get("rtspUrl") or "").strip():
            ch["rtspUrl"] = republish_rtsp_url(ch["rtmpPath"])
        if "telemetryEnabled" in item:
            ch["telemetryEnabled"] = bool(item.get("telemetryEnabled"))
        else:
            has_video = bool(str(ch.get("rtspUrl") or "").strip() or ch["rtmpPath"])
            ch["telemetryEnabled"] = has_video and str(ch.get("telemetryKind") or "none") not in {"", "none"}
        if str(ch.get("telemetryKind") or "") == "none":
            ch["telemetryEnabled"] = False
        channels.append(ch)
    if not channels:
        return base
    base["channels"] = channels
    return base


def public_config(cfg: dict) -> dict:
    out = json.loads(json.dumps(cfg))
    if out.get("token"):
        out["token"] = "***"
    for ch in out.get("channels") or []:
        if ch.get("password"):
            ch["password"] = "***"
        if ch.get("rtspUrl"):
            ch["rtspUrlPublic"] = redact_url(str(ch["rtspUrl"]))
        path = str(ch.get("rtmpPath") or "").strip()
        if str(ch.get("videoKind") or "") == "rtmp-push" and path:
            ch["rtmpPushUrl"] = rtmp_push_url(path)
    return out


def load_config() -> dict:
    if CONFIG_PATH.is_file():
        try:
            return normalize_config(json.loads(CONFIG_PATH.read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError):
            pass
    return default_config()


def save_config(cfg: dict) -> dict:
    cfg = normalize_config(cfg)
    APP_SUPPORT.mkdir(parents=True, exist_ok=True)
    # If the new payload masks a password, keep the previously saved one.
    if CONFIG_PATH.is_file():
        try:
            prev = normalize_config(json.loads(CONFIG_PATH.read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError):
            prev = default_config()
        if cfg.get("token") == "***":
            cfg["token"] = prev.get("token") or ""
        prev_by = {c["id"]: c for c in prev.get("channels") or []}
        for ch in cfg["channels"]:
            if ch.get("password") == "***":
                ch["password"] = (prev_by.get(ch["id"]) or {}).get("password") or ""
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(CONFIG_PATH, 0o600)
    except OSError:
        pass
    return cfg


def discover_replay_paths(csv_dir: str = "") -> dict:
    folders = []
    if csv_dir:
        folders.append(Path(csv_dir))
    folders.append(Path("/Users/dzfpjs/Downloads/河道录像与遥测/03_可读遥测"))
    out: dict[str, str] = {}
    for folder in folders:
        if not folder.is_dir():
            continue
        for f in sorted(folder.iterdir()):
            if f.suffix.lower() != ".csv" or not f.is_file():
                continue
            name = f.name.lower()
            try:
                header = f.read_text(encoding="utf-8-sig", errors="replace").splitlines()[0].lower()
            except OSError:
                header = ""
            if "latitude_deg" in header or "gps" in name:
                out["gps"] = str(f)
            elif "raw_zyx" in header or "gimbal" in name or "云台" in f.name:
                out["gimbal"] = str(f)
            elif ("fc_boot_ms" in header and "roll_deg" in header) or "机身" in f.name or "body" in name:
                out["body"] = str(f)
            elif "time_unix_usec" in header or "授时" in f.name:
                out["timesync"] = str(f)
        if out.get("gps"):
            return out
    return out


class Fmp4Broker:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.cond = threading.Condition(self.lock)
        self.init = b""
        self.fragments: deque[bytes] = deque(maxlen=8)
        self.seq = 0
        self.closed = False
        self.bytes_out = 0

    def reset(self) -> None:
        with self.cond:
            self.init = b""
            self.fragments.clear()
            self.seq = 0
            self.closed = False
            self.bytes_out = 0
            self.cond.notify_all()

    def set_init(self, data: bytes) -> None:
        with self.cond:
            self.init = data
            self.bytes_out += len(data)
            self.cond.notify_all()

    def add_frag(self, data: bytes) -> None:
        with self.cond:
            self.seq += 1
            self.fragments.append((self.seq, data))
            self.bytes_out += len(data)
            self.cond.notify_all()

    def close(self) -> None:
        with self.cond:
            self.closed = True
            self.cond.notify_all()

    def ready(self) -> bool:
        with self.lock:
            return bool(self.init)

    def subscribe(self, timeout: float = 0.5) -> Iterator[bytes]:
        with self.cond:
            while not self.init and not self.closed:
                self.cond.wait(timeout)
            if not self.init:
                return
            yield self.init
            pending = [data for seq, data in list(self.fragments)]
            seen = self.seq
        if pending:
            yield b"".join(pending)
        while True:
            with self.cond:
                while self.seq <= seen and not self.closed:
                    self.cond.wait(timeout)
                if self.seq <= seen and self.closed:
                    return
                pending = [data for seq, data in list(self.fragments) if seq > seen]
                seen = self.seq
            if pending:
                yield b"".join(pending)


def _box_size(buf: bytes) -> int:
    if len(buf) < 8:
        return 0
    size = int.from_bytes(buf[:4], "big")
    if size == 1:
        if len(buf) < 16:
            return 0
        size = int.from_bytes(buf[8:16], "big")
    return size


def feed_fmp4(broker: Fmp4Broker, stream, stop: threading.Event) -> None:
    buf = bytearray()
    init_parts: list[bytes] = []
    got_init = False
    pending_moof: bytes | None = None
    try:
        while not stop.is_set():
            chunk = stream.read(64 * 1024)
            if not chunk:
                break
            buf.extend(chunk)
            while True:
                size = _box_size(buf)
                typ = bytes(buf[4:8]) if len(buf) >= 8 else b""
                if size < 8 or len(buf) < size:
                    break
                box = bytes(buf[:size])
                del buf[:size]
                if not got_init:
                    init_parts.append(box)
                    types = {p[4:8] for p in init_parts}
                    if b"moov" in types:
                        broker.set_init(b"".join(init_parts))
                        got_init = True
                        init_parts = []
                    continue
                if typ in (b"moof",):
                    pending_moof = box
                elif typ in (b"mdat",) and pending_moof is not None:
                    broker.add_frag(pending_moof + box)
                    pending_moof = None
                else:
                    # styp / sidx / emsg between fragments
                    if pending_moof is None:
                        broker.add_frag(box)
    finally:
        broker.close()


class Channel:
    def __init__(self, cfg: dict, replay_paths: dict | None = None) -> None:
        self.id = str(cfg.get("id") or "ch")
        self.cfg = dict(cfg)
        self.replay_paths = replay_paths or {}
        self.lock = threading.Lock()
        self.status = "idle"
        self.detail = "未连接。"
        self.latest: dict = {}
        self.packets = 0
        self.errors = 0
        self.started_at = 0.0
        self.video_ready = False
        self.video_meta: dict = {}
        self.home_alt: float | None = None
        self.airborne = False
        self.takeoff_reason = ""
        self.stop = threading.Event()
        self.ffmpeg: subprocess.Popen | None = None
        self.threads: list[threading.Thread] = []
        self.broker = Fmp4Broker()
        self.retry_video = False

    def snapshot(self) -> dict:
        if self.broker.ready():
            self.mark_video_ready()
        with self.lock:
            latest = dict(self.latest) if self.latest else None
            cfg = self.cfg
            return {
                "id": self.id,
                "name": cfg.get("name") or self.id,
                "enabled": bool(cfg.get("enabled", True)),
                "status": self.status,
                "detail": self.detail,
                "packets": self.packets,
                "errors": self.errors,
                "latest": latest,
                "videoReady": self.video_ready,
                "videoMeta": dict(self.video_meta),
                "fmp4Url": f"/api/ingest/channels/{self.id}/fmp4" if self.video_ready or self.broker.ready() else None,
                "rtspUrlPublic": redact_url(str(cfg.get("rtspUrl") or "")),
                "videoKind": cfg.get("videoKind") or "rtsp-pull",
                "rtmpPath": cfg.get("rtmpPath") or "",
                "rtmpPushUrl": rtmp_push_url(str(cfg.get("rtmpPath") or "")) if str(cfg.get("videoKind") or "") == "rtmp-push" and str(cfg.get("rtmpPath") or "").strip() else "",
                "telemetryKind": cfg.get("telemetryKind"),
                "telemetryEnabled": bool(cfg.get("telemetryEnabled")),
                "uptimeSec": (time.time() - self.started_at) if self.started_at else 0,
                "airborne": self.airborne,
                "takeoffReason": self.takeoff_reason,
                "homeAltM": self.home_alt,
                "ffmpeg": ffmpeg_ok(),
            }

    def _note(self, status: str, detail: str) -> None:
        with self.lock:
            self.status = status
            self.detail = detail

    def push(self, sample: dict) -> None:
        with self.lock:
            self.latest = {**self.latest, **sample, "recv_unix": time.time(), "channel": self.id}
            self.packets += 1
            self._update_takeoff_locked()

    def _update_takeoff_locked(self) -> None:
        s = self.latest
        alt = s.get("alt_msl_m")
        speed = s.get("ground_speed_m_s")
        try:
            alt_f = float(alt) if alt is not None else float("nan")
        except (TypeError, ValueError):
            alt_f = float("nan")
        try:
            speed_f = float(speed) if speed is not None else float("nan")
        except (TypeError, ValueError):
            speed_f = float("nan")
        if self.home_alt is None and math.isfinite(alt_f):
            self.home_alt = alt_f
        lat = s.get("latitude_deg")
        lon = s.get("longitude_deg")
        try:
            pose_ok = all(math.isfinite(float(v)) for v in (lat, lon, alt_f))
        except (TypeError, ValueError):
            pose_ok = False
        alt_th = float(self.cfg.get("takeoffAltM") or 3.0)
        spd_th = float(self.cfg.get("takeoffSpeedMps") or 2.0)
        reasons = []
        if pose_ok and self.home_alt is not None and math.isfinite(alt_f) and (alt_f - self.home_alt) >= alt_th:
            reasons.append(f"相对起飞点高程 {alt_f - self.home_alt:.1f} m ≥ {alt_th:g} m")
        if math.isfinite(speed_f) and speed_f >= spd_th:
            reasons.append(f"地速 {speed_f:.2f} m/s ≥ {spd_th:g} m/s")
        if reasons and pose_ok:
            self.airborne = True
            self.takeoff_reason = "；".join(reasons)
        elif not self.airborne:
            self.takeoff_reason = "尚未识别起飞（位姿需有效，且高差或地速超过阈值）。"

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
        self.broker.close()
        self.video_ready = False
        self._note("idle", "已断开。")

    def connect(self) -> dict:
        self.disconnect()
        self.stop = threading.Event()
        self.broker = Fmp4Broker()
        self.packets = 0
        self.errors = 0
        self.latest = {}
        self.home_alt = None
        self.airborne = False
        self.takeoff_reason = ""
        self.video_meta = {}
        self.video_ready = False
        self.retry_video = False
        self.started_at = time.time()
        self.threads = []
        url = str(self.cfg.get("rtspUrl") or "").strip()
        video_kind = str(self.cfg.get("videoKind") or "rtsp-pull")
        telem_kind = str(self.cfg.get("telemetryKind") or "none")
        telem_on = bool(self.cfg.get("telemetryEnabled")) and telem_kind not in {"", "none"}
        if video_kind == "rtmp-push":
            path = sanitize_rtmp_path(str(self.cfg.get("rtmpPath") or self.id))
            self.cfg["rtmpPath"] = path
            self.cfg["rtspUrl"] = republish_rtsp_url(path)
            self._start_rtmp_video(path, self.cfg["rtspUrl"])
        elif url:
            self._start_video(url)
        elif telem_on:
            self._note("listening", "未填写视频地址，只接收遥测。")
        else:
            self._note("idle", "未填写视频或位置信息。")
        if telem_on:
            try:
                self._start_telemetry(telem_kind)
            except Exception as exc:
                self.errors += 1
                self._note("error", f"遥测启动失败：{exc}")
        return self.snapshot()

    def _start_video(self, url: str) -> None:
        if not url.lower().startswith("rtsp://"):
            self._note("error", "视频地址不是 rtsp://。请填写现场给出的 RTSP 地址，或改用 RTMP 推流。")
            return
        if not ffmpeg_ok():
            self._note("error", "本机没有 ffmpeg，无法把 RTSP 转成浏览器可播的 fMP4。")
            return
        self.retry_video = False
        self._note("connecting", f"正在从 {redact_url(url)} 拉流并转为 fMP4（{self.cfg.get('transcode') or 'copy'}）。尚未在真实飞机上验证。")
        self._spawn_ffmpeg(url, transport=str(self.cfg.get("rtspTransport") or "tcp"))

    def _start_rtmp_video(self, path: str, url: str) -> None:
        if not ffmpeg_ok():
            self._note("error", "本机没有 ffmpeg，无法把转出的 RTSP 转成浏览器可播的 fMP4。")
            return
        self.retry_video = True
        push = rtmp_push_url(path)
        self._note(
            "waiting-for-publisher",
            f"正在等待向本机推流。请把画面推到 {push} 。接入端会从本机转出的 RTSP 拉取。如果还没有开始推流，会继续等待，这不是服务器故障。",
        )
        t = threading.Thread(target=self._rtmp_pull_loop, args=(url, path), daemon=True)
        t.start()
        self.threads.append(t)

    def _vcodec_args(self) -> list[str]:
        transcode = str(self.cfg.get("transcode") or "copy")
        if transcode == "always":
            return [
                "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency",
                "-profile:v", "baseline", "-level", "3.1", "-pix_fmt", "yuv420p",
                "-bf", "0", "-g", "15", "-keyint_min", "15",
            ]
        return ["-c:v", "copy"]

    def _spawn_ffmpeg(self, url: str, transport: str = "tcp") -> None:
        prev = self.ffmpeg
        if prev and prev.poll() is None:
            prev.terminate()
            try:
                prev.wait(timeout=1.5)
            except Exception:
                prev.kill()
        authed = inject_auth(url, str(self.cfg.get("username") or ""), str(self.cfg.get("password") or ""))
        cmd = [
            FFMPEG, "-hide_banner", "-loglevel", "warning",
            "-rtsp_transport", transport,
            "-timeout", "2000000",
            "-fflags", "nobuffer", "-flags", "low_delay",
            "-i", authed,
            "-an", *self._vcodec_args(),
            "-f", "mp4",
            "-movflags", "frag_keyframe+empty_moov+default_base_moof",
            "pipe:1",
        ]
        self.ffmpeg = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
        )
        t_out = threading.Thread(target=self._pump_stdout, daemon=True)
        t_err = threading.Thread(target=self._pump_stderr, daemon=True)
        t_out.start()
        t_err.start()
        self.threads.extend([t_out, t_err])

    def _rtmp_pull_loop(self, url: str, path: str) -> None:
        ensure_mediamtx()
        while not self.stop.is_set():
            if not get_mtx().rtmp_ok():
                snap = ensure_mediamtx()
                if not get_mtx().rtmp_ok():
                    self._note("waiting-for-publisher", snap.get("detail") or "正在准备本机推流接收。")
                    self.stop.wait(1.0)
                    continue
            if not self.broker.ready():
                self.broker = Fmp4Broker()
            self._spawn_ffmpeg(url, transport="tcp")
            while not self.stop.is_set():
                proc = self.ffmpeg
                if proc is None or proc.poll() is not None:
                    break
                if self.broker.ready():
                    self.mark_video_ready()
                    if "等待推流" in (self.detail or "") or self.status == "waiting-for-publisher":
                        self._note("connected", f"已从本机转出的 RTSP 拉取画面（推流路径 {path}）。尚未在真实飞机上验证。")
                self.stop.wait(0.3)
            if self.stop.is_set():
                break
            if self.broker.ready():
                self.video_ready = False
                self.broker.close()
                self.broker = Fmp4Broker()
            push = rtmp_push_url(path)
            self._note(
                "waiting-for-publisher",
                f"尚未收到推流，或推流已中断。请把画面推到 {push} 。接入端会继续等待，这不是服务器故障。",
            )
            self.stop.wait(1.2)

    def _pump_stdout(self) -> None:
        assert self.ffmpeg and self.ffmpeg.stdout
        feed_fmp4(self.broker, self.ffmpeg.stdout, self.stop)
        if not self.stop.is_set() and self.status not in {"error"} and not self.retry_video:
            self._note("error", "视频拉流已结束。")

    def _pump_stderr(self) -> None:
        assert self.ffmpeg and self.ffmpeg.stderr
        lines: deque[str] = deque(maxlen=12)
        while not self.stop.is_set():
            line = self.ffmpeg.stderr.readline()
            if not line:
                break
            text = line.decode("utf-8", "replace").strip()
            if text:
                lines.append(text)
        if self.broker.ready():
            return
        if self.retry_video or self.status == "waiting-for-publisher":
            return
        if lines and not self.stop.is_set():
            self.errors += 1
            self._note("error", "ffmpeg：" + " | ".join(lines)[-400:])

    def mark_video_ready(self) -> None:
        if self.broker.ready() and not self.video_ready:
            self.video_ready = True
            if "error" not in self.status:
                self._note("connected" if self.status in {"connecting", "idle"} else self.status,
                           self.detail if "拉流" in self.detail else "视频 fMP4 已就绪。尚未在真实飞机上验证。")

    def _start_telemetry(self, kind: str) -> None:
        host = str(self.cfg.get("telemetryHost") or "127.0.0.1")
        port = int(self.cfg.get("telemetryPort") or 14550)
        if kind in {"replay-csv", "csv-file"}:
            paths = dict(self.replay_paths)
            custom = str(self.cfg.get("telemetryPath") or "")
            if custom:
                p = Path(custom)
                if p.is_dir():
                    paths = discover_replay_paths(custom)
                elif p.is_file():
                    paths = {**paths, "gps": str(p)}
            if not paths.get("gps"):
                raise RuntimeError("没有可用于回放的 GPS CSV。")
            self._note(self.status if self.status != "idle" else "replaying",
                       "正在用本机 CSV 回放遥测，这不是真实飞机。" + ((" " + self.detail) if self.detail else ""))
            t = threading.Thread(target=self._replay_csv, args=(paths,), daemon=True)
            t.start()
            self.threads.append(t)
            return
        if kind == "mavlink-udp":
            self._note(self.status if self.cfg.get("rtspUrl") else "listening",
                       f"正在监听 MAVLink UDP {host}:{port}。尚未在真实飞机上验证。")
            t = threading.Thread(target=self._udp_mavlink, args=(host, port), daemon=True)
        elif kind == "mavlink-tcp":
            self._note(self.status if self.cfg.get("rtspUrl") else "connecting",
                       f"正在连接 MAVLink TCP {host}:{port}。尚未在真实飞机上验证。")
            t = threading.Thread(target=self._tcp_mavlink, args=(host, port), daemon=True)
        elif kind == "json-lines":
            self._note(self.status if self.cfg.get("rtspUrl") else "listening",
                       f"正在监听 JSON 行 TCP {host}:{port}（使用本程序字段名）。")
            t = threading.Thread(target=self._tcp_json, args=(host, port), daemon=True)
        elif kind == "http-json":
            url = str(self.cfg.get("telemetryUrl") or "")
            if not url:
                raise RuntimeError("http-json 需要填写遥测 URL。")
            self._note(self.status if self.cfg.get("rtspUrl") else "connecting",
                       f"正在轮询 HTTP JSON 遥测 {redact_url(url)}。")
            t = threading.Thread(target=self._http_json, args=(url,), daemon=True)
        else:
            raise RuntimeError(f"未知遥测类型：{kind}")
        t.start()
        self.threads.append(t)

    def _udp_mavlink(self, host: str, port: int) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.bind((host, port))
            sock.settimeout(0.5)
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
            self.errors += 1
            self._note("error", f"UDP 监听失败：{exc}")
        finally:
            sock.close()

    def _tcp_mavlink(self, host: str, port: int) -> None:
        try:
            sock = socket.create_connection((host, port), timeout=5)
        except OSError as exc:
            self.errors += 1
            self._note("error", f"TCP 连接失败：{exc}")
            return
        sock.settimeout(0.5)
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
                self._note("error", "MAVLink TCP 已断开。")

    def _tcp_json(self, host: str, port: int) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((host, port))
            sock.listen(4)
            sock.settimeout(0.5)
            while not self.stop.is_set():
                try:
                    conn, _ = sock.accept()
                except socket.timeout:
                    continue
                conn.settimeout(0.5)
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
            self.errors += 1
            self._note("error", f"JSON 监听失败：{exc}")
        finally:
            sock.close()

    def _http_json(self, url: str) -> None:
        import urllib.request
        while not self.stop.is_set():
            try:
                with urllib.request.urlopen(url, timeout=2) as resp:
                    raw = resp.read()
                sample = json.loads(raw.decode("utf-8"))
                if isinstance(sample, dict):
                    sample.setdefault("type", "http-json")
                    self.push(sample)
            except Exception:
                self.errors += 1
            self.stop.wait(0.2)

    def _replay_csv(self, paths: dict) -> None:
        def load(path: Path) -> list[dict]:
            text = path.read_text(encoding="utf-8-sig")
            return list(csv.DictReader(text.splitlines()))

        gps = load(Path(paths["gps"])) if paths.get("gps") else []
        body = load(Path(paths["body"])) if paths.get("body") else []
        if not gps:
            self._note("error", "回放 CSV 里没有 GPS。")
            return

        def sec(row: dict) -> float:
            try:
                return float(row.get("seconds_from_record_command_second_approx") or 0)
            except ValueError:
                return 0.0

        gps = sorted(gps, key=sec)
        body_by: dict[float, list[dict]] = {}
        for row in body:
            body_by.setdefault(sec(row), []).append(row)
        hold = float(self.cfg.get("groundHoldSec") or 0)
        offset_e = float(self.cfg.get("simEastOffsetM") or 0)
        offset_n = float(self.cfg.get("simNorthOffsetM") or 0)
        t0 = time.time()
        start = sec(gps[0]) - hold
        i = 0
        self.status = "replaying"
        while not self.stop.is_set() and i < len(gps):
            now = start + (time.time() - t0)
            if now < sec(gps[0]):
                row = dict(gps[0])
                sample = self._row_to_sample(row, 0.0, offset_e, offset_n, held=True)
                self.push(sample)
                time.sleep(0.05)
                continue
            row = gps[i]
            if sec(row) > now:
                time.sleep(0.02)
                continue
            sample = self._row_to_sample(row, sec(row), offset_e, offset_n, held=False)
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
            self._note("idle", "CSV 回放结束。")

    def _row_to_sample(self, row: dict, seconds: float, offset_e: float, offset_n: float, held: bool) -> dict:
        lat = _num(row, "latitude_deg")
        lon = _num(row, "longitude_deg")
        if math.isfinite(lat) and math.isfinite(lon):
            if offset_n:
                lat = lat + offset_n / 110540.0
            if offset_e:
                lon = lon + offset_e / (111320.0 * max(0.2, math.cos(math.radians(lat))))
        speed = 0.0 if held else _num(row, "ground_speed_m_s")
        sample = {
            "type": "gps",
            "latitude_deg": lat,
            "longitude_deg": lon,
            "alt_msl_m": _num(row, "alt_msl_m"),
            "course_over_ground_deg": _num(row, "course_over_ground_deg"),
            "ground_speed_m_s": speed,
            "seconds_from_record": 0.0 if held else seconds,
            "source": "replay-csv",
        }
        if held:
            sample["sim_ground_hold"] = True
        notes = []
        if offset_e:
            notes.append(f"向东 {offset_e:g} m")
        if offset_n:
            notes.append(f"向北 {offset_n:g} m")
        if notes:
            sample["sim_note"] = "仅模拟：本路遥测" + "、".join(notes) + "，用于区分脚印，不是配准改正。"
        return sample


class Simulator:
    def __init__(self) -> None:
        self.publishers: list[subprocess.Popen] = []
        self.detail = "未启动。"
        self.running = False
        self.paths: list[str] = []
        self.rtsp_port = DEFAULT_RTSP_PORT

    def snapshot(self) -> dict:
        alive = self.running and any(p.poll() is None for p in self.publishers)
        return {
            "running": alive,
            "detail": self.detail,
            "paths": list(self.paths),
            "rtspPort": self.rtsp_port,
            "note": "这是本地模拟 RTSP，不是真实飞机或遥控器。",
        }

    def stop(self) -> None:
        for proc in self.publishers:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=2)
                except Exception:
                    proc.kill()
        self.publishers = []
        self.running = False
        self.paths = []
        self.detail = "模拟流已停止。"

    def start(self, video: str, channels: int = 3, rtsp_port: int = DEFAULT_RTSP_PORT) -> dict:
        self.stop()
        if not mediamtx_bin():
            raise RuntimeError("没有 MediaMTX，无法在本机发布模拟 RTSP。")
        if not ffmpeg_ok():
            raise RuntimeError("没有 ffmpeg，无法发布模拟 RTSP。")
        src = Path(video)
        if not src.is_file():
            raise RuntimeError(f"找不到模拟录像：{video}")
        self.rtsp_port = rtsp_port
        get_mtx().rtsp_port = rtsp_port
        snap = ensure_mediamtx()
        if not _port_open(rtsp_port):
            raise RuntimeError(snap.get("detail") or "MediaMTX 未在 RTSP 端口上监听。")
        n = max(1, min(8, int(channels)))
        n = max(1, min(8, int(channels)))
        paths = []
        font = _sim_font()
        colors = ("yellow", "cyan", "magenta", "white", "orange", "green", "red", "violet")
        for i in range(1, n + 1):
            name = f"ch{i}"
            url = f"rtsp://127.0.0.1:{rtsp_port}/{name}"
            label = f"无人机{i}"
            color = colors[(i - 1) % len(colors)]
            vf = _drawtext_filter(font, label, color) if font else None
            cmd = [
                FFMPEG, "-hide_banner", "-loglevel", "warning",
                "-re", "-stream_loop", "-1", "-i", str(src),
                "-an",
            ]
            if vf:
                cmd += ["-vf", vf]
            cmd += [
                "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency",
                "-profile:v", "baseline", "-level", "3.1", "-pix_fmt", "yuv420p",
                "-bf", "0", "-g", "15", "-keyint_min", "15",
                "-f", "rtsp", "-rtsp_transport", "tcp", url,
            ]
            pub_log = open(TOOLS / f"sim-pub-{name}.log", "ab", buffering=1)
            proc = subprocess.Popen(cmd, stdout=pub_log, stderr=subprocess.STDOUT)
            self.publishers.append(proc)
            paths.append(url)
        time.sleep(0.8)
        alive = [p for p in self.publishers if p.poll() is None]
        if not alive:
            self.stop()
            raise RuntimeError("模拟 RTSP 发布进程退出，见 Application Support/tools/sim-pub-*.log")
        self.paths = paths
        self.running = True
        self.detail = f"已在本机发布 {len(paths)} 路模拟 RTSP（循环播放代理录像，不是真机）。"
        return self.snapshot()


def listen_urls(port: int) -> list[str]:
    urls = [f"http://127.0.0.1:{port}/"]
    for ip in lan_ipv4_addresses():
        urls.append(f"http://{ip}:{port}/")
    return urls


def _sim_font() -> str:
    for cand in (
        Path("/System/Library/Fonts/STHeiti Medium.ttc"),
        Path("/System/Library/Fonts/Hiragino Sans GB.ttc"),
        Path("/Library/Fonts/Arial Unicode.ttf"),
        Path("/System/Library/Fonts/PingFang.ttc"),
    ):
        if cand.is_file():
            return str(cand)
    return ""


def _drawtext_filter(font: str, text: str, color: str) -> str:
    def esc(s: str) -> str:
        bs, colon, quote = chr(92), ':', chr(39)
        return (
            s.replace(bs, bs + bs)
            .replace(colon, bs + colon)
            .replace(quote, bs + quote)
            .replace('%', '%%')
        )
    return (
        'drawtext=fontfile=' + esc(font)
        + ':text=' + chr(39) + esc(text) + chr(39)
        + ':fontcolor=' + color
        + ':fontsize=36:x=20:y=20:box=1:boxcolor=black@0.55:boxborderw=8'
    )


def _sim_offsets(index_zero_based: int) -> tuple[float, float]:
    # Distinct sim-only footprints; not a registration correction.
    table = (
        (0.0, 0.0),
        (28.0, 0.0),
        (10.0, 28.0),
        (28.0, 28.0),
        (-28.0, 10.0),
        (0.0, -28.0),
        (40.0, -10.0),
        (-10.0, 40.0),
    )
    return table[index_zero_based % len(table)]


def _port_open(port: int, host: str = "127.0.0.1") -> bool:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(0.2)
    try:
        return sock.connect_ex((host, port)) == 0
    finally:
        sock.close()


def default_sim_video() -> str:
    root = HERE.parent
    for cand in (
        root / "dist" / "playback" / "river" / "proxy.mp4",
        root / "public" / "fixtures" / "fusion" / "proxy.mp4",
    ):
        if cand.is_file():
            return str(cand)
    return ""


class IngestService:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.config = load_config()
        self.channels: dict[str, Channel] = {}
        self.simulator = Simulator()
        self.discoverer = LanDiscoverer()
        self.replay_paths = discover_replay_paths()

    def set_replay_paths(self, paths: dict) -> None:
        self.replay_paths = paths or self.replay_paths

    def snapshot(self) -> dict:
        with self.lock:
            chans = [ch.snapshot() for ch in self.channels.values()]
            if not chans:
                chans = [{"id": c["id"], "name": c["name"], "enabled": c["enabled"], "status": "idle",
                          "detail": "未连接。", "packets": 0, "latest": None, "videoReady": False,
                          "fmp4Url": None, "airborne": False, "telemetryKind": c.get("telemetryKind")}
                         for c in self.config["channels"]]
            return {
                "status": "ok",
                "service": "rtsp-ingest",
                "port": DEFAULT_PORT,
                "bind": "0.0.0.0",
                "listenUrls": listen_urls(DEFAULT_PORT),
                "ffmpeg": ffmpeg_ok(),
                "mediamtx": bool(mediamtx_bin()),
                "config": public_config(self.config),
                "channels": chans,
                "simulator": self.simulator.snapshot(),
                "ingress": get_mtx().snapshot(),
                "aircraftConnected": False,
                "note": "没有在真实飞机或厂商云平台上验证。",
            }

    def health(self) -> dict:
        token_on = bool(str(self.config.get("token") or "").strip())
        with self.lock:
            connected = [
                {"id": ch.id, "name": ch.cfg.get("name") or ch.id, "videoReady": bool(ch.video_ready or ch.broker.ready()),
                 "status": ch.status}
                for ch in self.channels.values()
            ]
        return {
            "status": "ok",
            "service": "rtsp-ingest",
            "port": DEFAULT_PORT,
            "bind": "0.0.0.0",
            "listenUrls": listen_urls(DEFAULT_PORT),
            "ffmpeg": ffmpeg_ok(),
            "mediamtx": bool(mediamtx_bin()),
            "tokenRequired": token_on,
            "connectedCount": len(connected),
            "connected": connected if not token_on else [],
            "ingress": get_mtx().snapshot(),
            "note": "没有在真实飞机或厂商云平台上验证。令牌开启时，配置、连接、状态、事件和视频流都需要鉴权。",
        }

    def get_channel(self, cid: str) -> Channel | None:
        with self.lock:
            return self.channels.get(cid)

    def disconnect(self, cid: str | None = None) -> dict:
        with self.lock:
            if cid:
                ch = self.channels.get(cid)
                if ch:
                    ch.disconnect()
            else:
                for ch in self.channels.values():
                    ch.disconnect()
                self.channels = {}
        return self.snapshot()

    def connect(self, cfg: dict | None = None) -> dict:
        if cfg:
            merged = normalize_config({
                "token": cfg.get("token", self.config.get("token")),
                "channels": cfg.get("channels") or self.config.get("channels"),
            })
            # persist unless caller says otherwise
            if cfg.get("save", True):
                self.config = save_config(merged)
            else:
                self.config = merged
        else:
            self.config = load_config()
        self.disconnect()
        with self.lock:
            for item in self.config["channels"]:
                if not item.get("enabled", True):
                    continue
                ch = Channel(item, self.replay_paths)
                self.channels[ch.id] = ch
                ch.connect()
        return self.snapshot()

    def start_simulator(self, body: dict | None = None) -> dict:
        body = body or {}
        video = str(body.get("video") or default_sim_video())
        channels = int(body.get("channels") or 3)
        snap = self.simulator.start(video, channels=channels, rtsp_port=int(body.get("rtspPort") or DEFAULT_RTSP_PORT))
        # Build an in-memory connect config; do not overwrite a real-aircraft saved config
        # unless the caller asked to save.
        current = body.get("currentChannels")
        if not isinstance(current, list):
            current = list(self.config.get("channels") or [])
        paths = snap.get("paths") or []
        need = max(len(paths), 1)
        while len(current) < need:
            n = len(current) + 1
            current.append(default_channel(f"ch{n}", f"无人机 {n}"))
        sim_cfg = {"token": self.config.get("token") or "", "channels": []}
        hold = float(body.get("groundHoldSec") or 6.0)
        speed = float(body.get("takeoffSpeedMps") or 2.0)
        alt = float(body.get("takeoffAltM") or 3.0)
        for i, item in enumerate(current):
            cid = str((item or {}).get("id") or f"ch{i+1}")
            ch = default_channel(cid, str((item or {}).get("name") or f"无人机 {i+1}"))
            if isinstance(item, dict):
                for key in ch:
                    if key in item and item[key] is not None:
                        ch[key] = item[key]
                ch["id"] = cid
            if i < len(paths):
                ch["enabled"] = True
                ch["rtspUrl"] = paths[i]
                ch["telemetryKind"] = "replay-csv"
                ch["transcode"] = "copy"
                ch["groundHoldSec"] = hold
                ch["takeoffSpeedMps"] = speed
                ch["takeoffAltM"] = alt
                east, north = _sim_offsets(i)
                ch["simEastOffsetM"] = east
                ch["simNorthOffsetM"] = north
            elif not str(ch.get("rtspUrl") or "").strip():
                ch["enabled"] = False
            sim_cfg["channels"].append(ch)
        sim_cfg = normalize_config(sim_cfg)
        if body.get("save"):
            self.config = save_config(sim_cfg)
        else:
            self.config = sim_cfg
        if body.get("connect", True):
            # connect without re-saving
            self.disconnect()
            with self.lock:
                for item in self.config["channels"]:
                    if not item.get("enabled", True):
                        continue
                    ch = Channel(item, self.replay_paths)
                    self.channels[ch.id] = ch
                    ch.connect()
        out = self.snapshot()
        out["simulator"] = snap
        out["appliedConfig"] = public_config(self.config)
        return out

    def add_discovered(self, body: dict | None = None) -> dict:
        body = body or {}
        items: list[dict] = []
        ids = body.get("devices")
        if body.get("deviceId") and not ids:
            ids = [body.get("deviceId")]
        if ids:
            snap = self.discoverer.snapshot()
            by_id = {d["id"]: d for d in (snap.get("devices") or [])}
            for did in ids:
                dev = by_id.get(str(did))
                if not dev:
                    return {"error": f"没有这条查找结果：{did}", "config": public_config(self.config)}
                if not str(dev.get("rtspUrl") or "").strip():
                    return {"error": "这条结果还没有视频地址，不能一键加入。请改用手动添加并填写视频地址。", "config": public_config(self.config)}
                items.append(dev)
        else:
            video_kind = str(body.get("videoKind") or "rtsp-pull").strip() or "rtsp-pull"
            url = str(body.get("rtspUrl") or "").strip()
            rtmp_path = sanitize_rtmp_path(str(body.get("rtmpPath") or ""), allow_empty=True)
            telem_kind = str(body.get("telemetryKind") or "none").strip() or "none"
            telem_on = bool(body.get("telemetryEnabled")) and telem_kind not in {"", "none"}
            if video_kind == "rtmp-push":
                # path allocated later against the kept list
                url = url or ""
            elif video_kind == "none":
                url = ""
            if video_kind == "rtsp-pull" and not url and not telem_on:
                return {"error": "请至少填写视频（RTSP 拉流或 RTMP 推流）或位置信息中的一路。", "config": public_config(self.config)}
            if video_kind == "rtmp-push" and not telem_on:
                pass  # path is enough
            try:
                port = int(body.get("telemetryPort") or 14550)
            except (TypeError, ValueError):
                port = 14550
            items.append({
                "name": body.get("name") or "无人机",
                "videoKind": video_kind,
                "rtspUrl": url,
                "rtmpPath": rtmp_path,
                "telemetryHost": body.get("telemetryHost") or "127.0.0.1",
                "telemetryPort": port,
                "telemetryKind": telem_kind,
                "telemetryEnabled": telem_on,
                "telemetryUrl": str(body.get("telemetryUrl") or "").strip(),
                "telemetryPath": str(body.get("telemetryPath") or "").strip(),
            })
        # Persist only real aircraft; ignore in-memory demo publishers and empty placeholders.
        by_id = {}
        for src in (load_config().get("channels") or [], self.config.get("channels") or []):
            for c in src:
                if is_real_channel(c):
                    by_id[c["id"]] = c
        current = list(by_id.values())
        existing_urls = {str(c.get("rtspUrl") or "").strip() for c in current if str(c.get("rtspUrl") or "").strip()}
        existing_paths = {str(c.get("rtmpPath") or "").strip() for c in current if str(c.get("rtmpPath") or "").strip()}
        added: list[dict] = []
        for dev in items:
            video_kind = str(dev.get("videoKind") or "rtsp-pull")
            rtmp_path = sanitize_rtmp_path(str(dev.get("rtmpPath") or ""), allow_empty=True)
            url = str(dev.get("rtspUrl") or "").strip()
            if video_kind == "rtmp-push":
                cid_guess = ""
                rtmp_path = allocate_rtmp_path(current, cid=cid_guess, suggested=rtmp_path)
                url = republish_rtsp_url(rtmp_path)
            if url and url in existing_urls and video_kind != "rtmp-push":
                continue
            if video_kind == "rtmp-push" and rtmp_path in existing_paths:
                continue
            used = {c["id"] for c in current}
            n = 1
            while f"ch{n}" in used:
                n += 1
            cid = f"ch{n}"
            if video_kind == "rtmp-push":
                rtmp_path = allocate_rtmp_path(current, cid=cid, suggested=rtmp_path)
                url = republish_rtsp_url(rtmp_path)
            ch = default_channel(cid, str(dev.get("name") or f"无人机 {n}"))
            ch["enabled"] = True
            ch["videoKind"] = video_kind if video_kind in {"rtsp-pull", "rtmp-push", "none"} else "rtsp-pull"
            ch["rtspUrl"] = url
            ch["rtmpPath"] = rtmp_path if ch["videoKind"] == "rtmp-push" else ""
            host = str(dev.get("telemetryHost") or "").strip()
            ch["telemetryHost"] = host or "127.0.0.1"
            try:
                ch["telemetryPort"] = int(dev.get("telemetryPort") or 14550)
            except (TypeError, ValueError):
                ch["telemetryPort"] = 14550
            ch["telemetryKind"] = str(dev.get("telemetryKind") or "none")
            ch["telemetryEnabled"] = bool(dev.get("telemetryEnabled")) and ch["telemetryKind"] not in {"", "none"}
            ch["telemetryUrl"] = str(dev.get("telemetryUrl") or "").strip()
            ch["telemetryPath"] = str(dev.get("telemetryPath") or "").strip()
            if not channel_has_video(ch) and not channel_has_telemetry(ch):
                return {"error": "请至少填写视频（RTSP 拉流或 RTMP 推流）或位置信息中的一路。", "config": public_config(self.config)}
            current.append(ch)
            if url:
                existing_urls.add(url)
            if ch["rtmpPath"]:
                existing_paths.add(ch["rtmpPath"])
            added.append(ch)
        if not added:
            return {"error": "这些设备已经在列表里。", "ok": False, "added": [], "config": public_config(self.config)}
        cfg = {"token": self.config.get("token") or "", "channels": current}
        if body.get("save", True):
            self.config = save_config(cfg)
        else:
            self.config = normalize_config(cfg)
        return {"ok": True, "added": public_config({"token": "", "channels": added})["channels"], "config": public_config(self.config)}

    def authorized(self, handler: BaseHTTPRequestHandler) -> bool:

        token = str(self.config.get("token") or "")
        if not token:
            return True
        header = handler.headers.get("Authorization") or ""
        got = ""
        if header.lower().startswith("bearer "):
            got = header[7:].strip()
        if not got:
            q = parse_qs(urlparse(handler.path).query)
            got = (q.get("token") or [""])[0]
        return hmac.compare_digest(got, token)

    def handle_http(self, handler: BaseHTTPRequestHandler, body: dict | None = None) -> bool:
        parsed = urlparse(handler.path)
        path = unquote(parsed.path)
        method = handler.command
        ingest_paths = path.startswith("/api/ingest/") or path in {
            "/api/live/status", "/api/live/events", "/api/live/connect", "/api/live/disconnect",
        }
        if not ingest_paths:
            return False
        if method == "OPTIONS":
            _cors(handler, 204)
            return True
        if path == "/api/ingest/health" and method == "GET":
            _send_json(handler, self.health())
            return True
        if path in {"/api/ingest/ingress", "/api/ingest/rtmp"} and method in {"GET", "POST"}:
            # Preparing the local RTMP receiver is not a privileged action.
            _send_json(handler, {"ok": True, "ingress": ensure_mediamtx()})
            return True
        if not self.authorized(handler):
            _send_json(handler, {"error": "鉴权失败"}, 401)
            return True
        if path == "/api/ingest/status" and method == "GET":
            _send_json(handler, self.snapshot())
            return True
        if path == "/api/ingest/config" and method == "GET":
            _send_json(handler, {"config": public_config(load_config())})
            return True
        if path == "/api/ingest/config" and method in {"POST", "PUT"}:
            self.config = save_config(body or {})
            _send_json(handler, {"ok": True, "config": public_config(self.config)})
            return True
        if path in {"/api/ingest/connect", "/api/live/connect"} and method == "POST":
            payload = body or {}
            # Compatibility: old single-channel body {videoUrl, kind, host, port}
            if "videoUrl" in payload and "channels" not in payload:
                cfg = load_config()
                ch0 = cfg["channels"][0]
                ch0["enabled"] = True
                ch0["rtspUrl"] = str(payload.get("videoUrl") or ch0.get("rtspUrl") or "")
                ch0["telemetryKind"] = str(payload.get("kind") or ch0.get("telemetryKind") or "mavlink-udp")
                ch0["telemetryHost"] = str(payload.get("host") or ch0.get("telemetryHost") or "127.0.0.1")
                try:
                    ch0["telemetryPort"] = int(payload.get("port") or ch0.get("telemetryPort") or 14550)
                except (TypeError, ValueError):
                    pass
                payload = {"channels": cfg["channels"], "token": cfg.get("token") or "", "save": False}
            _send_json(handler, self.connect(payload))
            return True
        if path in {"/api/ingest/disconnect", "/api/live/disconnect"} and method == "POST":
            _send_json(handler, self.disconnect((body or {}).get("id")))
            return True
        if path == "/api/ingest/simulate/start" and method == "POST":
            try:
                _send_json(handler, self.start_simulator(body or {}))
            except Exception as exc:
                _send_json(handler, {"error": str(exc)}, 400)
            return True
        if path == "/api/ingest/simulate/stop" and method == "POST":
            self.simulator.stop()
            _send_json(handler, self.snapshot())
            return True
        if path == "/api/ingest/discover/start" and method == "POST":
            _send_json(handler, self.discoverer.start())
            return True
        if path in {"/api/ingest/discover", "/api/ingest/discover/status"} and method == "GET":
            _send_json(handler, self.discoverer.snapshot())
            return True
        if path == "/api/ingest/discover/stop" and method == "POST":
            _send_json(handler, self.discoverer.cancel())
            return True
        if path == "/api/ingest/discover/add" and method == "POST":
            try:
                _send_json(handler, self.add_discovered(body or {}))
            except Exception as exc:
                _send_json(handler, {"error": str(exc)}, 400)
            return True
        if path in {"/api/ingest/events", "/api/live/events", "/api/live/status", "/api/ingest/status"} and method == "GET":
            if path.endswith("/events"):
                self._send_sse(handler)
            else:
                _send_json(handler, self.snapshot() if path.startswith("/api/ingest") else self._legacy_status())
            return True
        if path.startswith("/api/ingest/channels/") and path.endswith("/fmp4") and method == "GET":
            cid = path.split("/")[4]
            self._send_fmp4(handler, cid)
            return True
        if path.startswith("/api/ingest/channels/") and path.endswith("/status") and method == "GET":
            cid = path.split("/")[4]
            ch = self.get_channel(cid)
            if not ch:
                _send_json(handler, {"error": f"没有通道 {cid}"}, 404)
            else:
                if ch.broker.ready():
                    ch.mark_video_ready()
                _send_json(handler, ch.snapshot())
            return True
        return False

    def _legacy_status(self) -> dict:
        snap = self.snapshot()
        ch = (snap.get("channels") or [None])[0] or {}
        return {
            "status": ch.get("status") or "idle",
            "detail": ch.get("detail") or "",
            "kind": ch.get("telemetryKind") or "",
            "videoUrl": ch.get("rtspUrlPublic") or "",
            "hlsUrl": None,
            "fmp4Url": ch.get("fmp4Url"),
            "packets": ch.get("packets") or 0,
            "errors": ch.get("errors") or 0,
            "latest": ch.get("latest"),
            "uptimeSec": ch.get("uptimeSec") or 0,
            "ffmpeg": ffmpeg_ok(),
            "aircraftConnected": False,
            "channels": snap.get("channels"),
        }

    def _send_sse(self, handler: BaseHTTPRequestHandler) -> None:
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
        handler.send_header("Cache-Control", "no-cache")
        handler.send_header("Connection", "keep-alive")
        handler.send_header("Access-Control-Allow-Origin", "*")
        handler.end_headers()
        last = ""
        try:
            while True:
                for ch in list(self.channels.values()):
                    if ch.broker.ready():
                        ch.mark_video_ready()
                payload = json.dumps(self.snapshot(), ensure_ascii=False)
                if payload != last:
                    handler.wfile.write(f"data: {payload}\n\n".encode("utf-8"))
                    handler.wfile.flush()
                    last = payload
                time.sleep(0.1)
        except (BrokenPipeError, ConnectionResetError, OSError):
            return

    def _send_fmp4(self, handler: BaseHTTPRequestHandler, cid: str) -> None:
        ch = self.get_channel(cid)
        if not ch:
            _send_json(handler, {"error": f"没有通道 {cid}"}, 404)
            return
        deadline = time.time() + 15
        while time.time() < deadline and not ch.broker.ready() and ch.status not in {"error", "idle"}:
            time.sleep(0.1)
        if ch.broker.ready():
            ch.mark_video_ready()
        if not ch.broker.ready():
            _send_json(handler, {"error": ch.detail or "视频尚未就绪"}, 503)
            return
        handler.send_response(200)
        handler.send_header("Content-Type", "video/mp4")
        handler.send_header("Transfer-Encoding", "chunked")
        handler.send_header("Cache-Control", "no-cache, no-store")
        handler.send_header("Access-Control-Allow-Origin", "*")
        handler.end_headers()
        try:
            for data in ch.broker.subscribe():
                if not data:
                    continue
                handler.wfile.write(f"{len(data):X}\r\n".encode("ascii") + data + b"\r\n")
                handler.wfile.flush()
            handler.wfile.write(b"0\r\n\r\n")
            handler.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            return


def _cors(handler: BaseHTTPRequestHandler, status: int = 204) -> None:
    handler.send_response(status)
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.send_header("Access-Control-Allow-Methods", "GET,POST,PUT,OPTIONS")
    handler.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
    handler.send_header("Access-Control-Max-Age", "600")
    handler.end_headers()


def _send_json(handler: BaseHTTPRequestHandler, payload: dict, status: int = 200) -> None:
    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(raw)))
    handler.send_header("Cache-Control", "no-cache")
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.end_headers()
    handler.wfile.write(raw)


_SERVICE: IngestService | None = None


def get_service() -> IngestService:
    global _SERVICE
    if _SERVICE is None:
        _SERVICE = IngestService()
    return _SERVICE


class IngestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_OPTIONS(self) -> None:  # noqa: N802
        get_service().handle_http(self)

    def do_GET(self) -> None:  # noqa: N802
        if get_service().handle_http(self):
            return
        if send_ingest_ui(self):
            return
        _send_json(self, {"error": "not found", "service": "rtsp-ingest"}, 404)

    def do_POST(self) -> None:  # noqa: N802
        self._write_body()

    def do_PUT(self) -> None:  # noqa: N802
        self._write_body()

    def _write_body(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            _send_json(self, {"error": "JSON 无效"}, 400)
            return
        if not get_service().handle_http(self, body if isinstance(body, dict) else {}):
            _send_json(self, {"error": "not found", "service": "rtsp-ingest"}, 404)

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write("%s\n" % (fmt % args))


STATIC_DIR = Path(__file__).resolve().parent / "static"
STATIC_MAP = {
    "/": "live-ingest.html",
    "/live-ingest": "live-ingest.html",
    "/index.html": "live-ingest.html",
    "/live-ingest.html": "live-ingest.html",
    "/live-ingest.css": "live-ingest.css",
    "/live-ingest.js": "live-ingest.js",
}


def send_ingest_ui(handler: BaseHTTPRequestHandler) -> bool:
    path = unquote(urlparse(handler.path).path)
    name = STATIC_MAP.get(path)
    if not name:
        return False
    file = STATIC_DIR / name
    if not file.is_file():
        return False
    raw = file.read_bytes()
    suffix = file.suffix.lower()
    mime = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
    }.get(suffix, "application/octet-stream")
    handler.send_response(200)
    handler.send_header("Content-Type", mime)
    handler.send_header("Content-Length", str(len(raw)))
    if suffix in {".html", ".htm"}:
        handler.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
    else:
        handler.send_header("Cache-Control", "no-cache")
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.end_headers()
    handler.wfile.write(raw)
    return True


def serve_standalone(port: int = DEFAULT_PORT) -> None:
    APP_SUPPORT.mkdir(parents=True, exist_ok=True)
    service = get_service()
    server = ThreadingHTTPServer(("0.0.0.0", port), IngestHandler)
    PID_PATH.write_text(str(os.getpid()), encoding="utf-8")
    urls = listen_urls(port)
    print("http://127.0.0.1:%s/" % port)
    for u in urls:
        print(u)
    ingress = ensure_mediamtx()
    print("现场接入页（本机）：http://127.0.0.1:%s/?v=live-field-20261130p  （也可用 /live-ingest）" % port)
    lan = [u for u in urls if "127.0.0.1" not in u]
    if lan:
        print("局域网配置页（后台显示端请填写）：%s" % "  ".join(lan))
    print("现场接入服务已在 0.0.0.0:%s 启动。支持 RTSP 拉流和 RTMP 推流，位置信息请单独填写。不要关闭本窗口。" % port)
    if ingress.get("rtmpListening"):
        ip = ingress.get("preferredLanIp") or "（填写本机局域网 IPv4）"
        print("本机 RTMP 接收 rtmp://%s:%s/<路径> ，转出 rtsp://127.0.0.1:%s/<路径>" % (ip, ingress.get("rtmpPort") or DEFAULT_RTMP_PORT, ingress.get("rtspPort") or DEFAULT_RTSP_PORT))
    else:
        print("MediaMTX RTMP 尚未就绪：%s" % (ingress.get("detail") or ""))
    print("三维播放器默认 http://127.0.0.1:47371/?v=live-ops-20261130p")
    print("没有接入真实飞机时，可在现场接入页点「用演示画面试一下」（默认三路可区分画面和脚印）。")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        service.disconnect()
        service.simulator.stop()
        server.shutdown()
    finally:
        try:
            if PID_PATH.is_file() and PID_PATH.read_text(encoding="utf-8").strip() == str(os.getpid()):
                PID_PATH.unlink()
        except OSError:
            pass


if __name__ == "__main__":
    serve_standalone()
