import type { Quat } from "./types";

export function quatNorm(q: Quat): number {
  return Math.hypot(q.w, q.x, q.y, q.z);
}

export function quatNormalize(q: Quat): Quat {
  const n = quatNorm(q);
  if (!(n > 0)) throw new Error("零四元数");
  return { w: q.w / n, x: q.x / n, y: q.y / n, z: q.z / n };
}

export function quatDot(a: Quat, b: Quat): number {
  return a.w * b.w + a.x * b.x + a.y * b.y + a.z * b.z;
}

/** 最短路径球面插值。t=0 与 t=1 回到端点。 */
export function quatSlerp(a: Quat, b: Quat, t: number): Quat {
  let bw = b.w;
  let bx = b.x;
  let by = b.y;
  let bz = b.z;
  let d = quatDot(a, b);
  if (d < 0) {
    d = -d;
    bw = -bw;
    bx = -bx;
    by = -by;
    bz = -bz;
  }
  if (d > 0.9995) {
    return quatNormalize({
      w: a.w + t * (bw - a.w),
      x: a.x + t * (bx - a.x),
      y: a.y + t * (by - a.y),
      z: a.z + t * (bz - a.z),
    });
  }
  const theta = Math.acos(Math.min(1, d));
  const s = Math.sin(theta);
  const w0 = Math.sin((1 - t) * theta) / s;
  const w1 = Math.sin(t * theta) / s;
  return {
    w: w0 * a.w + w1 * bw,
    x: w0 * a.x + w1 * bx,
    y: w0 * a.y + w1 * by,
    z: w0 * a.z + w1 * bz,
  };
}

function mul(a: Quat, b: Quat): Quat {
  return {
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  };
}

function fromAxis(x: number, y: number, z: number, deg: number): Quat {
  const h = (deg * Math.PI) / 360;
  const s = Math.sin(h);
  return { w: Math.cos(h), x: x * s, y: y * s, z: z * s };
}

/**
 * 把报文里的横滚、俯仰、偏航按数学 ZYX 乘起来，只用于插值。
 * 这不是镜头光轴，也不证明飞控的轴序或正方向。
 */
export function quatFromReportedZyx(rollDeg: number, pitchDeg: number, yawDeg: number): Quat {
  const rz = fromAxis(0, 0, 1, yawDeg);
  const ry = fromAxis(0, 1, 0, pitchDeg);
  const rx = fromAxis(1, 0, 0, rollDeg);
  return quatNormalize(mul(rz, mul(ry, rx)));
}

export const IDENTITY_QUAT: Quat = { w: 1, x: 0, y: 0, z: 0 };
