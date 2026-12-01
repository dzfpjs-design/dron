#!/usr/bin/env python3
"""Read a ContextCapture OSGB tree and cache a textured GLB for the player.

Never writes into the source OSGB folder. SRS and SRSOrigin come from
metadata.xml. Does not apply CGCS2000 / CM 117 or any GPS rebase.
"""
from __future__ import annotations

import hashlib
import json
import re
import struct
import xml.etree.ElementTree as ET
from io import BytesIO
from pathlib import Path
from typing import Callable

import numpy as np
from PIL import Image

Progress = Callable[[float, str], None]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def resolve_osgb_root(path: str | Path) -> Path:
    raw = Path(path).expanduser()
    if not raw.exists():
        raise FileNotFoundError(f"找不到路径：{raw}")
    if raw.is_file() and raw.name.lower() == "metadata.xml":
        raw = raw.parent
    if (raw / "metadata.xml").is_file() and (raw / "Data").is_dir():
        return raw.resolve()
    if raw.name == "Data" and (raw.parent / "metadata.xml").is_file():
        return raw.parent.resolve()
    # Some exports put tiles directly under the folder.
    if (raw / "metadata.xml").is_file():
        return raw.resolve()
    raise FileNotFoundError(f"{raw} 里没有 metadata.xml。请选择含 metadata.xml 和 Data/ 的 OSGB 目录。")


def parse_metadata(root: Path) -> dict:
    text = (root / "metadata.xml").read_text(encoding="utf-8", errors="replace")
    tree = ET.fromstring(text)
    srs = ""
    origin = (0.0, 0.0, 0.0)
    for child in tree.iter():
        tag = child.tag.split("}")[-1]
        if tag == "SRS" and child.text:
            srs = child.text.replace("&quot;", '"')
        if tag == "SRSOrigin" and child.text:
            parts = [float(p.strip()) for p in child.text.split(",")]
            if len(parts) >= 3:
                origin = (parts[0], parts[1], parts[2])
    def param(name: str, default: float) -> float:
        m = re.search(r'PARAMETER\["' + re.escape(name) + r'",\s*([+-]?\d+(?:\.\d+)?)', srs)
        return float(m.group(1)) if m else default
    sph = re.search(r'SPHEROID\["[^"]*",\s*([0-9.]+),\s*([0-9.]+)', srs)
    return {
        "srs_wkt": srs,
        "origin_e": origin[0],
        "origin_n": origin[1],
        "origin_z": origin[2],
        "central_meridian_deg": param("Central_Meridian", 120.0),
        "false_easting_m": param("False_Easting", 500000.0),
        "false_northing_m": param("False_Northing", 0.0),
        "scale_factor": param("Scale_Factor", 1.0),
        "latitude_of_origin_deg": param("Latitude_Of_Origin", 0.0),
        "semi_major_m": float(sph.group(1)) if sph else 6378137.0,
        "inv_flattening": float(sph.group(2)) if sph else 298.257223563,
        "is_transverse_mercator": "Transverse_Mercator" in srs or "TRANSVERSE_MERCATOR" in srs.upper(),
    }


def list_lods(root: Path) -> dict[int, int]:
    data = root / "Data"
    counts: dict[int, int] = {}
    if not data.is_dir():
        return counts
    for f in data.glob("Tile_+*/*_L*_*.osgb"):
        m = re.search(r"_L(\d+)_", f.name)
        if not m:
            continue
        lod = int(m.group(1))
        counts[lod] = counts.get(lod, 0) + 1
    return dict(sorted(counts.items()))


def inspect_osgb(path: str | Path) -> dict:
    root = resolve_osgb_root(path)
    meta = parse_metadata(root)
    lods = list_lods(root)
    return {
        "root": str(root),
        "metadata": str(root / "metadata.xml"),
        "source_not_modified": True,
        "lods": lods,
        "tile_folders": sum(1 for p in (root / "Data").glob("Tile_+*") if p.is_dir()) if (root / "Data").is_dir() else 0,
        **meta,
        "note": "坐标从 metadata.xml 读取，不会自动改成 CGCS2000 或中央经线 117°。垂直基准若文件未写，则保持未知。",
    }


def parse_vec_array(raw: bytes, name: bytes, dim: int):
    i = raw.find(name)
    if i < 0:
        return None
    rel = len(name) + 23
    if i + rel + 4 > len(raw):
        return None
    count = struct.unpack_from("<I", raw, i + rel)[0]
    nbytes = count * dim * 4
    if count < 1 or count > 2_000_000 or i + rel + 4 + nbytes > len(raw):
        return None
    arr = np.frombuffer(raw, dtype="<f4", count=count * dim, offset=i + rel + 4)
    if arr.size != count * dim:
        return None
    a = arr.reshape(count, dim).astype(np.float64)
    if not np.isfinite(a).all() or np.abs(a).max() > 1e6:
        return None
    return a


def parse_indices(raw: bytes, nverts: int):
    i = raw.find(b"osg::DrawElementsUInt")
    if i < 0:
        return None
    for rel in range(len(b"osg::DrawElementsUInt"), 80):
        if i + rel + 4 > len(raw):
            break
        n = struct.unpack_from("<I", raw, i + rel)[0]
        if n < 3 or n % 3 or n > 5_000_000 or i + rel + 4 + n * 4 > len(raw):
            continue
        idx = np.frombuffer(raw, dtype="<u4", count=n, offset=i + rel + 4)
        if int(idx.min()) >= 0 and int(idx.max()) < nverts:
            return np.array(idx, dtype=np.uint32)
    return None


def extract_jpeg(raw: bytes):
    j0 = raw.find(b"\xff\xd8\xff")
    if j0 < 0:
        return None
    j1 = raw.find(b"\xff\xd9", j0)
    if j1 < 0:
        return None
    return raw[j0 : j1 + 2]


def recompress_jpeg(jpeg: bytes, quality: int) -> bytes:
    if quality >= 100:
        return jpeg
    im = Image.open(BytesIO(jpeg)).convert("RGB")
    buf = BytesIO()
    im.save(buf, format="JPEG", quality=quality, optimize=True, subsampling=0)
    out = buf.getvalue()
    return out if len(out) < len(jpeg) else jpeg


def pad4(n: int) -> int:
    return (4 - (n % 4)) % 4


def parse_lod(src: Path, lod: int):
    files = sorted((src / "Data").glob(f"Tile_+*/*_L{lod}_*.osgb"))
    tiles = []
    for f in files:
        raw = f.read_bytes()
        v = parse_vec_array(raw, b"osg::Vec3Array", 3)
        uv = parse_vec_array(raw, b"osg::Vec2Array", 2)
        if v is None:
            raise RuntimeError(f"顶点解析失败：{f}")
        idx = parse_indices(raw, len(v))
        if idx is None:
            raise RuntimeError(f"索引解析失败：{f}")
        if uv is None or len(uv) != len(v):
            raise RuntimeError(f"UV 解析失败：{f}")
        if (uv < -1e-3).any() or (uv > 1 + 1e-3).any():
            raise RuntimeError(f"UV 超出 0–1：{f}")
        jpeg = extract_jpeg(raw)
        if not jpeg:
            raise RuntimeError(f"缺少 JPEG：{f}")
        m = re.search(r"Tile_\+(\d+)_\+(\d+)", f.parent.name)
        uv_gltf = uv.copy()
        uv_gltf[:, 1] = 1.0 - uv[:, 1]
        tiles.append(
            {
                "path": str(f),
                "tile": f.parent.name,
                "file": f.name,
                "ix": int(m.group(1)) if m else 0,
                "iy": int(m.group(2)) if m else 0,
                "verts": v,
                "uvs": uv_gltf,
                "idx": idx,
                "jpeg": jpeg,
            }
        )
    return tiles


def write_glb(path: Path, tiles, jpeg_quality: int):
    bin_parts = []
    offset = 0
    buffer_views = []
    accessors = []
    images = []
    textures = []
    materials = []
    primitives = []

    def add_view(data: bytes, target=None):
        nonlocal offset
        padding = b"\x00" * pad4(len(data))
        start = offset
        bin_parts.append(data)
        bin_parts.append(padding)
        offset += len(data) + len(padding)
        view = {"buffer": 0, "byteOffset": start, "byteLength": len(data)}
        if target is not None:
            view["target"] = target
        buffer_views.append(view)
        return len(buffer_views) - 1

    jpeg_bytes = 0
    jpeg_bytes_orig = 0
    for t in tiles:
        v = t["verts"].astype("<f4")
        uv = t["uvs"].astype("<f4")
        idx = t["idx"].astype("<u4")
        v_view = add_view(v.tobytes(), 34962)
        n = len(v)
        accessors.append(
            {
                "bufferView": v_view,
                "componentType": 5126,
                "count": n,
                "type": "VEC3",
                "min": v.min(0).astype(float).tolist(),
                "max": v.max(0).astype(float).tolist(),
            }
        )
        pos_acc = len(accessors) - 1
        uv_view = add_view(uv.tobytes(), 34962)
        accessors.append({"bufferView": uv_view, "componentType": 5126, "count": n, "type": "VEC2"})
        uv_acc = len(accessors) - 1
        i_view = add_view(idx.tobytes(), 34963)
        accessors.append({"bufferView": i_view, "componentType": 5125, "count": int(idx.size), "type": "SCALAR"})
        idx_acc = len(accessors) - 1
        jpeg = recompress_jpeg(t["jpeg"], jpeg_quality)
        jpeg_bytes_orig += len(t["jpeg"])
        jpeg_bytes += len(jpeg)
        img_view = add_view(jpeg)
        images.append({"bufferView": img_view, "mimeType": "image/jpeg"})
        textures.append({"sampler": 0, "source": len(images) - 1})
        materials.append(
            {
                "name": t["tile"],
                "pbrMetallicRoughness": {
                    "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
                    "baseColorTexture": {"index": len(textures) - 1},
                    "metallicFactor": 0.0,
                    "roughnessFactor": 1.0,
                },
                "doubleSided": True,
                "alphaMode": "OPAQUE",
            }
        )
        primitives.append(
            {
                "attributes": {"POSITION": pos_acc, "TEXCOORD_0": uv_acc},
                "indices": idx_acc,
                "material": len(materials) - 1,
            }
        )

    blob = b"".join(bin_parts)
    gltf = {
        "asset": {"version": "2.0", "generator": "DroneVideoProjector-osgb-import"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": "osgb_z_up_local_to_SRSOrigin", "mesh": 0}],
        "meshes": [{"name": "osgb", "primitives": primitives}],
        "materials": materials,
        "textures": textures,
        "images": images,
        "samplers": [{"magFilter": 9729, "minFilter": 9987, "wrapS": 33071, "wrapT": 33071}],
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(blob)}],
    }
    json_bytes = json.dumps(gltf, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    json_bytes += b" " * pad4(len(json_bytes))
    blob += b"\x00" * pad4(len(blob))
    total = 12 + 8 + len(json_bytes) + 8 + len(blob)
    header = struct.pack("<III", 0x46546C67, 2, total)
    json_chunk = struct.pack("<II", len(json_bytes), 0x4E4F534A) + json_bytes
    bin_chunk = struct.pack("<II", len(blob), 0x004E4942) + blob
    path.write_bytes(header + json_chunk + bin_chunk)
    return path.stat().st_size, jpeg_bytes, jpeg_bytes_orig


def assert_not_inside_source(src: Path, dest: Path) -> None:
    dest = dest.resolve()
    src = src.resolve()
    if dest == src or src in dest.parents:
        raise RuntimeError("拒绝写入 OSGB 源目录。请把缓存写到源文件夹以外的位置。")


def convert_osgb(
    path: str | Path,
    out_dir: str | Path,
    lod: int = 18,
    fill_lod: int | None = 17,
    jpeg_quality: int = 100,
    progress: Progress | None = None,
) -> dict:
    def report(frac: float, msg: str) -> None:
        if progress:
            progress(frac, msg)

    src = resolve_osgb_root(path)
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    assert_not_inside_source(src, out)
    meta = parse_metadata(src)
    report(0.02, "已读取 metadata.xml")
    lods = list_lods(src)
    if lod not in lods:
        raise RuntimeError(f"源数据没有 L{lod} 瓦片。现有级别：{lods}")
    report(0.05, f"开始读取 L{lod}（{lods[lod]} 个文件）")
    tiles = parse_lod(src, lod)
    fill_notes = []
    used_fill = fill_lod if fill_lod and fill_lod in lods and fill_lod != lod else None
    if used_fill:
        report(0.45, f"读取 L{used_fill} 用于补缺块")
        ref = {(t["ix"], t["iy"]): t for t in parse_lod(src, used_fill)}
        lower = {(t["ix"], t["iy"]): t for t in tiles}
        hybrid = []
        for key, tref in ref.items():
            vref = tref["verts"]
            sx = float(vref[:, 0].max() - vref[:, 0].min())
            sy = float(vref[:, 1].max() - vref[:, 1].min())
            t = lower.get(key)
            if t is None:
                hybrid.append(tref)
                fill_notes.append({"tile": tref["tile"], "reason": f"L{lod} 缺失，用 L{used_fill}"})
                continue
            vt = t["verts"]
            tx = float(vt[:, 0].max() - vt[:, 0].min())
            ty = float(vt[:, 1].max() - vt[:, 1].min())
            if tx < sx - 2.0 or ty < sy - 2.0:
                hybrid.append(tref)
                fill_notes.append({
                    "tile": tref["tile"],
                    "reason": f"L{lod} 仅覆盖 {tx:.1f}×{ty:.1f} m，L{used_fill} 为 {sx:.1f}×{sy:.1f} m，改用 L{used_fill}",
                })
            else:
                hybrid.append(t)
        tiles = hybrid
    report(0.75, f"正在写入 GLB（{len(tiles)} 块）")
    glb_path = out / "scene.glb"
    glb_bytes, jpeg_bytes, jpeg_bytes_orig = write_glb(glb_path, tiles, jpeg_quality)
    all_v = np.concatenate([t["verts"] for t in tiles], axis=0)
    bbox_min = all_v.min(0).tolist()
    bbox_max = all_v.max(0).tolist()
    source = {
        "id": f"osgb-l{lod}" + (f"-L{used_fill}fill" if used_fill else "") + "-uvflipped",
        "file": "scene.glb",
        "axis": "z-up-x-east-y-north",
        "quality": f"OSGB L{lod}" + (f"（缺块用 L{used_fill} 补）" if used_fill else "") + "，UV 已按 glTF 约定翻转",
        "status": "preview-not-final",
        "crs": meta,
        "note": "顶点相对 SRSOrigin，Z 向上。显示时绕 X 转 -90°。未做 GIS 重投影。左右岸和垂直基准需另行配准。",
    }
    (out / "source.json").write_text(json.dumps(source, ensure_ascii=False, indent=2), encoding="utf-8")
    summary = {
        "kind": source["id"],
        "source_root": str(src),
        "source_not_modified": True,
        "gis_transform_applied": False,
        "lod": lod,
        "fill_partial_with_lod": used_fill,
        "partial_tiles_filled": fill_notes,
        "n_tiles": len({t["tile"] for t in tiles}),
        "n_vertices": int(len(all_v)),
        "n_faces": int(sum(t["idx"].size for t in tiles) // 3),
        "local_bbox_min": bbox_min,
        "local_bbox_max": bbox_max,
        "glb_path": str(glb_path),
        "glb_bytes": glb_bytes,
        "glb_sha256": sha256_file(glb_path),
        "jpeg_bytes_embedded": int(jpeg_bytes),
        "jpeg_bytes_original": int(jpeg_bytes_orig),
        "uv_fix": "v_gltf = 1 - v_osg",
        "crs": meta,
    }
    (out / "build.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    report(1.0, "转换完成")
    return summary
