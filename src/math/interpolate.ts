import type { Calibration, PoseSample } from "./types";
import { degWrap } from "./pose";

export interface Trajectory {
  label: "模拟数据" | "估计融合";
  samples: PoseSample[];
  /** 与 samples 等长的展开角，插值用。yaw/pitch/roll 可能超出 [-180, 180]。 */
  unwrapped: { yaw: number[]; pitch: number[]; roll: number[] };
}

function unwrap(values: number[]): number[] {
  if (values.length === 0) return [];
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    let a = values[i];
    const prev = out[i - 1];
    while (a - prev > 180) a -= 360;
    while (a - prev < -180) a += 360;
    out.push(a);
  }
  return out;
}

export function prepareTrajectory(samples: PoseSample[], label: Trajectory["label"] = "模拟数据"): Trajectory {
  if (samples.length === 0) throw new Error("轨迹至少需要一个采样");
  const sorted = [...samples].sort((a, b) => a.t - b.t);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].t === sorted[i - 1].t) throw new Error("轨迹时间戳重复");
  }
  return {
    label,
    samples: sorted,
    unwrapped: {
      yaw: unwrap(sorted.map((s) => s.yaw)),
      pitch: unwrap(sorted.map((s) => s.pitch)),
      roll: unwrap(sorted.map((s) => s.roll)),
    },
  };
}

/** Catmull-Rom。端点处 t=0/1 精确回到控制点。 */
export function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}

function interpScalar(arr: number[], i: number, t: number): number {
  const p1 = arr[i];
  const p2 = arr[i + 1];
  const p0 = i > 0 ? arr[i - 1] : p1;
  const p3 = i + 2 < arr.length ? arr[i + 2] : p2;
  return catmullRom(p0, p1, p2, p3, t);
}

export function findSegment(samples: PoseSample[], time: number): { i: number; u: number; clamped: "start" | "end" | "inside" } {
  if (time <= samples[0].t) return { i: 0, u: 0, clamped: "start" };
  const last = samples.length - 1;
  if (time >= samples[last].t) return { i: Math.max(0, last - 1), u: 1, clamped: "end" };
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= time) lo = mid;
    else hi = mid;
  }
  const span = samples[lo + 1].t - samples[lo].t;
  return { i: lo, u: span === 0 ? 0 : (time - samples[lo].t) / span, clamped: "inside" };
}

/**
 * 位置 Catmull-Rom，姿态在展开角上 Catmull-Rom。
 * 相邻采样角差按小于 180° 展开，因此 170° → -170° 会从南侧绕过，而不是横穿北。
 * 输出角重新折回 (-180, 180]。
 * 超出轨迹时间范围时保持端点，不外推。
 */
export function sampleTrajectory(traj: Trajectory, time: number): PoseSample & { clamped: "start" | "end" | "inside" } {
  const samples = traj.samples;
  if (samples.length === 1) return { ...samples[0], clamped: time < samples[0].t ? "start" : time > samples[0].t ? "end" : "inside" };
  const seg = findSegment(samples, time);
  if (seg.clamped === "start") return { ...samples[0], clamped: "start" };
  if (seg.clamped === "end") return { ...samples[samples.length - 1], clamped: "end" };
  const i = seg.i;
  const u = seg.u;
  const ax = (k: "x" | "y" | "z") => samples.map((s) => s[k]);
  return {
    t: time,
    x: interpScalar(ax("x"), i, u),
    y: interpScalar(ax("y"), i, u),
    z: interpScalar(ax("z"), i, u),
    yaw: degWrap(interpScalar(traj.unwrapped.yaw, i, u)),
    pitch: degWrap(interpScalar(traj.unwrapped.pitch, i, u)),
    roll: degWrap(interpScalar(traj.unwrapped.roll, i, u)),
    clamped: "inside",
  };
}

export function applyCalibration(pose: PoseSample, cal: Calibration): PoseSample {
  return {
    t: pose.t,
    x: pose.x + cal.dx,
    y: pose.y + cal.dy,
    z: pose.z + cal.dz,
    yaw: degWrap(pose.yaw + cal.dyaw),
    pitch: degWrap(pose.pitch + cal.dpitch),
    roll: degWrap(pose.roll + cal.droll),
  };
}
