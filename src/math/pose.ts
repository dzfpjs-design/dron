import type { PoseSample, Vec3 } from "./types";

const DEG = Math.PI / 180;

export interface Mat3 {
  /** 行主序 3×3 */
  m: number[];
}

export function degWrap(a: number): number {
  let x = a % 360;
  if (x > 180) x -= 360;
  if (x <= -180) x += 360;
  return x;
}

export function rotX(deg: number): Mat3 {
  const r = deg * DEG;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return { m: [1, 0, 0, 0, c, -s, 0, s, c] };
}

export function rotY(deg: number): Mat3 {
  const r = deg * DEG;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return { m: [c, 0, s, 0, 1, 0, -s, 0, c] };
}

export function rotZ(deg: number): Mat3 {
  const r = deg * DEG;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return { m: [c, -s, 0, s, c, 0, 0, 0, 1] };
}

export function mulMat3(a: Mat3, b: Mat3): Mat3 {
  const A = a.m;
  const B = b.m;
  const m = new Array<number>(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      m[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
    }
  }
  return { m };
}

export function mulMat3Vec(a: Mat3, v: Vec3): Vec3 {
  const M = a.m;
  return {
    x: M[0] * v.x + M[1] * v.y + M[2] * v.z,
    y: M[3] * v.x + M[4] * v.y + M[5] * v.z,
    z: M[6] * v.x + M[7] * v.y + M[8] * v.z,
  };
}

export function transposeMat3(a: Mat3): Mat3 {
  const M = a.m;
  return { m: [M[0], M[3], M[6], M[1], M[4], M[7], M[2], M[5], M[8]] };
}

/**
 * 相机到世界的旋转。
 * 相机坐标：+X 右，+Y 上，+Z 朝后，光轴沿 -Z。
 * R = Ry(-yaw) * Rx(pitch) * Rz(-roll)
 * 列向量是相机轴在世界中的方向。
 */
export function cameraRotation(yaw: number, pitch: number, roll: number): Mat3 {
  return mulMat3(mulMat3(rotY(-yaw), rotX(pitch)), rotZ(-roll));
}

export function cameraAxes(yaw: number, pitch: number, roll: number): {
  right: Vec3;
  up: Vec3;
  back: Vec3;
  look: Vec3;
} {
  const R = cameraRotation(yaw, pitch, roll);
  const right = mulMat3Vec(R, { x: 1, y: 0, z: 0 });
  const up = mulMat3Vec(R, { x: 0, y: 1, z: 0 });
  const back = mulMat3Vec(R, { x: 0, y: 0, z: 1 });
  return {
    right,
    up,
    back,
    look: { x: -back.x, y: -back.y, z: -back.z },
  };
}

/** 世界点到相机坐标。相机 z 为负表示在前方。 */
export function worldToCamera(pose: Pick<PoseSample, "x" | "y" | "z" | "yaw" | "pitch" | "roll">, p: Vec3): Vec3 {
  const R = cameraRotation(pose.yaw, pose.pitch, pose.roll);
  const Rt = transposeMat3(R);
  return mulMat3Vec(Rt, { x: p.x - pose.x, y: p.y - pose.y, z: p.z - pose.z });
}

export function cameraToWorld(pose: Pick<PoseSample, "x" | "y" | "z" | "yaw" | "pitch" | "roll">, p: Vec3): Vec3 {
  const R = cameraRotation(pose.yaw, pose.pitch, pose.roll);
  const w = mulMat3Vec(R, p);
  return { x: w.x + pose.x, y: w.y + pose.y, z: w.z + pose.z };
}

/** 由视线方向反算航向和俯仰（横滚为 0）。d 不必单位化。 */
export function lookAtEuler(from: Vec3, to: Vec3): { yaw: number; pitch: number } {
  const d = { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z };
  const horiz = Math.hypot(d.x, d.z);
  const yaw = (Math.atan2(d.x, -d.z) * 180) / Math.PI;
  const pitch = (Math.atan2(d.y, horiz) * 180) / Math.PI;
  return { yaw, pitch };
}

/** Three.js Matrix4 列主序，相机 matrixWorld。 */
export function cameraMatrixWorldColumnMajor(
  pose: Pick<PoseSample, "x" | "y" | "z" | "yaw" | "pitch" | "roll">,
): number[] {
  const R = cameraRotation(pose.yaw, pose.pitch, pose.roll).m;
  return [
    R[0], R[3], R[6], 0,
    R[1], R[4], R[7], 0,
    R[2], R[5], R[8], 0,
    pose.x, pose.y, pose.z, 1,
  ];
}
