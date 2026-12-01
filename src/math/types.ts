/** 应用内部姿态与相机约定。云台机械零位彩页未定义，这里是本程序的约定，不是厂家标定。 */

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface PoseSample {
  /** 相对轨迹起点的秒 */
  t: number;
  /** glTF 局部坐标：+X 东，+Y 上，+Z 南，单位米 */
  x: number;
  y: number;
  z: number;
  /**
   * 航向角，度。0 = 光轴水平指向北（-Z），90 = 东（+X），自上往下顺时针。
   * 不是彩页给出的云台零位。
   */
  yaw: number;
  /** 俯仰角，度。0 = 水平，正值抬头，负值低头。-90 = 光轴朝下。 */
  pitch: number;
  /** 横滚角，度。正值右翼向下（沿光轴看，图像顺时针转）。 */
  roll: number;
}

export interface Calibration {
  dx: number;
  dy: number;
  dz: number;
  dyaw: number;
  dpitch: number;
  droll: number;
  /** 录像时间加上该偏移后去查询轨迹，单位秒 */
  timeOffset: number;
}

export interface Intrinsics {
  width: number;
  height: number;
  fx: number;
  fy: number;
  cx: number;
  cy: number;
  /** 用来估计焦距的对角视场，度。估计值。 */
  dfovDeg: number;
  /** 始终为 true：由视场和分辨率推出来的，不是标定 */
  estimated: true;
  /** 本程序不填入畸变系数。null 表示“未测量”，不是“已测得为零”。 */
  distortion: null;
  label: string;
}

export const ZERO_CALIBRATION: Calibration = {
  dx: 0,
  dy: 0,
  dz: 0,
  dyaw: 0,
  dpitch: 0,
  droll: 0,
  timeOffset: 0,
};

/** C640-SE 彩页机械范围。零位未定义，只用于越界提示，不参与夹紧。 */
export const GIMBAL_RANGE_SE = {
  yawAbsMax: 150,
  rollAbsMax: 85,
  pitchMin: -135,
  pitchMax: 45,
} as const;

export const CAMERA_NOTE =
  "C640-SE 广角：录像 4000×3000@30fps，对角视场 83.4°，光圈 f/2.8。彩页 24mm 焦距未区分实际/等效，本程序不把它当作实际焦距。变焦实际 15–50mm、等效 81–270mm、对角视场 24.1–7.3° 属于 SE，不是 C640 的 66.1–4.3°。内参、畸变、云台外参均未标定。激光单点斜距不是场景深度。";
