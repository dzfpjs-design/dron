"""Honest LAN discovery for the field ingest service.

Looks for video ports, ONVIF WS-Discovery, and MAVLink UDP heartbeats on
the machine's real LAN interfaces. This is local LAN discovery, not a vendor cloud
lookup and does not invent device URLs.
"""
from __future__ import annotations

import ipaddress
import re
import socket
import struct
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.parse import urlparse

VIDEO_PORTS = (554, 8554, 8555, 10554, 15554)
MAVLINK_PORTS = (14550, 14540, 14580)
CONNECT_TIMEOUT = 0.35
SCAN_BUDGET_SEC = 14.0
CONCURRENCY = 48
ONVIF_LISTEN_SEC = 2.5
MAVLINK_LISTEN_SEC = 3.0

SKIP_PREFIXES = ("127.", "169.254.", "198.18.")
LOCAL_DEMO_PORTS = {8554}

_NOTE = (
    "这是本机局域网查找（常见视频端口、ONVIF 发现、MAVLink 心跳），"
    "不是某个飞机制造商的云端查询，也没有统一的云播放地址。"
)


def _is_skipped_ip(ip: str) -> bool:
    return any(ip.startswith(p) for p in SKIP_PREFIXES)


def lan_ifaces() -> list[dict]:
    """Return IPv4 LAN interfaces: iface, ip, prefix, network. Skips loopback, link-local, utun CGNAT."""
    import subprocess
    try:
        out = subprocess.check_output(["ifconfig"], text=True, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.CalledProcessError):
        return []
    found: list[dict] = []
    iface = ""
    skip_iface = False
    for line in out.splitlines():
        if line and not line[0].isspace() and ":" in line:
            iface = line.split(":", 1)[0].strip()
            low = iface.lower()
            skip_iface = low.startswith("lo") or low.startswith("utun") or low.startswith("awdl") or low.startswith("llw")
            continue
        if skip_iface or "inet " not in line:
            continue
        parts = line.split()
        try:
            ip = parts[parts.index("inet") + 1]
        except (ValueError, IndexError):
            continue
        if ip.startswith("addr:"):
            ip = ip[5:]
        if not ip or _is_skipped_ip(ip):
            continue
        mask = None
        if "netmask" in parts:
            raw = parts[parts.index("netmask") + 1]
            try:
                if raw.startswith("0x"):
                    mask = ipaddress.IPv4Address(int(raw, 16))
                else:
                    mask = ipaddress.IPv4Address(raw)
            except (ValueError, ipaddress.AddressValueError):
                mask = None
        prefix = 24
        if mask is not None:
            mask_int = int(mask)
            prefix = bin(mask_int).count("1") if mask_int else 24
        if prefix < 24:
            prefix = 24  # do not walk huge ranges
        if prefix > 30:
            continue
        try:
            net = ipaddress.IPv4Network(f"{ip}/{prefix}", strict=False)
        except ValueError:
            continue
        item = {"iface": iface, "ip": ip, "prefix": prefix, "network": str(net)}
        if item not in found:
            found.append(item)
    return found


def _hosts_to_scan(ifaces: list[dict]) -> tuple[list[str], list[str], list[str]]:
    self_ips = [i["ip"] for i in ifaces]
    seen_net: set[str] = set()
    hosts: list[str] = []
    nets: list[str] = []
    for info in ifaces:
        net = ipaddress.IPv4Network(info["network"], strict=False)
        if str(net) in seen_net:
            continue
        seen_net.add(str(net))
        nets.append(str(net))
        for host in net.hosts():
            ip = str(host)
            if _is_skipped_ip(ip):
                continue
            hosts.append(ip)
    return hosts, self_ips, nets


def _rtsp_options(ip: str, port: int, timeout: float = CONNECT_TIMEOUT) -> dict | None:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        if sock.connect_ex((ip, port)) != 0:
            return None
        url = f"rtsp://{ip}:{port}/"
        req = (
            f"OPTIONS {url} RTSP/1.0\r\n"
            f"CSeq: 1\r\n"
            f"User-Agent: DroneVideoProjector-discover\r\n"
            f"\r\n"
        ).encode("ascii")
        try:
            sock.sendall(req)
            data = sock.recv(1024) or b""
        except OSError:
            data = b""
        text = data.decode("latin-1", errors="replace")
        if text.startswith("RTSP/"):
            return {"ok": True, "banner": text.splitlines()[0][:120] if text else "", "url": url}
        # Port accepted a TCP connection but did not speak RTSP. Still a candidate if it is a common video port.
        return {"ok": False, "banner": "", "url": url, "open": True}
    finally:
        try:
            sock.close()
        except OSError:
            pass


def _probe_video(ip: str, port: int) -> dict | None:
    result = _rtsp_options(ip, port)
    if not result:
        return None
    confirmed = bool(result.get("ok"))
    return {
        "address": ip,
        "port": port,
        "rtspUrl": result["url"],
        "rtspConfirmed": confirmed,
        "banner": result.get("banner") or "",
    }


def _onvif_probe(ifaces: list[dict], stop: threading.Event) -> list[dict]:
    envelope = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope"'
        ' xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing"'
        ' xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"'
        ' xmlns:dn="http://www.onvif.org/ver10/network/wsdl">'
        "<e:Header>"
        f"<w:MessageID>uuid:{uuid.uuid4()}</w:MessageID>"
        "<w:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>"
        "<w:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>"
        "</e:Header>"
        "<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body>"
        "</e:Envelope>"
    ).encode("utf-8")
    hits: list[dict] = []
    seen: set[str] = set()
    deadline = time.time() + ONVIF_LISTEN_SEC
    sockets: list[socket.socket] = []
    try:
        for info in ifaces:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.settimeout(0.25)
            try:
                sock.bind((info["ip"], 0))
                sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(info["ip"]))
                sock.sendto(envelope, ("239.255.255.250", 3702))
                sockets.append(sock)
            except OSError:
                try:
                    sock.close()
                except OSError:
                    pass
        if not sockets:
            return []
        while time.time() < deadline and not stop.is_set():
            for sock in sockets:
                try:
                    data, addr = sock.recvfrom(8192)
                except socket.timeout:
                    continue
                except OSError:
                    continue
                text = data.decode("utf-8", errors="replace")
                xaddrs = re.findall(r"https?://[^\s<>\"]+", text)
                ip = addr[0] if addr else ""
                key = ip + "|" + ",".join(xaddrs[:2])
                if key in seen:
                    continue
                seen.add(key)
                hits.append({"address": ip, "xaddrs": xaddrs[:3], "source": "onvif-ws-discovery"})
    finally:
        for sock in sockets:
            try:
                sock.close()
            except OSError:
                pass
    return hits


def _mavlink_listen(stop: threading.Event) -> list[dict]:
    hits: list[dict] = []
    seen: set[str] = set()
    sockets: list[tuple[int, socket.socket]] = []
    notes: list[str] = []
    for port in MAVLINK_PORTS:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.settimeout(0.25)
        try:
            sock.bind(("0.0.0.0", port))
            sockets.append((port, sock))
        except OSError:
            notes.append(f"{port}")
            try:
                sock.close()
            except OSError:
                pass
    deadline = time.time() + MAVLINK_LISTEN_SEC
    try:
        while time.time() < deadline and not stop.is_set() and sockets:
            for port, sock in sockets:
                try:
                    data, addr = sock.recvfrom(2048)
                except socket.timeout:
                    continue
                except OSError:
                    continue
                if not data:
                    continue
                if data[0] not in (0xFE, 0xFD):  # MAVLink v1 / v2
                    continue
                ip = addr[0]
                if _is_skipped_ip(ip):
                    continue
                key = f"{ip}:{port}"
                if key in seen:
                    continue
                seen.add(key)
                hits.append({
                    "address": ip,
                    "port": port,
                    "source": "mavlink-udp",
                    "boundPort": port,
                })
    finally:
        for _, sock in sockets:
            try:
                sock.close()
            except OSError:
                pass
    return hits, notes


def _device_id(kind: str, address: str, port: int | None = None) -> str:
    extra = f"-{port}" if port else ""
    return f"{kind}-{address}{extra}"


class LanDiscoverer:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.thread: threading.Thread | None = None
        self.state: dict = self._idle()

    def _idle(self) -> dict:
        return {
            "status": "idle",
            "phase": "尚未查找。",
            "progress": 0,
            "elapsedSec": 0,
            "subnets": [],
            "selfAddresses": [],
            "methods": ["lan-rtsp", "onvif-ws-discovery", "mavlink-udp"],
            "note": _NOTE,
            "devices": [],
            "localDemo": [],
            "error": None,
            "startedAt": None,
            "finishedAt": None,
        }

    def snapshot(self) -> dict:
        with self.lock:
            return json_ready(self.state)

    def start(self) -> dict:
        with self.lock:
            if self.thread and self.thread.is_alive():
                return json_ready(self.state)
            self.stop = threading.Event()
            self.state = self._idle()
            self.state["status"] = "running"
            self.state["phase"] = "正在查找局域网中的无人机…"
            self.state["startedAt"] = time.time()
            self.thread = threading.Thread(target=self._run, name="lan-discover", daemon=True)
            self.thread.start()
            return json_ready(self.state)

    def cancel(self) -> dict:
        self.stop.set()
        with self.lock:
            if self.state.get("status") == "running":
                self.state["phase"] = "正在停止查找…"
        return self.snapshot()

    def _update(self, **kwargs) -> None:
        with self.lock:
            self.state.update(kwargs)
            started = self.state.get("startedAt")
            if started:
                self.state["elapsedSec"] = round(time.time() - started, 2)

    def _run(self) -> None:
        started = time.time()
        try:
            ifaces = lan_ifaces()
            hosts, self_ips, nets = _hosts_to_scan(ifaces)
            self._update(subnets=nets, selfAddresses=self_ips, phase="正在查找局域网中的无人机…")
            found_video: list[dict] = []
            local_demo: list[dict] = []
            onvif_hits: list[dict] = []
            mav_hits: list[dict] = []
            mav_busy: list[str] = []

            def video_scan() -> None:
                nonlocal found_video, local_demo
                if not hosts:
                    return
                jobs = [(ip, port) for ip in hosts for port in VIDEO_PORTS]
                total = max(len(jobs), 1)
                done = 0
                with ThreadPoolExecutor(max_workers=CONCURRENCY) as pool:
                    futs = {pool.submit(_probe_video, ip, port): (ip, port) for ip, port in jobs}
                    for fut in as_completed(futs):
                        if self.stop.is_set() or (time.time() - started) > SCAN_BUDGET_SEC:
                            for pending in futs:
                                pending.cancel()
                            break
                        done += 1
                        if done % 16 == 0 or done == total:
                            self._update(progress=min(0.9, done / total), phase="正在查找局域网中的无人机…")
                        try:
                            hit = fut.result()
                        except Exception:
                            hit = None
                        if not hit:
                            continue
                        ip, port = hit["address"], hit["port"]
                        if ip in self_ips and port in LOCAL_DEMO_PORTS:
                            local_demo.append(hit)
                            continue
                        found_video.append(hit)

            def onvif_scan() -> None:
                nonlocal onvif_hits
                try:
                    onvif_hits = _onvif_probe(ifaces, self.stop)
                except Exception:
                    onvif_hits = []

            def mav_scan() -> None:
                nonlocal mav_hits, mav_busy
                try:
                    mav_hits, mav_busy = _mavlink_listen(self.stop)
                except Exception:
                    mav_hits, mav_busy = [], []

            threads = [
                threading.Thread(target=video_scan, daemon=True),
                threading.Thread(target=onvif_scan, daemon=True),
                threading.Thread(target=mav_scan, daemon=True),
            ]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=SCAN_BUDGET_SEC + 1)

            devices = _merge_devices(found_video, onvif_hits, mav_hits, self_ips)
            demo = []
            for hit in local_demo:
                demo.append({
                    "id": _device_id("local-demo", hit["address"], hit["port"]),
                    "kind": "local-demo",
                    "name": "本机演示流",
                    "address": hit["address"],
                    "rtspUrl": hit["rtspUrl"],
                    "found": ["video"],
                    "localDemo": True,
                    "detail": "这是本机演示用的视频端口，不是现场查到的真机。",
                })
            status = "cancelled" if self.stop.is_set() else "done"
            if status == "cancelled":
                phase = "已停止查找。"
            elif devices:
                phase = f"在局域网里找到 {len(devices)} 个可加入的对象，需要确认后再加入。"
            else:
                phase = "没有在局域网里找到可加入的无人机。"
            self._update(
                status=status,
                phase=phase,
                progress=1,
                devices=devices,
                localDemo=demo,
                error=None,
                finishedAt=time.time(),
                mavlinkPortsBusy=mav_busy,
            )
        except Exception as exc:
            self._update(
                status="done",
                phase="查找过程出错。",
                progress=1,
                error=str(exc),
                finishedAt=time.time(),
            )


def _merge_devices(videos: list[dict], onvif: list[dict], mav: list[dict], self_ips: list[str]) -> list[dict]:
    by_ip: dict[str, dict] = {}

    def bucket(ip: str) -> dict:
        if ip not in by_ip:
            by_ip[ip] = {
                "address": ip,
                "rtspUrl": "",
                "rtspConfirmed": False,
                "telemetryHost": "",
                "telemetryPort": None,
                "found": [],
                "details": [],
                "onvif": False,
                "localSelf": ip in self_ips,
            }
        return by_ip[ip]

    for hit in videos:
        b = bucket(hit["address"])
        if not b["rtspUrl"] or (hit.get("rtspConfirmed") and not b["rtspConfirmed"]):
            b["rtspUrl"] = hit["rtspUrl"]
            b["rtspConfirmed"] = bool(hit.get("rtspConfirmed"))
        if "video" not in b["found"]:
            b["found"].append("video")
        if hit.get("rtspConfirmed"):
            b["details"].append(f"{hit['port']} 端口对 RTSP 探测有响应。")
        else:
            b["details"].append(f"{hit['port']} 端口是开放的常见视频端口，但没有明确的 RTSP 应答。加入后如需完整路径，请向现场补全。")

    for hit in onvif:
        ip = hit.get("address") or ""
        if not ip or _is_skipped_ip(ip):
            continue
        b = bucket(ip)
        b["onvif"] = True
        if "video" not in b["found"]:
            b["found"].append("video")
        b["details"].append("ONVIF 发现回应了这台设备。")
        if not b["rtspUrl"]:
            # Honest guess only as a starting candidate if 554 was not already probed into videos;
            # leave empty if we never confirmed a port. Prefer not inventing a path.
            pass

    for hit in mav:
        ip = hit.get("address") or ""
        if not ip or _is_skipped_ip(ip):
            continue
        b = bucket(ip)
        if "telemetry" not in b["found"]:
            b["found"].append("telemetry")
        b["telemetryHost"] = ip
        b["telemetryPort"] = int(hit.get("port") or 14550)
        b["details"].append(
            f"收到来自 {ip} 的 MAVLink 心跳（端口 {b['telemetryPort']}）。"
            "14550 是常见的 MAVLink 端口，请按地面站或飞控的实际设置填写。"
        )

    devices = []
    for ip, b in sorted(by_ip.items()):
        kind = "lan-video" if "video" in b["found"] else "lan-telemetry"
        found_bits = []
        if "video" in b["found"]:
            found_bits.append("视频")
        if "telemetry" in b["found"]:
            found_bits.append("位置信息")
        who = "本机局域网地址上的服务" if b["localSelf"] else f"{ip} 上的设备"
        detail = " ".join(b["details"]) if b["details"] else "在局域网中发现。"
        detail += " 需要确认后再加入。"
        devices.append({
            "id": _device_id(kind, ip, urlparse(b["rtspUrl"]).port if b["rtspUrl"] else b["telemetryPort"]),
            "kind": kind,
            "name": who,
            "address": ip,
            "rtspUrl": b["rtspUrl"],
            "telemetryHost": b["telemetryHost"] or (ip if "telemetry" in b["found"] else ""),
            "telemetryPort": b["telemetryPort"] or 14550,
            "telemetryKind": "mavlink-udp" if "telemetry" in b["found"] else "mavlink-udp",
            "found": b["found"],
            "foundLabel": "、".join(found_bits) or "未知",
            "localDemo": False,
            "localSelf": b["localSelf"],
            "canJoin": bool(b["rtspUrl"] or b["telemetryHost"]),
            "detail": detail,
            "note": _NOTE,
        })
    return devices


def json_ready(obj):
    import json
    return json.loads(json.dumps(obj, default=str))


def is_local_sim_rtsp(url: str) -> bool:
    """True only for the local demo publishers (paths like /ch1), not field RTMP republish paths."""
    if not url:
        return False
    u = urlparse(url.strip())
    host = (u.hostname or "").lower()
    port = u.port or (554 if (u.scheme or "").startswith("rtsp") else None)
    path = u.path or ""
    if not re.match(r"^/ch\d+/?$", path):
        return False
    if host in {"127.0.0.1", "localhost", "::1"}:
        return True
    return port == 8554
