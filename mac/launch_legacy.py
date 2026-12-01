#!/usr/bin/env python3
"""在 Mac 上打开融合播放。只需要系统自带的 Python 3，不需要 Node。

网格和录像留在本机路径里，不打进这个包。浏览器里的文件选择同样可以换任何 GLB 和 MP4。
"""

from __future__ import annotations

import json
import mimetypes
import os
import sys
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

PORT = int(os.environ.get("DRONE_PROJECTOR_PORT", "47341"))
ROOT = Path(__file__).resolve().parent.parent / "dist"
PATHS_FILE = Path(__file__).resolve().parent / "river_paths.json"

DEFAULTS = {
    "mesh": "",
    "video": "",
    "csv_dir": "/Users/dzfpjs/Downloads/河道录像与遥测/03_可读遥测",
    "xlsx": "/Users/dzfpjs/Downloads/河道录像与遥测/c640se相机内参.xlsx",
    "mesh_original": "/Users/dzfpjs/Downloads/river_mesh_20261122/full/river_approx_heightfield_NOT_3d_facades_full_0p25m.glb",
    "video_original": "/Users/dzfpjs/Downloads/河道录像与遥测/01_原始录像/20261119_162306_T.mp4",
    "osgb_dir": "/Users/dzfpjs/Downloads/OSGB",
}


def load_paths() -> dict[str, str]:
    paths = dict(DEFAULTS)
    if PATHS_FILE.exists():
        loaded = json.loads(PATHS_FILE.read_text(encoding="utf-8"))
        for key in DEFAULTS:
            if loaded.get(key):
                paths[key] = loaded[key]
    return paths


PATHS = load_paths()


def asset_file(kind: str) -> Path | None:
    bundled_osgb = ROOT / "playback" / "osgb" / "scene.glb"
    bundled_river = ROOT / "playback" / "river" / "scene.glb"
    bundled_video = ROOT / "playback" / "river" / "proxy.mp4"
    chosen = PATHS.get(kind) or ""
    if chosen:
        return Path(chosen)
    if kind == "mesh":
        if bundled_osgb.is_file():
            return bundled_osgb
        if bundled_river.is_file():
            return bundled_river
    if kind == "video" and bundled_video.is_file():
        return bundled_video
    if kind == "xlsx":
        return Path(PATHS["xlsx"])
    return None


def csv_files() -> list[Path]:
    folder = Path(PATHS["csv_dir"])
    if not folder.is_dir():
        return []
    return sorted(path for path in folder.iterdir() if path.suffix.lower() == ".csv" and path.is_file())


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        if path == "/api/preset":
            self.send_json(preset())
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
        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        file = (ROOT / rel).resolve()
        if ROOT.resolve() not in file.parents and file != ROOT.resolve():
            self.send_error(403)
            return
        self.send_file(file)

    def send_json(self, payload: dict) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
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
        mime = mimetypes.guess_type(file.name)[0] or "application/octet-stream"
        if file.suffix == ".js":
            mime = "text/javascript"
        if file.suffix == ".mjs":
            mime = "text/javascript"
        if file.suffix == ".wasm":
            mime = "application/wasm"
        if file.suffix == ".glb":
            mime = "model/gltf-binary"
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


def preset() -> dict:
    mesh = asset_file("mesh")
    video = asset_file("video")
    xlsx = asset_file("xlsx")
    csvs = csv_files()
    osgb_dir = Path(PATHS.get("osgb_dir") or "/Users/dzfpjs/Downloads/OSGB")
    osgb = mesh is not None and "osgb" in mesh.as_posix().lower()
    notes = [
        "默认网格是包内 OSGB L18 贴图（9 块不完整处用完整 L17），UV 已按 glTF 翻转。近距正上方俯视，地面视野约 320 m，屏幕上方朝北，不旋转，可滚轮放大。播放和拖进度时可见范围跟着当前视频投影脚印走，脚印保持在屏幕中央。坐标仍是文件 Z 向上，不是旧高度场。左右岸未配准。",
        "完整 L22 约 3.7 GB，这里没有整包载入。本机目录若存在，只在说明里标出路径。",
        "原片可用 river_paths.json 的 video 换成 4000×3000。mesh 可换成别的 GLB。",
        "GPS 使用文件所写的中央经线 120°。左右岸未配准，垂直基准未知。",
    ]
    if osgb_dir.is_dir():
        notes.append(f"本机 OSGB 目录存在：{osgb_dir}。当前播放的是包内 L18，不是把 L22 一次载入。")
    else:
        notes.append(f"本机未发现 {osgb_dir}。播放使用包内 L18。")
    if mesh is None or not mesh.is_file():
        notes.append(f"网格不在预设路径：{PATHS['mesh']}")
    if video is None or not video.is_file():
        notes.append(f"录像不在预设路径：{PATHS['video']}")
    return {
        "meshUrl": "/api/asset/mesh" if mesh and mesh.is_file() else None,
        "videoUrl": "/api/asset/video" if video and video.is_file() else None,
        "xlsxUrl": "/api/asset/xlsx" if xlsx and xlsx.is_file() else None,
        "csvUrls": [f"/api/asset/csv/{i}" for i in range(len(csvs))],
        "frame": "osgb_z_up_tm_cm120" if osgb else "heightfield_y_up",
        "quality": "L18-L17fill-uvflipped" if osgb else "heightfield-1m",
        "notes": notes,
    }


def main() -> None:
    if not (ROOT / "index.html").is_file():
        raise SystemExit(f"缺少 {ROOT / 'index.html'}。这个目录应和 dist 放在一起。")
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    url = f"http://127.0.0.1:{PORT}/"
    print(url)
    print("在页面里点「加载本机预设」。若路径不同，改 mac/river_paths.json 后重新运行。")
    webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.shutdown()


if __name__ == "__main__":
    main()
