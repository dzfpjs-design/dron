/** 河道真实数据集的配置。高程基准、水平基准和镜头安装轴默认都是未知，不是罐体工程的约定。 */

export type ClockPrecision = "whole_second" | "estimated_fc_clock" | "video_frame_index";

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Quat {
  w: number;
  x: number;
  y: number;
  z: number;
}

export interface GpsSample {
  logLocalSecond: string;
  secondsFromRecord: number;
  /** Unix 微秒，但观测值只有整秒，同秒多条重复。 */
  gpsUnixUsec: number;
  latitudeDeg: number;
  longitudeDeg: number;
  altMslM: number;
  altEllipsoidM: number;
  fixType: number;
  satellites: number;
  groundSpeedMS: number;
  courseOverGroundDeg: number;
  /** 0 表示无有效 GNSS 航向，不是航向 0°。 */
  gnssYawRawCdeg: number;
  gnssYawAvailable: boolean;
}

export interface BodySample {
  logLocalSecond: string;
  secondsFromRecord: number;
  fcBootMs: number;
  /** 由 SYSTEM_TIME 中位偏移估算，不是曝光时刻。 */
  estimatedFcTimeIso: string;
  rollDeg: number;
  pitchDeg: number;
  yawDeg: number;
  rollRateDegS: number;
  pitchRateDegS: number;
  yawRateDegS: number;
}

export interface GimbalSample {
  logLocalSecond: string;
  secondsFromRecord: number;
  gimbalBootMs: number;
  gimbalFlags: number;
  quat: Quat;
  /** 四元数的数学 ZYX 分解。不是镜头光轴。 */
  rawZyxRollDeg: number;
  rawZyxPitchDeg: number;
  rawZyxYawDeg: number;
}

export interface FcTimeSample {
  logLocalSecond: string;
  secondsFromRecord: number;
  timeUnixUsec: number;
  timeIso: string;
  fcBootMs: number;
}

export interface RiverTables {
  gps: GpsSample[];
  body: BodySample[];
  gimbal: GimbalSample[];
  fcTime: FcTimeSample[];
}

/** 机身到镜头的安装变换。未标定时不得当成光轴。 */
export interface MountTransform {
  status: "uncalibrated" | "user_hypothesis";
  rotation: Quat;
  translationM: Vec3;
  note: string;
}

export interface IntrinsicsRecord {
  source: "brochure_estimate" | "xlsx_table_unverified" | "manual";
  width: number;
  height: number;
  fx: number;
  fy: number;
  cx: number;
  cy: number;
  /** null 表示没有实测畸变，不是测得为零。 */
  distortion: {
    model: "brown_conrady_k1k2p1p2k3";
    k1: number;
    k2: number;
    p1: number;
    p2: number;
    k3: number;
  } | null;
  /** 表内由针孔反推的视场，只作对照。 */
  reportedHfovDeg: number | null;
  reportedVfovDeg: number | null;
  certifiedForThisFlight: false;
  note: string;
}

export interface DatasetConfig {
  version: 1;
  datasetId: string;
  video: {
    fileName: string | null;
    fps: number;
    frameCount: number | null;
    width: number;
    height: number;
    /** MP4 创建时间不可用。视频时刻 = 帧号 / fps，不是曝光授时。 */
    timebase: "frame_index_over_fps";
  };
  /** 加到视频秒上，再落到日志整秒。单位秒，可正可负。 */
  timeOffsetSec: number;
  /**
   * off：一个日志秒内保持该秒的姿态，不把视频的小数秒当成曝光。
   * estimated_fc_clock：仅用飞控估算时钟在相邻机身样本间插值，仍不是曝光。
   */
  intraSecondAttitude: "off" | "estimated_fc_clock";
  localOrigin: {
    source: "first_gps_trial_en" | "track_centroid_trial_en" | "user";
    eastM: number;
    northM: number;
    note: string;
  };
  horizontal: {
    latLonDatum: "unspecified";
    trialProjection: "none" | "gauss_kruger_cm117_cgcs2000_ellipsoid_unverified";
  };
  verticalDatum: "unknown";
  mount: MountTransform;
  intrinsics: IntrinsicsRecord;
  mesh: {
    status: "not_loaded" | "test_envelope" | "gs_heightfield";
    format: "glb_or_gltf_draco_ok";
    crs: "unspecified" | "trial_gk_cm117_unverified";
    originNote: string;
  };
}

export interface PendingItem {
  id: string;
  title: string;
  detail: string;
}
