import type { MeshBuffers } from "./glbEncode";
import { PLY_SAMPLE_AABB, estimateTrackOrigin, trackInLocalFrame, type LocalTrackSample, type OriginEstimate } from "./originEstimate";
import type { RiverTables } from "./types";

export interface RiverTestScene {
  estimate: OriginEstimate;
  samples: LocalTrackSample[];
  mesh: MeshBuffers;
  metadata: Record<string, unknown>;
}

/** 抽样包围盒里的测试河槽。不是高斯转成的表面。 */
export function buildRiverTestScene(tables: RiverTables): RiverTestScene {
  const estimate = estimateTrackOrigin(tables);
  const samples = trackInLocalFrame(tables, estimate);
  const mesh = envelopeMesh(samples);
  return {
    estimate,
    samples,
    mesh,
    metadata: {
      label: "河道估计测试网格",
      kind: "ply_sample_envelope",
      converted_from_gaussians: false,
      reason: "本环境没有 4.2GB 的 river.ply。网格铺在检查纪要的抽样包围盒里，并盖住试算航迹。",
      crs: "试算高斯-克吕格 中央经线 117°，水平基准未写明",
      vertical_datum: "unknown",
      origin: { e: estimate.eastM, n: estimate.northM, z: estimate.verticalM },
      origin_note: estimate.note,
      axis_hypothesis: estimate.axis,
      ply_sample_aabb_m: PLY_SAMPLE_AABB,
      ply_sample_note: "400 点抽样，不是全文件包围盒。薄轴暂当作向上。",
      track_seconds: estimate.uniqueSeconds,
      track_length_m: estimate.trackLengthM,
      attitude: "yaw 是地面航迹角，pitch 和 roll 为 0。不是镜头光轴，投影应保持关闭。",
      time: "每个样本是一个日志整秒的中位位置。秒与秒之间的平滑来自播放插值，不是逐帧曝光。",
    },
  };
}

function envelopeMesh(samples: LocalTrackSample[]): MeshBuffers {
  let x0: number = PLY_SAMPLE_AABB.xMin;
  let x1: number = PLY_SAMPLE_AABB.xMax;
  let z0: number = PLY_SAMPLE_AABB.zMin;
  let z1: number = PLY_SAMPLE_AABB.zMax;
  for (const sample of samples) {
    x0 = Math.min(x0, sample.x - 24);
    x1 = Math.max(x1, sample.x + 24);
    z0 = Math.min(z0, sample.z - 24);
    z1 = Math.max(z1, sample.z + 24);
  }
  const step = 8;
  const nx = Math.ceil((x1 - x0) / step) + 1;
  const nz = Math.ceil((z1 - z0) / step) + 1;
  if (nx * nz > 20000) throw new Error("测试网格过大");
  const positions = new Float32Array(nx * nz * 3);
  const colors = new Float32Array(nx * nz * 3);
  for (let iz = 0; iz < nz; iz++) {
    for (let ix = 0; ix < nx; ix++) {
      const x = x0 + ix * step;
      const z = z0 + iz * step;
      const bank = Math.min(1, Math.abs(x) / 160);
      const y = -24 + 16 * bank;
      const o = (iz * nx + ix) * 3;
      positions[o] = x;
      positions[o + 1] = y;
      positions[o + 2] = z;
      colors[o] = 0.22 + 0.36 * bank;
      colors[o + 1] = 0.36 + 0.12 * bank;
      colors[o + 2] = 0.4 - 0.08 * bank;
    }
  }
  const indices = new Uint16Array((nx - 1) * (nz - 1) * 6);
  let w = 0;
  for (let iz = 0; iz < nz - 1; iz++) {
    for (let ix = 0; ix < nx - 1; ix++) {
      const a = iz * nx + ix;
      const b = a + 1;
      const c = a + nx;
      const d = c + 1;
      indices[w++] = a;
      indices[w++] = c;
      indices[w++] = b;
      indices[w++] = b;
      indices[w++] = c;
      indices[w++] = d;
    }
  }
  return { positions, normals: gridNormals(positions, nx, nz), colors, indices };
}

function gridNormals(positions: Float32Array, nx: number, nz: number): Float32Array {
  const normals = new Float32Array(positions.length);
  const at = (ix: number, iz: number) => {
    const o = (iz * nx + ix) * 3;
    return [positions[o], positions[o + 1], positions[o + 2]] as const;
  };
  for (let iz = 0; iz < nz; iz++) {
    for (let ix = 0; ix < nx; ix++) {
      const west = at(Math.max(0, ix - 1), iz);
      const east = at(Math.min(nx - 1, ix + 1), iz);
      const north = at(ix, Math.max(0, iz - 1));
      const south = at(ix, Math.min(nz - 1, iz + 1));
      const dx = [east[0] - west[0], east[1] - west[1], east[2] - west[2]];
      const dz = [south[0] - north[0], south[1] - north[1], south[2] - north[2]];
      let nxn = dx[1] * dz[2] - dx[2] * dz[1];
      let nyn = dx[2] * dz[0] - dx[0] * dz[2];
      let nzn = dx[0] * dz[1] - dx[1] * dz[0];
      const len = Math.hypot(nxn, nyn, nzn) || 1;
      if (nyn < 0) {
        nxn = -nxn;
        nyn = -nyn;
        nzn = -nzn;
      }
      const o = (iz * nx + ix) * 3;
      normals[o] = nxn / len;
      normals[o + 1] = nyn / len;
      normals[o + 2] = nzn / len;
    }
  }
  return normals;
}
