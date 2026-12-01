import type { PoseSample } from "../math/types";
import { degWrap, mulMat3, mulMat3Vec, rotX, rotY, rotZ } from "../math/pose";
import type { BodySample, GpsSample, RiverTables } from "./types";
import { fixesPerLogSecond, trackInLocalFrame, type LocalTrackSample, type OriginEstimate } from "./originEstimate";
import { estimateTrackOrigin } from "./originEstimate";

/** 用户给出的全场 0.25 m 近似高度场范围。不是测量值，加载后仍以文件包围盒为准。 */
export const REPORTED_HEIGHTFIELD_BOUNDS = {
  xMin: -255.625,
  xMax: 245.875,
  yMin: -32.088,
  yMax: -5.537,
  zMin: -368.875,
  zMax: 367.625,
} as const;

export type MeshAxisPreset = "file_y_up_z_south" | "file_y_up_z_north" | "file_z_up_x_east";
export type OpticalMode = "estimated_nadir_body_yaw" | "estimated_nadir_course" | "level_course";

export interface Similarity {
  tx: number;
  ty: number;
  tz: number;
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
  scale: number;
}

export interface FusionSettings {
  version: 1;
  registration: "unsolved_initial_guess";
  centroidRole: "trajectory_local_zero_only_not_mesh_origin";
  axisPreset: MeshAxisPreset;
  similarity: Similarity;
  /** 加在文件 Y 上，和 ty 分开，便于单独改高程猜测。 */
  elevationOffsetM: number;
  optical: {
    mode: OpticalMode;
    mountYawDeg: number;
    mountPitchDeg: number;
    mountRollDeg: number;
    usesRawGimbalZyx: false;
  };
  timeOffsetSec: number;
  intrinsics: {
    width: number;
    height: number;
    fx: number;
    fy: number;
    cx: number;
    cy: number;
    source: "xlsx_table_unverified";
  };
  distortion: {
    enabled: boolean;
    k1: number;
    k2: number;
    p1: number;
    p2: number;
    k3: number;
    certifiedForThisFlight: false;
  };
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

const XLSX_INITIAL = {
  width: 4000,
  height: 3000,
  fx: 2879.706895,
  fy: 2888.000904,
  cx: 1979.306373,
  cy: 1495.179029,
  k1: 0.1408017,
  k2: -0.41671872,
  p1: 1.06382e-3,
  p2: 1.51871e-3,
  k3: 0.23562167,
};

export function defaultFusionSettings(): FusionSettings {
  return {
    version: 1,
    registration: "unsolved_initial_guess",
    centroidRole: "trajectory_local_zero_only_not_mesh_origin",
    axisPreset: "file_y_up_z_south",
    similarity: { tx: 0, ty: 0, tz: 0, yawDeg: 0, pitchDeg: 0, rollDeg: 0, scale: 1 },
    elevationOffsetM: 0,
    optical: {
      mode: "estimated_nadir_body_yaw",
      mountYawDeg: 0,
      mountPitchDeg: 0,
      mountRollDeg: 0,
      usesRawGimbalZyx: false,
    },
    timeOffsetSec: 0,
    intrinsics: {
      width: XLSX_INITIAL.width,
      height: XLSX_INITIAL.height,
      fx: XLSX_INITIAL.fx,
      fy: XLSX_INITIAL.fy,
      cx: XLSX_INITIAL.cx,
      cy: XLSX_INITIAL.cy,
      source: "xlsx_table_unverified",
    },
    distortion: {
      enabled: true,
      k1: XLSX_INITIAL.k1,
      k2: XLSX_INITIAL.k2,
      p1: XLSX_INITIAL.p1,
      p2: XLSX_INITIAL.p2,
      k3: XLSX_INITIAL.k3,
      certifiedForThisFlight: false,
    },
  };
}

export function fusionSettingsFromJson(text: string): FusionSettings {
  const value = JSON.parse(text) as FusionSettings;
  if (value.version !== 1) throw new Error("不认识的融合配置版本");
  if (value.registration !== "unsolved_initial_guess") throw new Error("不能把未解出的配准写成已完成");
  if (value.centroidRole !== "trajectory_local_zero_only_not_mesh_origin") {
    throw new Error("质心不能写成网格原点");
  }
  if (value.optical.usesRawGimbalZyx !== false) throw new Error("不能把云台 raw ZYX 当作光轴");
  if (!(value.similarity.scale > 0) || !Number.isFinite(value.similarity.scale)) throw new Error("尺度必须是正数");
  return value;
}

export function applyAxis(p: Vec3, preset: MeshAxisPreset): Vec3 {
  if (preset === "file_y_up_z_south") return { ...p };
  if (preset === "file_y_up_z_north") return { x: -p.x, y: p.y, z: -p.z };
  return { x: p.x, y: -p.z, z: p.y };
}

export function mapTrackToMesh(p: Vec3, settings: FusionSettings): Vec3 {
  const axis = applyAxis(p, settings.axisPreset);
  const s = settings.similarity.scale;
  const scaled = { x: axis.x * s, y: axis.y * s, z: axis.z * s };
  const rotation = mulMat3(
    mulMat3(rotY(settings.similarity.yawDeg), rotX(settings.similarity.pitchDeg)),
    rotZ(settings.similarity.rollDeg),
  );
  const turned = mulMat3Vec(rotation, scaled);
  return {
    x: turned.x + settings.similarity.tx,
    y: turned.y + settings.similarity.ty + settings.elevationOffsetM,
    z: turned.z + settings.similarity.tz,
  };
}

/** 在当前旋转、尺度和高程偏移下，只求平移。不能唯一确定旋转和尺度。 */
export function translationForPair(trackLocal: Vec3, meshPoint: Vec3, settings: FusionSettings): Pick<Similarity, "tx" | "ty" | "tz"> {
  const held = mapTrackToMesh(trackLocal, {
    ...settings,
    similarity: { ...settings.similarity, tx: 0, ty: 0, tz: 0 },
    elevationOffsetM: settings.elevationOffsetM,
  });
  return {
    tx: meshPoint.x - held.x,
    ty: meshPoint.y - held.y,
    tz: meshPoint.z - held.z,
  };
}

export function scaleIntrinsics(settings: FusionSettings, videoWidth: number, videoHeight: number) {
  const sx = videoWidth / settings.intrinsics.width;
  const sy = videoHeight / settings.intrinsics.height;
  return {
    width: videoWidth,
    height: videoHeight,
    fx: settings.intrinsics.fx * sx,
    fy: settings.intrinsics.fy * sy,
    cx: settings.intrinsics.cx * sx,
    cy: settings.intrinsics.cy * sy,
  };
}

/** 1 m 简化全场高度场的文件包围盒。网格原点仍是文件坐标，不是 GPS。 */
export const SIMPLIFIED_1M_BOUNDS = {
  xMin: -256,
  xMax: 245.875,
  yMin: -31.906837463378906,
  yMax: -5.542533874511719,
  zMin: -369.25,
  zMax: 362.75,
} as const;

export const RIVER_VISUAL_GUESS_NOTE =
  "视觉初值，不是控制点：画面整体像稳定下视，河道在左、路在中、房屋或农田在右，前进方向大致朝画面上方。不能据此断定垂直、正射或左右岸。高度用 50 m 外观猜测。机身航向只作图像旋转初值，不用云台 raw ZYX。";

export function applyRiverVisualGuess(settings: FusionSettings): FusionSettings {
  return {
    ...settings,
    registration: "unsolved_initial_guess",
    centroidRole: "trajectory_local_zero_only_not_mesh_origin",
    axisPreset: "file_y_up_z_south",
    similarity: { tx: 0, ty: 0, tz: 0, yawDeg: 0, pitchDeg: 0, rollDeg: 0, scale: 1 },
    elevationOffsetM: 50,
    optical: {
      mode: "estimated_nadir_body_yaw",
      mountYawDeg: 0,
      mountPitchDeg: 0,
      mountRollDeg: 0,
      usesRawGimbalZyx: false,
    },
    distortion: { ...settings.distortion, enabled: true },
  };
}

export function classifyLoadedMesh(min: Vec3, max: Vec3): "reported_heightfield" | "previous_test_channel" | "other" {
  const xSpan = max.x - min.x;
  const ySpan = max.y - min.y;
  const zSpan = max.z - min.z;
  if (xSpan > 480 && xSpan < 530 && zSpan > 700 && zSpan < 760 && ySpan > 20 && ySpan < 40 && max.y < 0 && min.y > -40) {
    return "reported_heightfield";
  }
  if (min.y < -20 && max.y < -4 && ySpan < 20 && xSpan > 400) return "previous_test_channel";
  return "other";
}

function circularMean(values: number[]): number {
  let s = 0;
  let c = 0;
  for (const deg of values) {
    const r = (deg * Math.PI) / 180;
    s += Math.sin(r);
    c += Math.cos(r);
  }
  return (Math.atan2(s, c) * 180) / Math.PI;
}

function yawForSecond(bodies: BodySample[], gps: GpsSample[], second: number, fallback: number): number {
  const rows = bodies.filter((row) => row.secondsFromRecord === second);
  if (rows.length) return circularMean(rows.map((row) => row.yawDeg));
  const courses = gps.filter((row) => row.secondsFromRecord === second).map((row) => row.courseOverGroundDeg);
  if (courses.length) return circularMean(courses);
  return fallback;
}

function cameraYaw(geoYaw: number, preset: MeshAxisPreset, mountYaw: number): number {
  const axisBias = preset === "file_y_up_z_north" ? 180 : 0;
  return degWrap(geoYaw + axisBias + mountYaw);
}

export function buildFusionPoses(tables: RiverTables, settings: FusionSettings): { poses: PoseSample[]; origin: OriginEstimate } {
  const origin = estimateTrackOrigin(tables);
  const local = trackInLocalFrame(tables, origin);
  const poses = local.map((sample) => poseFromLocal(sample, tables, settings));
  if (poses.some((pose) => !poseFinite(pose))) throw new Error("融合姿态出现非数字");
  return { poses, origin };
}

function poseFromLocal(sample: LocalTrackSample, tables: RiverTables, settings: FusionSettings): PoseSample {
  const at = mapTrackToMesh(sample, settings);
  const bodyYaw = yawForSecond(tables.body, tables.gps, sample.t, sample.yaw);
  const heading = settings.optical.mode === "estimated_nadir_body_yaw" ? bodyYaw : sample.yaw;
  const nadir = settings.optical.mode !== "level_course";
  const pitch = (nadir ? -90 : 0) + settings.optical.mountPitchDeg;
  return {
    t: sample.t,
    x: at.x,
    y: at.y,
    z: at.z,
    yaw: cameraYaw(heading, settings.axisPreset, settings.optical.mountYawDeg),
    pitch,
    roll: settings.optical.mountRollDeg,
  };
}

function poseFinite(pose: PoseSample): boolean {
  return [pose.t, pose.x, pose.y, pose.z, pose.yaw, pose.pitch, pose.roll].every(Number.isFinite);
}

export function fusionStatusLines(input: {
  settings: FusionSettings;
  origin: OriginEstimate | null;
  meshClass: ReturnType<typeof classifyLoadedMesh> | "not_loaded";
  videoName: string | null;
}): string[] {
  const meshText = {
    not_loaded: "网格未加载",
    reported_heightfield: "包围盒属于全场近似高度场（0.25 m 或 1 m 简化）。仍是上包络，没有立面，不是测量表面。文件原点不是 GPS。",
    previous_test_channel: "这是上次的测试河槽，不是全场近似高度场。",
    other: "当前网格不是上次的测试河槽，也还对不上全场高度场的公布范围。",
  }[input.meshClass];
  return [
    "配准：未解出，误差未知。下面的数都是可调初值。",
    "网格原点：保持文件坐标，没有把 GPS 质心写成网格原点。",
    input.origin
      ? `轨迹局部零点猜测：试算质心 E ${input.origin.eastM.toFixed(1)} N ${input.origin.northM.toFixed(1)}，椭球高均值 ${input.origin.verticalM.toFixed(2)} m。`
      : "还没有轨迹。",
    `轴向 ${input.settings.axisPreset}，尺度 ${input.settings.similarity.scale}，高程偏移 ${input.settings.elevationOffsetM} m。`,
    `光轴模式 ${input.settings.optical.mode}，安装偏移 航向 ${input.settings.optical.mountYawDeg}° 俯仰 ${input.settings.optical.mountPitchDeg}° 横滚 ${input.settings.optical.mountRollDeg}°。不用云台 raw ZYX。`,
    `畸变 ${input.settings.distortion.enabled ? "按表内系数估计启用" : "关闭"}，未证实属于本次录像。`,
    `时间偏移 ${input.settings.timeOffsetSec} s。位置在整秒 GPS 之间插值，不是逐帧曝光。`,
    meshText,
    input.videoName ? `录像 ${input.videoName}` : "录像未选择。不限制只能用代理文件。",
  ];
}
