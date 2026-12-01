#!/usr/bin/env python3
"""Local product server: static player, OSGB import, live ingest.

Binds 127.0.0.1 only. Never writes into a source OSGB folder.
"""
from __future__ import annotations

import json
import mimetypes
import os
import sys
import threading
import time
import traceback
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

# Allow "python3 mac/product_server.py" and imports of sibling modules.
HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from live_hub import LiveHub
from rtsp_ingest import get_service

try:
    from osgb_import import inspect_osgb, convert_osgb, assert_not_inside_source, resolve_osgb_root
    OSGB_IMPORT_ERROR = ""
except Exception as exc:  # numpy / Pillow may be missing on the Windows bundled runtime
    inspect_osgb = convert_osgb = assert_not_inside_source = resolve_osgb_root = None  # type: ignore
    OSGB_IMPORT_ERROR = str(exc)

_candidate = HERE.parent / "dist"
if not (_candidate / "index.html").is_file() and (HERE / "dist" / "index.html").is_file():
    _candidate = HERE / "dist"
ROOT = Path(os.environ.get("DRONE_PROJECTOR_DIST", _candidate))
PATHS_FILE = HERE / "river_paths.json"
PORT = int(os.environ.get("DRONE_PROJECTOR_PORT", "47371"))

DEFAULTS = {
    "mesh": "",
    "video": "",
    "csv_dir": "/Users/dzfpjs/Downloads/河道录像与遥测/03_可读遥测",
    "xlsx": "/Users/dzfpjs/Downloads/河道录像与遥测/c640se相机内参.xlsx",
    "osgb_dir": "/Users/dzfpjs/Downloads/OSGB",
}


def cache_root() -> Path:
    if sys.platform == "darwin":
        return Path.home() / "Library/Application Support/DroneVideoProjector/osgb-cache"
    if os.name == "nt":
        return Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "DroneVideoProjector" / "osgb-cache"
    return Path.home() / ".local/share/DroneVideoProjector/osgb-cache"


def load_paths() -> dict[str, str]:
    paths = dict(DEFAULTS)
    if PATHS_FILE.exists():
        loaded = json.loads(PATHS_FILE.read_text(encoding="utf-8"))
        for key, value in loaded.items():
            if value:
                paths[key] = value
    return paths


PATHS = load_paths()
HUB = LiveHub()
INGEST = get_service()
JOBS: dict[str, dict] = {}
JOB_LOCK = threading.Lock()


def asset_file(kind: str) -> Path | None:
    bundled_osgb = ROOT / "playback" / "osgb" / "scene.glb"
    bundled_river = ROOT / "playback" / "river" / "scene.glb"
    bundled_video = ROOT / "playback" / "river" / "proxy.mp4"
    chosen = PATHS.get(kind) or ""
    if chosen:
        p = Path(chosen)
        if p.is_file():
            return p
    if kind == "mesh":
        if bundled_osgb.is_file():
            return bundled_osgb
        if bundled_river.is_file():
            return bundled_river
    if kind == "video" and bundled_video.is_file():
        return bundled_video
    if kind == "xlsx":
        p = Path(PATHS.get("xlsx") or "")
        if p.is_file():
            return p
        bundled = bundled_telemetry() / "c640se-intrinsics.xlsx"
        return bundled if bundled.is_file() else None
    return None


def bundled_telemetry() -> Path:
    return ROOT / "playback" / "telemetry"


def csv_files() -> list[Path]:
    folder = Path(PATHS.get("csv_dir") or "")
    if not folder.is_dir():
        folder = bundled_telemetry()
    if not folder.is_dir():
        return []
    return sorted(path for path in folder.iterdir() if path.suffix.lower() == ".csv" and path.is_file())


def replay_paths() -> dict:
    files = csv_files()
    out = {}
    for f in files:
        name = f.name.lower()
        text = f.read_text(encoding="utf-8-sig", errors="replace").splitlines()[0].lower() if f.is_file() else ""
        if "latitude_deg" in text or "gps" in name:
            out["gps"] = str(f)
        elif "raw_zyx" in text or "gimbal" in name or "云台" in f.name:
            out["gimbal"] = str(f)
        elif "fc_boot_ms" in text and "roll_deg" in text or "机身" in f.name or "body" in name:
            out["body"] = str(f)
        elif "time_unix_usec" in text or "授时" in f.name:
            out["timesync"] = str(f)
    return out


def preset() -> dict:
    mesh = asset_file("mesh")
    video = asset_file("video")
    xlsx = asset_file("xlsx")
    csvs = csv_files()
    osgb_dir = Path(PATHS.get("osgb_dir") or "")
    osgb = mesh is not None and "osgb" in mesh.as_posix().lower()
    notes = [
        "这是产品界面：可以打开示例、导入 OSGB（转换并缓存）、选择录像和轨迹，或配置实时视频接入。",
        "投影使用数据集 metadata 中的 SRS 和遥测，默认不加平移或航向改正。左右岸和垂直基准尚未配准，不能当作测量成果。",
        "示例网格是包内 OSGB L18（缺块用 L17 补），UV 已按 glTF 翻转。近距俯视，缩放限制约 40–640 米地面视野。",
    ]
    return {
        "meshUrl": "/api/asset/mesh" if mesh and mesh.is_file() else None,
        "videoUrl": "/api/asset/video" if video and video.is_file() else None,
        "xlsxUrl": "/api/asset/xlsx" if xlsx and xlsx.is_file() else None,
        "csvUrls": [f"/api/asset/csv/{i}" for i in range(len(csvs))],
        "frame": "osgb_z_up_tm_cm120" if osgb else "heightfield_y_up",
        "quality": "L18-L17fill-uvflipped" if osgb else "heightfield-1m",
        "notes": notes,
        "osgbDirExists": osgb_dir.is_dir(),
        "osgbDir": str(osgb_dir) if osgb_dir.is_dir() else "",
    }


def product_info() -> dict:
    osgb_dir = Path(PATHS.get("osgb_dir") or "")
    return {
        "name": "无人机录像地形投影",
        "mode": "local-product",
        "defaultOsgbPath": str(osgb_dir) if osgb_dir.is_dir() else "",
        "cacheRoot": str(cache_root()),
        "ffmpeg": bool(Path(os.path.expanduser("~/.local/bin/ffmpeg")).is_file()) or bool(__import__("shutil").which("ffmpeg")),
        "live": HUB.snapshot(),
        "ingest": INGEST.snapshot(),
    }




def list_caches() -> list[dict]:
    root = cache_root()
    if not root.is_dir():
        return []
    items = []
    for folder in sorted(root.iterdir()):
        glb = folder / "scene.glb"
        if not glb.is_file():
            continue
        build = {}
        if (folder / "build.json").is_file():
            try:
                build = json.loads((folder / "build.json").read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                build = {}
        items.append({
            "id": folder.name,
            "glbUrl": f"/api/osgb/cache/{folder.name}/scene.glb",
            "sourceUrl": f"/api/osgb/cache/{folder.name}/source.json" if (folder / "source.json").is_file() else None,
            "bytes": glb.stat().st_size,
            "crs": build.get("crs"),
            "lod": build.get("lod"),
            "n_tiles": build.get("n_tiles"),
            "source_root": build.get("source_root"),
        })
    return items


def start_import(body: dict) -> dict:
    path = str(body.get("path") or "").strip()
    if not path:
        raise ValueError("请填写 OSGB 目录或 metadata.xml 的路径。")
    lod = int(body.get("lod") or 18)
    fill = body.get("fillLod")
    fill_lod = int(fill) if fill not in (None, "", False) else None
    src = resolve_osgb_root(path)
    dest = cache_root() / time.strftime("%Y%m%d-%H%M%S")
    if body.get("cacheId"):
        dest = cache_root() / str(body["cacheId"])
    assert_not_inside_source(src, dest)
    job_id = uuid.uuid4().hex[:12]
    with JOB_LOCK:
        JOBS[job_id] = {"id": job_id, "status": "running", "progress": 0.0, "message": "排队", "cacheId": dest.name, "error": None}
    def run() -> None:
        def progress(frac: float, msg: str) -> None:
            with JOB_LOCK:
                JOBS[job_id]["progress"] = frac
                JOBS[job_id]["message"] = msg
        try:
            summary = convert_osgb(src, dest, lod=lod, fill_lod=fill_lod, progress=progress)
            with JOB_LOCK:
                JOBS[job_id].update({"status": "done", "progress": 1.0, "message": "完成", "summary": summary})
        except Exception as exc:
            with JOB_LOCK:
                JOBS[job_id].update({"status": "error", "error": str(exc), "message": str(exc)})
            traceback.print_exc()
    threading.Thread(target=run, daemon=True).start()
    return JOBS[job_id]



def cache_file(cache_id: str, name: str) -> Path | None:
    if "/" in cache_id or ".." in cache_id or "\\" in cache_id:
        return None
    if name not in {"scene.glb", "source.json", "build.json", "gapfill.glb"}:
        return None
    path = cache_root() / cache_id / name
    return path if path.is_file() else None


MIME_OVERRIDES = {
    ".css": "text/css",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".wasm": "application/wasm",
    ".glb": "model/gltf-binary",
    ".gltf": "model/gltf+json",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".json": "application/json",
    ".csv": "text/csv",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".m3u8": "application/vnd.apple.mpegurl",
    ".ts": "video/mp2t",
}


def file_mime(file: Path) -> str:
    ext = file.suffix.lower()
    if ext in MIME_OVERRIDES:
        return MIME_OVERRIDES[ext]
    return mimetypes.guess_type(file.name)[0] or "application/octet-stream"


def open_browser(url: str) -> None:
    try:
        if sys.platform == "win32":
            os.startfile(url)
        else:
            webbrowser.open(url)
    except Exception as exc:  # noqa: BLE001
        print(f"无法自动打开浏览器：{exc}")
        print(f"请手动在浏览器地址栏打开：{url}")
        print("不要用浏览器直接打开 dist\\index.html 或 dist/index.html。")



class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,PUT,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.end_headers()

    def do_PUT(self) -> None:  # noqa: N802
        # Frontend saves ingest config with PUT /api/ingest/config.
        self.do_POST()

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            self.send_error(400, "JSON 无效")
            return
        try:
            if INGEST.handle_http(self, body if isinstance(body, dict) else {}):
                return
            if path == "/api/osgb/inspect":
                if not inspect_osgb:
                    raise RuntimeError("本机运行时没有安装 numpy 和 Pillow，无法解析 OSGB。Mac 请使用系统 Python 3；Windows 嵌入式运行时可打开示例或已转换的 GLB 缓存。详情：%s" % OSGB_IMPORT_ERROR)
                self.send_json(inspect_osgb(body.get("path") or ""))
                return
            if path == "/api/osgb/import":
                if not convert_osgb:
                    raise RuntimeError("本机运行时没有安装 numpy 和 Pillow，无法转换 OSGB。%s" % OSGB_IMPORT_ERROR)
                self.send_json(start_import(body))
                return
            if path == "/api/live/connect":
                self.send_json(HUB.connect(body, replay_paths() if body.get("kind") == "replay-csv" else None))
                return
            if path == "/api/live/disconnect":
                HUB.disconnect()
                self.send_json(HUB.snapshot())
                return
        except (FileNotFoundError, ValueError, RuntimeError, OSError) as exc:
            self.send_json({"error": str(exc)}, status=400)
            return
        self.send_error(404)

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        if INGEST.handle_http(self):
            return
        if path == "/api/preset":
            self.send_json(preset())
            return
        if path == "/api/product":
            self.send_json(product_info())
            return
        if path == "/api/osgb/caches":
            self.send_json({"caches": list_caches(), "root": str(cache_root())})
            return
        if path.startswith("/api/osgb/jobs/"):
            job_id = path.rsplit("/", 1)[-1]
            with JOB_LOCK:
                job = JOBS.get(job_id)
            if not job:
                self.send_error(404)
                return
            self.send_json(job)
            return
        if path.startswith("/api/osgb/cache/"):
            parts = path.strip("/").split("/")
            # api osgb cache id name
            if len(parts) >= 5:
                found = cache_file(parts[3], parts[4])
                self.send_file(found)
                return
            self.send_error(404)
            return
        if path == "/api/asset/mesh":
            self.send_file(asset_file("mesh"))
            return
        if path == "/api/asset/video":
            self.send_file(asset_file("video"))
            return
        if path == "/api/asset/xlsx":
            self.send_file(asset_file("xlsx"))
            return
        if path.startswith("/api/asset/csv/"):
            try:
                index = int(path.rsplit("/", 1)[-1])
            except ValueError:
                self.send_error(404)
                return
            files = csv_files()
            if index < 0 or index >= len(files):
                self.send_error(404)
                return
            self.send_file(files[index])
            return
        if path == "/api/live/status":
            self.send_json(HUB.snapshot())
            return
        if path == "/api/live/events":
            self.send_sse()
            return
        if path.startswith("/api/live/hls/"):
            name = path.rsplit("/", 1)[-1]
            if not HUB.hls_dir or "/" in name or ".." in name:
                self.send_error(404)
                return
            self.send_file(HUB.hls_dir / name)
            return
        ingest_ui = {
            "/live-ingest": "live-ingest.html",
            "/live-ingest.html": "live-ingest.html",
            "/live-ingest.css": "live-ingest.css",
            "/live-ingest.js": "live-ingest.js",
        }
        if path in ingest_ui:
            self.send_file(HERE / "static" / ingest_ui[path])
            return
        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        file = (ROOT / rel).resolve()
        if ROOT.resolve() not in file.parents and file != ROOT.resolve():
            self.send_error(403)
            return
        self.send_file(file)

    def send_sse(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.end_headers()
        last = None
        try:
            while True:
                snap = HUB.snapshot()
                payload = json.dumps(snap, ensure_ascii=False)
                if payload != last:
                    self.wfile.write(f"data: {payload}\n\n".encode("utf-8"))
                    self.wfile.flush()
                    last = payload
                time.sleep(0.1)
        except (BrokenPipeError, ConnectionResetError, OSError):
            return

    def send_json(self, payload: dict, status: int = 200) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(raw)

    def send_file(self, file: Path | None) -> None:
        if file is None or not file.is_file():
            self.send_error(404)
            return
        size = file.stat().st_size
        mime = file_mime(file)
        start, end = 0, size - 1
        status = 200
        range_header = self.headers.get("Range")
        if range_header and range_header.startswith("bytes="):
            piece = range_header.split("=", 1)[1].split("-", 1)
            if piece[0]:
                start = int(piece[0])
            if len(piece) > 1 and piece[1]:
                end = int(piece[1])
            end = min(end, size - 1)
            if start > end or start < 0:
                self.send_error(416)
                return
            status = 206
        length = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        if file.suffix.lower() in {".html", ".htm"}:
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        else:
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        with file.open("rb") as handle:
            handle.seek(start)
            remaining = length
            while remaining:
                chunk = handle.read(min(1024 * 1024, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("%s\n" % (fmt % args))


def find_port(start: int) -> int:
    import socket
    for port in range(start, start + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind(("127.0.0.1", port))
            except OSError:
                continue
            return port
    raise SystemExit("找不到可用的本地端口。")


def main() -> None:
    INGEST.set_replay_paths(replay_paths())
    if not (ROOT / "index.html").is_file():
        raise SystemExit(f"缺少 {ROOT / 'index.html'}。请先构建或解压完整目录。")
    requested = PORT
    # If the requested port is taken (for example the previous player on 47341),
    # move to the next free one instead of crashing.
    port = find_port(requested)
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    url = f"http://127.0.0.1:{port}/?v=live-ops-20261130p"
    print(url)
    print("现场接入页：独立服务 http://127.0.0.1:47401/ ；也可打开 http://127.0.0.1:%s/live-ingest" % port)
    print("不要关闭这个窗口。看完后按 Ctrl+C 或关掉终端即可。")
    if os.environ.get("DRONE_PROJECTOR_NO_BROWSER") != "1":
        def _open_later() -> None:
            time.sleep(0.4)
            open_browser(url)

        threading.Thread(target=_open_later, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        HUB.disconnect()
        INGEST.disconnect()
        INGEST.simulator.stop()
        server.shutdown()


if __name__ == "__main__":
    main()
