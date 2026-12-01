import { laianBoundsLocal } from "../math/georef";
import { prepareTrajectory, type Trajectory } from "../math/interpolate";
import { lookAtEuler } from "../math/pose";
import type { PoseSample } from "../math/types";

export const DEMO_FPS = 10;
export const DEMO_DURATION_SEC = 8;
export const DEMO_FRAME_COUNT = DEMO_DURATION_SEC * DEMO_FPS;
export const DEMO_VIDEO_WIDTH = 640;
export const DEMO_VIDEO_HEIGHT = 480;

/** 来安模拟录像。30fps 是为了压住 10fps 的台阶，不是相机标定，也不是实拍帧率。 */
export const LAIAN_RECORD_FPS = 30;
export const LAIAN_RECORD_SECONDS = 60;
export const LAIAN_RECORD_FRAMES = LAIAN_RECORD_FPS * LAIAN_RECORD_SECONDS;
export const LAIAN_RECORD_WIDTH = 960;
export const LAIAN_RECORD_HEIGHT = 720;

function pushLookAt(
  out: PoseSample[],
  t: number,
  eye: { x: number; y: number; z: number },
  target: { x: number; y: number; z: number },
  roll: number,
) {
  const e = lookAtEuler(eye, target);
  out.push({ t, x: eye.x, y: eye.y, z: eye.z, yaw: e.yaw, pitch: e.pitch, roll });
}

/**
 * 绕给定包围盒飞一圈。单位是米，不缩放网格。
 * 采样是原始姿态，播放时只在这些采样之间插值。
 */
export function flightOverBounds(
  min: { x: number; y: number; z: number },
  max: { x: number; y: number; z: number },
  durationSec = LAIAN_RECORD_SECONDS,
  rateHz = 10,
): PoseSample[] {
  const center = {
    x: (min.x + max.x) / 2,
    y: (min.y + max.y) / 2,
    z: (min.z + max.z) / 2,
  };
  const span = Math.max(max.x - min.x, max.z - min.z, 1);
  const look = { x: center.x, y: min.y + (max.y - min.y) * 0.45, z: center.z };
  const radius = span * 0.9;
  const alt = max.y + span * 0.45;
  const samples: PoseSample[] = [];
  const n = Math.round(durationSec * rateHz);
  for (let i = 0; i <= n; i++) {
    const t = i / rateHz;
    const u = t / durationSec;
    const ang = u * Math.PI * 2;
    const eye = {
      x: center.x + Math.sin(ang) * radius,
      y: alt + Math.sin(u * Math.PI * 2) * span * 0.06,
      z: center.z + Math.cos(ang) * radius * 0.82,
    };
    pushLookAt(samples, t, eye, look, 4 * Math.sin(u * Math.PI * 2));
  }
  return samples;
}

/** 用来安样本公布范围生成的模拟轨迹，不是实飞。 */
export function laianSimulatedSamples(): PoseSample[] {
  const box = laianBoundsLocal();
  return flightOverBounds(box.min, box.max);
}

export function laianSimulatedTrajectory(): Trajectory {
  return prepareTrajectory(laianSimulatedSamples());
}

/** 与来安完全分开的小场景轨迹。 */
export function syntheticSimulatedSamples(): PoseSample[] {
  const look = { x: 0, y: 4, z: 0 };
  const samples: PoseSample[] = [];
  const rate = 5;
  const n = DEMO_DURATION_SEC * rate;
  for (let i = 0; i <= n; i++) {
    const t = i / rate;
    const u = t / DEMO_DURATION_SEC;
    const ang = -0.7 + u * 1.5;
    const eye = {
      x: Math.sin(ang) * 28,
      y: 18 + 2 * Math.sin(u * Math.PI),
      z: 16 + Math.cos(ang) * 10,
    };
    pushLookAt(samples, t, eye, look, 4 * Math.sin(u * Math.PI * 2));
  }
  return samples;
}

export function syntheticSimulatedTrajectory(): Trajectory {
  return prepareTrajectory(syntheticSimulatedSamples());
}
