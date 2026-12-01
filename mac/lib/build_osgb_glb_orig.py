#!/usr/bin/env python3
"""Build a textured GLB from ContextCapture OSGB tiles with correct glTF UVs.

Read-only on the source OSGB tree. Writes only to the independent *_fixed directory.
Keeps source local metres (X east, Y north, Z up) relative to metadata.xml SRSOrigin.
Does not apply a GIS rebase, GPS-centroid transform, or glTF Y-up remapping.

Root cause fix vs the 20261125 L16 preview:
  OpenSceneGraph / OpenGL UVs have V=0 at the bottom of the image.
  glTF / GPU samplers have V=0 at the top. The previous exporter copied
  OSG UVs into TEXCOORD_0 unchanged, so many tiles sampled the black
  padding that ContextCapture stores in the upper half of the JPEG, and
  every tile's photo was vertically flipped — black rectangles and
  seams that cannot line up. This exporter writes v_gltf = 1 - v_osg.

Tile vertices are already in one shared local frame (no MatrixTransform
in the L16/L18 tile files). They are written as-is; the root node is
identity. A PositionAttitudeTransform exists in main.osgb as the parent
of 217 PagedLODs, but tile geometry already sits in the SRSOrigin-local
metre frame; no extra node matrix is applied.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import struct
from io import BytesIO
from pathlib import Path

import numpy as np
from PIL import Image

SRC = Path("/Users/dzfpjs/Downloads/OSGB")
OUT = Path("/Users/dzfpjs/Downloads/osgb_playback_assets_20261125_fixed")
SRS_ORIGIN = (398438.0, 3567701.0, 0.0)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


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
    # Keep the original if it is already smaller.
    return out if len(out) < len(jpeg) else jpeg


def pad4(n: int) -> int:
    return (4 - (n % 4)) % 4


def parse_lod(lod: int):
    files = sorted((SRC / "Data").glob(f"Tile_+*/*_L{lod}_*.osgb"))
    tiles = []
    for f in files:
        raw = f.read_bytes()
        v = parse_vec_array(raw, b"osg::Vec3Array", 3)
        uv = parse_vec_array(raw, b"osg::Vec2Array", 2)
        if v is None:
            raise SystemExit(f"vertex parse failed: {f}")
        idx = parse_indices(raw, len(v))
        if idx is None:
            raise SystemExit(f"index parse failed: {f}")
        if uv is None or len(uv) != len(v):
            raise SystemExit(f"uv parse failed: {f} uv={None if uv is None else len(uv)} v={len(v)}")
        if (uv < -1e-3).any() or (uv > 1 + 1e-3).any():
            raise SystemExit(f"uv out of 0-1: {f}")
        jpeg = extract_jpeg(raw)
        if not jpeg:
            raise SystemExit(f"jpeg missing: {f}")
        m = re.search(r"Tile_\+(\d+)_\+(\d+)", f.parent.name)
        # CRITICAL: OSG V=0 at bottom -> glTF V=0 at top
        uv_gltf = uv.copy()
        uv_gltf[:, 1] = 1.0 - uv[:, 1]
        tiles.append(
            {
                "path": str(f),
                "tile": f.parent.name,
                "file": f.name,
                "ix": int(m.group(1)),
                "iy": int(m.group(2)),
                "verts": v,
                "uvs_osg": uv,
                "uvs": uv_gltf,
                "idx": idx,
                "jpeg": jpeg,
            }
        )
    return tiles


def uv_black_fraction(tiles, flipped: bool) -> dict:
    """Fraction of UV samples that land on nearly-black JPEG texels."""
    fracs = []
    means = []
    for t in tiles:
        im = Image.open(BytesIO(t["jpeg"])).convert("RGB")
        a = np.asarray(im)
        h, w = a.shape[:2]
        lum = a.mean(2)
        uv = t["uvs_osg"].copy()
        # If flipped=True, use the glTF (1-V) convention against the image
        # (image row 0 is top, so glTF V=0 should sample row 0).
        if flipped:
            u = np.clip(uv[:, 0], 0, 1)
            v = np.clip(1.0 - uv[:, 1], 0, 1)
        else:
            u = np.clip(uv[:, 0], 0, 1)
            v = np.clip(uv[:, 1], 0, 1)
        px = np.clip((u * (w - 1)).astype(int), 0, w - 1)
        py = np.clip((v * (h - 1)).astype(int), 0, h - 1)
        fracs.append(float((lum[py, px] < 15).mean()))
        means.append(float(a[py, px].mean()))
    arr = np.array(fracs)
    return {
        "convention": "gltf_v0_top" if flipped else "osg_v0_bottom_written_directly",
        "uv_on_black_min": float(arr.min()),
        "uv_on_black_median": float(np.median(arr)),
        "uv_on_black_max": float(arr.max()),
        "sampled_texel_mean_median": float(np.median(means)),
    }


def write_glb(path: Path, tiles, lod: int, jpeg_quality: int):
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
        accessors.append(
            {"bufferView": uv_view, "componentType": 5126, "count": n, "type": "VEC2"}
        )
        uv_acc = len(accessors) - 1
        i_view = add_view(idx.tobytes(), 34963)
        accessors.append(
            {
                "bufferView": i_view,
                "componentType": 5125,
                "count": int(idx.size),
                "type": "SCALAR",
            }
        )
        idx_acc = len(accessors) - 1
        jpeg = recompress_jpeg(t["jpeg"], jpeg_quality)
        jpeg_bytes_orig += len(t["jpeg"])
        jpeg_bytes += len(jpeg)
        img_view = add_view(jpeg)
        images.append({"bufferView": img_view, "mimeType": "image/jpeg"})
        textures.append({"sampler": 0, "source": len(images) - 1})
        materials.append(
            {
                "name": t["tile"] if t["file"].endswith("_000.osgb") or "_L16_" in t["file"] else t["file"],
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
        "asset": {
            "version": "2.0",
            "generator": f"osgb L{lod} UV-flip exporter (Z-up local, no CRS rebase)",
        },
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": f"osgb_l{lod}_Zup", "mesh": 0}],
        "meshes": [{"name": f"osgb_l{lod}", "primitives": primitives}],
        "materials": materials,
        "textures": textures,
        "images": images,
        "samplers": [
            {
                "magFilter": 9729,
                "minFilter": 9987,
                "wrapS": 33071,
                "wrapT": 33071,
            }
        ],
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(blob)}],
        "extras": {
            "axis": "source OSGB local metres, X east, Y north, Z up; NOT default glTF Y-up. Vertices stored as-is; do not apply a second Y-up remap on import.",
            "uv_convention": "TEXCOORD_0 uses glTF (V=0 at image top). Source OSG V was flipped: v_gltf = 1 - v_osg.",
            "srsOrigin": list(SRS_ORIGIN),
            "lod": lod,
            "gis_transform_applied": False,
            "jpeg_quality_setting": jpeg_quality,
        },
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


def present_index_holes(tiles):
    have = {(t["ix"], t["iy"]) for t in tiles}
    xs = range(0, 13)
    ys = range(0, 20)
    missing = [(x, y) for x in xs for y in ys if (x, y) not in have]
    return missing, sorted(have)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--lod", type=int, default=18)
    ap.add_argument("--jpeg-quality", type=int, default=100, help="100 keeps source JPEGs")
    ap.add_argument("--fill-partial-with", type=int, default=0, help="If a tile at --lod covers much less than this LOD, use this LOD instead")
    args = ap.parse_args()
    lod = args.lod
    OUT.mkdir(parents=True, exist_ok=True)
    if SRC.resolve() in OUT.resolve().parents or OUT.resolve() == SRC.resolve():
        raise SystemExit("refusing to write into the OSGB source tree")

    tiles = parse_lod(lod)
    fill_lod = args.fill_partial_with
    fill_notes = []
    if fill_lod:
        base_span = {}
        # Use a complete lower LOD (usually 16 or 17) as coverage reference.
        ref = { (t["ix"], t["iy"]): t for t in parse_lod(fill_lod) }
        lower = { (t["ix"], t["iy"]): t for t in tiles }
        hybrid = []
        used = set()
        for key, tref in ref.items():
            vref = tref["verts"]
            sx = float(vref[:, 0].max() - vref[:, 0].min())
            sy = float(vref[:, 1].max() - vref[:, 1].min())
            t = lower.get(key)
            if t is None:
                hybrid.append(tref)
                fill_notes.append({"tile": tref["tile"], "reason": "missing at L%s, used L%s" % (lod, fill_lod)})
                continue
            vt = t["verts"]
            tx = float(vt[:, 0].max() - vt[:, 0].min())
            ty = float(vt[:, 1].max() - vt[:, 1].min())
            if tx < sx - 2.0 or ty < sy - 2.0:
                hybrid.append(tref)
                fill_notes.append({
                    "tile": tref["tile"],
                    "reason": "L%s only covers %.1fx%.1f m vs L%s %.1fx%.1f m; used L%s to avoid a hole" % (lod, tx, ty, fill_lod, sx, sy, fill_lod),
                })
            else:
                hybrid.append(t)
        tiles = hybrid
        print("HYBRID_FILL", len(fill_notes), "tiles replaced with L%s" % fill_lod)
    proof_wrong = uv_black_fraction(tiles, flipped=False)
    proof_fixed = uv_black_fraction(tiles, flipped=True)
    print("UV_PROOF_UNFLIPPED", json.dumps(proof_wrong))
    print("UV_PROOF_FLIPPED", json.dumps(proof_fixed))
    if proof_fixed["uv_on_black_median"] >= proof_wrong["uv_on_black_median"]:
        raise SystemExit("V-flip did not reduce black sampling; refusing to write")

    all_v = np.concatenate([t["verts"] for t in tiles], axis=0)
    all_i_count = int(sum(t["idx"].size for t in tiles))
    bbox_min = all_v.min(0).tolist()
    bbox_max = all_v.max(0).tolist()
    n_deg = 0
    area = 0.0
    n_nz_pos = n_nz_neg = 0
    gaps = []
    by = {(t["ix"], t["iy"]): t for t in tiles}
    for t in tiles:
        v, idx = t["verts"], t["idx"].reshape(-1, 3)
        p0, p1, p2 = v[idx[:, 0]], v[idx[:, 1]], v[idx[:, 2]]
        cr = np.cross(p1 - p0, p2 - p0)
        a = 0.5 * np.linalg.norm(cr, axis=1)
        n_deg += int((a <= 1e-12).sum())
        area += float(a.sum())
        n_nz_pos += int((cr[:, 2] > 0).sum())
        n_nz_neg += int((cr[:, 2] < 0).sum())
        t["_xmin"] = float(v[:, 0].min())
        t["_xmax"] = float(v[:, 0].max())
        t["_ymin"] = float(v[:, 1].min())
        t["_ymax"] = float(v[:, 1].max())
    for (ix, iy), t in by.items():
        if (ix + 1, iy) in by:
            gaps.append(by[(ix + 1, iy)]["_xmin"] - t["_xmax"])
        if (ix, iy + 1) in by:
            gaps.append(by[(ix, iy + 1)]["_ymin"] - t["_ymax"])
    gaps = np.array(gaps) if gaps else np.array([0.0])
    missing, have = present_index_holes(tiles)

    prefix = f"osgb_l{lod}_textured_Zup_local_to_SRSOrigin_UVflipped"
    if fill_lod:
        prefix = f"osgb_l{lod}_L{fill_lod}fill_textured_Zup_local_to_SRSOrigin_UVflipped"
    if args.jpeg_quality < 100:
        prefix += f"_q{args.jpeg_quality}"
    glb_path = OUT / f"{prefix}.glb"
    glb_bytes, jpeg_bytes, jpeg_bytes_orig = write_glb(glb_path, tiles, lod, args.jpeg_quality)
    print("WROTE", glb_path, glb_bytes)

    e0, n0, z0 = SRS_ORIGIN
    world_min = [e0 + bbox_min[0], n0 + bbox_min[1], z0 + bbox_min[2]]
    world_max = [e0 + bbox_max[0], n0 + bbox_max[1], z0 + bbox_max[2]]
    summary = {
        "kind": f"osgb_l{lod}_textured_uv_flipped",
        "source_root": str(SRC),
        "source_not_modified": True,
        "old_glb_not_overwritten": True,
        "gis_transform_applied": False,
        "lod": lod,
        "n_files": len(tiles),
        "n_tiles": len({t["tile"] for t in tiles}),
        "n_vertices": int(len(all_v)),
        "n_faces": all_i_count // 3,
        "n_degenerate_faces": n_deg,
        "triangle_area_sum_m2": area,
        "faces_nz_positive": n_nz_pos,
        "faces_nz_negative": n_nz_neg,
        "has_textures": True,
        "texture_format": "embedded JPEG from OSGB, one per tile file",
        "n_jpegs": len(tiles),
        "jpeg_bytes_embedded": int(jpeg_bytes),
        "jpeg_bytes_original": int(jpeg_bytes_orig),
        "jpeg_quality_setting": args.jpeg_quality,
        "uv_fix": "v_gltf = 1 - v_osg",
        "uv_proof_before_flip": proof_wrong,
        "uv_proof_after_flip": proof_fixed,
        "adjacency_bbox_gap_m": {
            "min": float(gaps.min()),
            "median": float(np.median(gaps)),
            "max": float(gaps.max()),
            "n_positive_gaps_gt_0_5m": int((gaps > 0.5).sum()),
            "note": "Negative values mean adjacent tiles overlap (typical ~0.4 m skirts). Positive would be a conversion hole.",
        },
        "missing_in_ix0-12_iy0-19": {
            "count": len(missing),
            "tiles": [f"Tile_+{x:03d}_+{y:03d}" for x, y in missing],
            "cause": "source Data/ has no directory for these indices; not a conversion omission",
        },
        "local_bbox_min": bbox_min,
        "local_bbox_max": bbox_max,
        "local_span_m": [bbox_max[i] - bbox_min[i] for i in range(3)],
        "axis": {
            "known": "Tile vertices are already in one shared local metre frame relative to SRSOrigin. No MatrixTransform in L16/L18 tile files. X east, Y north, Z up. Root GLB node is identity.",
            "unknown": "No vertical CRS / 1985 national height in metadata. No official EPSG code. Datum is written as WGS84-based TM CM 120, not CGCS2000 / EPSG:4548.",
        },
        "projected_if_Xeast_Ynorth": {
            "E_min": world_min[0],
            "E_max": world_max[0],
            "N_min": world_min[1],
            "N_max": world_max[1],
            "H_min": world_min[2],
            "H_max": world_max[2],
        },
        "partial_tiles_filled": fill_notes,
        "fill_partial_with_lod": fill_lod or None,
        "glb_path": str(glb_path),
        "glb_bytes": glb_bytes,
        "glb_sha256": sha256_file(glb_path),
        "readable": bool(np.isfinite(all_v).all()),
    }
    (OUT / f"{prefix}_build.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2)[:6000])
    print("BUILD_OK", glb_path)


if __name__ == "__main__":
    main()
