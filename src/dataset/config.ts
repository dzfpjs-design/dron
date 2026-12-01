import type { DatasetConfig, IntrinsicsRecord, RiverTables } from "./types";
import { IDENTITY_QUAT } from "./quat";
import { riverOriginFromFirstFix, trialGaussKrugerCm117, TANK_ORIGIN_NOT_FOR_RIVER } from "./geodesy";
import { analyzeSync } from "./timeline";
import type { PendingItem } from "./types";

export function defaultRiverConfig(tables: RiverTables | null, intrinsics?: IntrinsicsRecord): DatasetConfig {
  const first = tables?.gps[0];
  const origin = first
    ? riverOriginFromFirstFix(trialGaussKrugerCm117(first.latitudeDeg, first.longitudeDeg))
    : { eastM: 0, northM: 0 };
  return {
    version: 1,
    datasetId: "20261119_162306_T",
    video: {
      fileName: null,
      fps: 30,
      frameCount: null,
      width: 4000,
      height: 3000,
      timebase: "frame_index_over_fps",
    },
    timeOffsetSec: 0,
    intraSecondAttitude: "off",
    localOrigin: {
      source: first ? "first_gps_trial_en" : "user",
      eastM: origin.eastM,
      northM: origin.northM,
      note: "局部原点取首条 GPS 的试算平面坐标，或由用户改写。不是罐体原点 (629024, 3586203)。",
    },
    horizontal: {
      latLonDatum: "unspecified",
      trialProjection: first ? "gauss_kruger_cm117_cgcs2000_ellipsoid_unverified" : "none",
    },
    verticalDatum: "unknown",
    mount: {
      status: "uncalibrated",
      rotation: IDENTITY_QUAT,
      translationM: { x: 0, y: 0, z: 0 },
      note: "未标定。单位四元数不是镜头光轴，raw ZYX 也不能代替安装轴。",
    },
    intrinsics: intrinsics ?? brochurePlaceholder(),
    mesh: {
      status: "not_loaded",
      format: "glb_or_gltf_draco_ok",
      crs: "unspecified",
      originNote: "mesh 未交付。加载后必须单独给出原点、轴向、单位和高程，不能沿用罐体原点。",
    },
  };
}

function brochurePlaceholder(): IntrinsicsRecord {
  return {
    source: "brochure_estimate",
    width: 4000,
    height: 3000,
    fx: 0,
    fy: 0,
    cx: 2000,
    cy: 1500,
    distortion: null,
    reportedHfovDeg: null,
    reportedVfovDeg: null,
    certifiedForThisFlight: false,
    note: "尚未读入 xlsx。彩页 83.4° 只是估计，不能覆盖表格里的畸变。",
  };
}

export function configToJson(config: DatasetConfig): string {
  return JSON.stringify(config, null, 2);
}

export function configFromJson(text: string): DatasetConfig {
  const value = JSON.parse(text) as DatasetConfig;
  if (value.version !== 1) throw new Error("不认识的配置版本");
  if (value.verticalDatum !== "unknown") throw new Error("本数据不能把高程基准写成已知");
  if (value.localOrigin.eastM === TANK_ORIGIN_NOT_FOR_RIVER.eastM && value.localOrigin.northM === TANK_ORIGIN_NOT_FOR_RIVER.northM) {
    throw new Error("配置使用了罐体原点，已拒绝");
  }
  if (value.mount.status === "uncalibrated" && value.mount.note.length === 0) {
    value.mount.note = "未标定";
  }
  return value;
}

export function pendingItems(config: DatasetConfig, tables: RiverTables | null): PendingItem[] {
  const items: PendingItem[] = [];
  const sync = tables ? analyzeSync(tables) : null;
  items.push({
    id: "mesh",
    title: config.mesh.status === "not_loaded" ? "真实 mesh 未加载" : "当前网格只是测试面",
    detail:
      config.mesh.status === "gs_heightfield"
        ? "高度场来自高斯中心，不是测量表面，也还没有和录像对齐。"
        : config.mesh.status === "test_envelope"
          ? "这是抽样包围盒里的河槽，用来看估计原点和航迹。不是 7510 万高斯转出来的网格。"
          : "需要与本次录像对应的表面。Draco 已支持。不能把高斯 PLY 直接当成遮挡面。",
  });
  items.push({
    id: "mount",
    title: config.mount.status === "uncalibrated" ? "镜头安装轴未标定" : "安装假设尚未作用到投影",
    detail: "云台 raw ZYX 与四元数都不是光轴。即便记下 user_hypothesis，在 mesh 与轴定义接上之前也不输出镜头姿态。",
  });
  items.push({
    id: "vertical",
    title: "高程基准未知",
    detail: "同时保留 alt_msl_m 与 alt_ellipsoid_m。不默认 1985 国家高程。",
  });
  items.push({
    id: "horizontal",
    title: "经纬度基准未写明",
    detail: "试算平面坐标只用 CGCS2000 椭球公式，未经核实，不能称为已知 EPSG:4548。",
  });
  items.push({
    id: "time",
    title: "时间只到整秒",
    detail: "GPS 戳是整秒重复。视频用帧号/30。时间偏移是显式参数，不是逐帧曝光。",
  });
  if (!config.video.fileName) {
    items.push({ id: "video", title: "原始 MP4 未选择", detail: "约 390 MB 的录像由用户在本地选择，本次未附带。" });
  }
  if (!config.intrinsics.certifiedForThisFlight) {
    items.push({
      id: "intrinsics",
      title: "内参未证实属于本次录像",
      detail: config.intrinsics.distortion
        ? "畸变系数已读入，但还没有接到投影。当前真实数据路径不假装已经去畸变。"
        : "还没有读入内参表。",
    });
  }
  if (sync?.missingFcSecondsFrom.length) {
    items.push({
      id: "fc-gaps",
      title: `飞控授时缺 ${sync.missingFcSecondsFrom.length} 个整秒`,
      detail: "缺秒保持邻近姿态并记入诊断，不补造授时。",
    });
  }
  if (sync?.gimbalBootAlwaysZero) {
    items.push({ id: "gimbal-time", title: "云台没有自身计时", detail: "gimbal_boot_ms 全为 0，只能靠日志秒。" });
  }
  if (sync?.gnssYawAllUnavailable) {
    items.push({ id: "gnss-yaw", title: "无 GNSS 航向", detail: "gnss_yaw_raw 为 0 表示无效，不用作机头方向。" });
  }
  return items;
}

export { TANK_ORIGIN_NOT_FOR_RIVER } from "./geodesy";
