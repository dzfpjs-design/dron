import type { Intrinsics } from "./types";

export const C640SE_WIDE = {
  name: "C640-SE 广角固定",
  dfovDeg: 83.4,
  sensorWidth: 4000,
  sensorHeight: 3000,
  fps: 30,
  aperture: 2.8,
} as const;

export const C640SE_ZOOM = {
  name: "C640-SE 变焦",
  actualFocalMm: [15, 50] as const,
  equivalentFocalMm: [81, 270] as const,
  dfovDeg: [24.1, 7.3] as const,
  note: "变焦端视场仅作参考。演示录像用广角 83.4° 估计模型渲染，切换到变焦视场后不会与该录像对齐。",
} as const;

/** 明确排除，避免和相邻的 C640 栏位混用。 */
export const NOT_THIS_CAMERA = {
  model: "C640",
  dfovDeg: [66.1, 4.3] as const,
  note: "C640 栏位，不要用于 C640-SE。",
} as const;

/**
 * 由对角视场和像素尺寸估计针孔内参。
 * 假设：正方形像素、主点在图像中心（width/2, height/2），与渲染器对称视锥一致。
 * 这是估计，不是标定。不返回畸变系数。
 */
export function intrinsicsFromDfov(
  width: number,
  height: number,
  dfovDeg: number,
  label: string,
): Intrinsics {
  if (width <= 0 || height <= 0) throw new Error("分辨率必须为正");
  if (!(dfovDeg > 0 && dfovDeg < 180)) throw new Error("对角视场必须在 (0, 180) 度");
  const diag = Math.hypot(width, height);
  const f = diag / 2 / Math.tan((dfovDeg * Math.PI) / 360);
  return {
    width,
    height,
    fx: f,
    fy: f,
    cx: width / 2,
    cy: height / 2,
    dfovDeg,
    estimated: true,
    distortion: null,
    label,
  };
}

export function wideEstimateForSensor(): Intrinsics {
  return intrinsicsFromDfov(
    C640SE_WIDE.sensorWidth,
    C640SE_WIDE.sensorHeight,
    C640SE_WIDE.dfovDeg,
    "C640-SE 广角 4000×3000 估计内参（非标定）",
  );
}

export function verticalFovRad(K: Intrinsics): number {
  return 2 * Math.atan(K.height / 2 / K.fy);
}

export function horizontalFovRad(K: Intrinsics): number {
  return 2 * Math.atan(K.width / 2 / K.fx);
}

/** 对角视场回代，用于核对估计公式。 */
export function diagonalFovDeg(K: Intrinsics): number {
  const half = Math.hypot(K.width / 2 / K.fx, K.height / 2 / K.fy);
  return (2 * Math.atan(half) * 180) / Math.PI;
}
