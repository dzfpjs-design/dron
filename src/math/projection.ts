import type { Intrinsics } from "./types";
import type { PoseSample, Vec3 } from "./types";
import { worldToCamera } from "./pose";

/**
 * 由内参构造 OpenGL/Three 风格投影矩阵（列主序）。
 * 相机坐标 z 为负表示在前方。主点在图像中心时，非对角元为 0。
 */
export function projectionMatrixFromK(K: Intrinsics, near: number, far: number): number[] {
  if (!(near > 0 && far > near)) throw new Error("近远平面不合法");
  const m = new Array<number>(16).fill(0);
  m[0] = (2 * K.fx) / K.width;
  m[5] = (2 * K.fy) / K.height;
  m[8] = 1 - (2 * K.cx) / K.width;
  m[9] = (2 * K.cy) / K.height - 1;
  m[10] = (far + near) / (near - far);
  m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}

export function mulMat4Vec(m: number[], v: number[]): number[] {
  const r = [0, 0, 0, 0];
  for (let row = 0; row < 4; row++) {
    r[row] =
      m[row] * v[0] + m[4 + row] * v[1] + m[8 + row] * v[2] + m[12 + row] * v[3];
  }
  return r;
}

export interface ProjectionHit {
  u: number;
  v: number;
  /** 相机前方距离，米 */
  depth: number;
  ndcX: number;
  ndcY: number;
  ndcZ: number;
  insideFrustum: boolean;
}

export function projectToImage(
  K: Intrinsics,
  pose: Pick<PoseSample, "x" | "y" | "z" | "yaw" | "pitch" | "roll">,
  world: Vec3,
  near: number,
  far: number,
): ProjectionHit | null {
  const cam = worldToCamera(pose, world);
  const depth = -cam.z;
  if (depth <= 0) return null;
  const clip = mulMat4Vec(projectionMatrixFromK(K, near, far), [cam.x, cam.y, cam.z, 1]);
  if (clip[3] === 0) return null;
  const ndcX = clip[0] / clip[3];
  const ndcY = clip[1] / clip[3];
  const ndcZ = clip[2] / clip[3];
  const u = (ndcX * 0.5 + 0.5) * K.width;
  const v = (1 - (ndcY * 0.5 + 0.5)) * K.height;
  const insideFrustum = Math.abs(ndcX) <= 1 && Math.abs(ndcY) <= 1 && ndcZ >= -1 && ndcZ <= 1;
  return { u, v, depth, ndcX, ndcY, ndcZ, insideFrustum };
}

/** 图像像素反投到相机坐标中给定深度的点。v 向下，u 向右。 */
export function pixelToCamera(K: Intrinsics, u: number, v: number, depth: number): Vec3 {
  return {
    x: ((u - K.cx) / K.fx) * depth,
    y: ((K.cy - v) / K.fy) * depth,
    z: -depth,
  };
}
