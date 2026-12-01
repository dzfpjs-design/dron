import type { PoseSample } from "../math/types";
import { degWrap } from "../math/pose";
import type { BodySample, GpsSample, RiverTables } from "./types";
import { mapTrackToMesh, type FusionSettings } from "./fusion";

/**
 * OSGB metadata.xml 里写明的横轴墨卡托。
 * 椭球名为 WGS84。中央经线 120°，不是 117°，也没有 EPSG 代码。
 * 高程不在这个平面公式里，文件也没有垂直基准。
 */
export const OSGB_TM = {
  centralMeridianDeg: 120,
  falseEastingM: 500000,
  falseNorthingM: 0,
  originE: 398438,
  originN: 3567701,
  originZ: 0,
  semiMajorM: 6378137,
  invFlattening: 298.257223563,
  srsWkt: "",
};

export type OsbbCrs = typeof OSGB_TM;

let F = 1 / OSGB_TM.invFlattening;
let E2 = F * (2 - F);
let EP2 = E2 / (1 - E2);
let CM = (OSGB_TM.centralMeridianDeg * Math.PI) / 180;

function refreshProjectionConstants() {
  F = 1 / OSGB_TM.invFlattening;
  E2 = F * (2 - F);
  EP2 = E2 / (1 - E2);
  CM = (OSGB_TM.centralMeridianDeg * Math.PI) / 180;
}

/** 用当前 OSGB metadata.xml 的 SRS / SRSOrigin 覆盖。不会改成 CGCS2000 或 CM 117。 */
export function setOsbbCrs(crs: Partial<OsbbCrs>) {
  if (Number.isFinite(crs.centralMeridianDeg)) OSGB_TM.centralMeridianDeg = crs.centralMeridianDeg as number;
  if (Number.isFinite(crs.falseEastingM)) OSGB_TM.falseEastingM = crs.falseEastingM as number;
  if (Number.isFinite(crs.falseNorthingM)) OSGB_TM.falseNorthingM = crs.falseNorthingM as number;
  if (Number.isFinite(crs.originE)) OSGB_TM.originE = crs.originE as number;
  if (Number.isFinite(crs.originN)) OSGB_TM.originN = crs.originN as number;
  if (Number.isFinite(crs.originZ)) OSGB_TM.originZ = crs.originZ as number;
  if (Number.isFinite(crs.semiMajorM)) OSGB_TM.semiMajorM = crs.semiMajorM as number;
  if (Number.isFinite(crs.invFlattening)) OSGB_TM.invFlattening = crs.invFlattening as number;
  if (typeof crs.srsWkt === "string") OSGB_TM.srsWkt = crs.srsWkt;
  refreshProjectionConstants();
}

export const OSGB_L16_LOCAL_BOUNDS = {
  xMin: -305.1818542480469,
  xMax: 318.7611999511719,
  yMin: -510.8446960449219,
  yMax: 489.19915771484375,
  zMin: -2.534238815307617,
  zMax: 49.330101013183594,
} as const;

export function transverseMercatorCm120(latitudeDeg: number, longitudeDeg: number): { eastM: number; northM: number } {
  const lat = (latitudeDeg * Math.PI) / 180;
  const lon = (longitudeDeg * Math.PI) / 180;
  const l = lon - CM;
  const sin = Math.sin(lat);
  const cos = Math.cos(lat);
  const tan = Math.tan(lat);
  const n2 = EP2 * cos * cos;
  const radius = OSGB_TM.semiMajorM / Math.sqrt(1 - E2 * sin * sin);
  const m = meridian(lat);
  const l2 = l * l;
  const east =
    OSGB_TM.falseEastingM +
    radius *
      (l * cos +
        (l2 * l * Math.pow(cos, 3) * (1 - tan * tan + n2)) / 6 +
        (l2 * l2 * l * Math.pow(cos, 5) * (5 - 18 * tan * tan + Math.pow(tan, 4))) / 120);
  const north =
    OSGB_TM.falseNorthingM +
    m +
    (radius * tan * l2 * cos * cos) / 2 +
    (radius * tan * l2 * l2 * Math.pow(cos, 4) * (5 - tan * tan + 9 * n2)) / 24;
  return { eastM: east, northM: north };
}

function meridian(lat: number): number {
  const e4 = E2 * E2;
  const a0 = 1 - E2 / 4 - (3 * e4) / 64;
  const a2 = (3 / 8) * (E2 + e4 / 4);
  const a4 = (15 * e4) / 256;
  return OSGB_TM.semiMajorM * (a0 * lat - a2 * Math.sin(2 * lat) + a4 * Math.sin(4 * lat));
}

/** 投影坐标减去 metadata.xml 的 SRSOrigin。Z 仍是海拔加偏移，不是网格高程基准。 */
export function osgbLocalFromGeodetic(latitudeDeg: number, longitudeDeg: number, altMslM: number, elevationOffsetM: number) {
  const en = transverseMercatorCm120(latitudeDeg, longitudeDeg);
  return {
    x: en.eastM - OSGB_TM.originE,
    y: en.northM - OSGB_TM.originN,
    z: altMslM + elevationOffsetM,
    eastM: en.eastM,
    northM: en.northM,
  };
}

/** 源文件 X 东、Y 北、Z 上。观察场景仍是 X 东、Y 上、Z 南。这是显式显示变换，不改顶点里的源坐标含义。 */
export function osgbLocalToViewer(p: { x: number; y: number; z: number }) {
  return { x: p.x, y: p.z, z: -p.y };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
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

function yawForSecond(bodies: BodySample[], gps: GpsSample[], second: number, course: number): number {
  const rows = bodies.filter((row) => row.secondsFromRecord === second);
  if (rows.length) return circularMean(rows.map((row) => row.yawDeg));
  const courses = gps.filter((row) => row.secondsFromRecord === second).map((row) => row.courseOverGroundDeg);
  if (courses.length) return circularMean(courses);
  return course;
}

export function buildOsbbPoses(tables: RiverTables, settings: FusionSettings): PoseSample[] {
  const groups = new Map<number, GpsSample[]>();
  for (const row of tables.gps) {
    const list = groups.get(row.secondsFromRecord) ?? [];
    list.push(row);
    groups.set(row.secondsFromRecord, list);
  }
  const seconds = [...groups.keys()].sort((a, b) => a - b);
  if (seconds.length < 2) throw new Error("GPS 整秒不足");
  return seconds.map((second) => {
    const rows = groups.get(second)!;
    const local = osgbLocalFromGeodetic(
      median(rows.map((row) => row.latitudeDeg)),
      median(rows.map((row) => row.longitudeDeg)),
      median(rows.map((row) => row.altMslM)),
      settings.elevationOffsetM,
    );
    const viewer = osgbLocalToViewer(local);
    const placed = mapTrackToMesh(viewer, { ...settings, elevationOffsetM: 0 });
    const course = circularMean(rows.map((row) => row.courseOverGroundDeg));
    const heading = settings.optical.mode === "estimated_nadir_body_yaw"
      ? yawForSecond(tables.body, tables.gps, second, course)
      : course;
    const nadir = settings.optical.mode !== "level_course";
    return {
      t: second,
      x: placed.x,
      y: placed.y,
      z: placed.z,
      yaw: degWrap(heading + settings.optical.mountYawDeg),
      pitch: (nadir ? -90 : 0) + settings.optical.mountPitchDeg,
      roll: settings.optical.mountRollDeg,
    };
  });
}

export type OsbbAxis = "z-up-x-east-y-north" | "y-up-x-east-z-south";

/** 新网格放到 playback/osgb/ 后改这个文件即可切换，不必改播放器代码。 */
export interface OsbbSourceFile {
  id: string;
  axis: OsbbAxis;
  quality: string;
  file: string;
  status: "preview-not-final";
}

export function displayRotationX(axis: OsbbAxis): number {
  return axis === "z-up-x-east-y-north" ? -Math.PI / 2 : 0;
}

/** 固定近距俯视的地面视野（米）。不按整幅网格 624×1000 m 取景。 */
export const NADIR_GROUND_FOV_M = 320;
/** 滚轮放大（缩小地面范围）的下限：再近会贴近屋面/树顶，或穿过网格。40 m 时相机仍高出包围盒顶约 100 m，画面仍被网格和视频铺满。 */
export const NADIR_MIN_GROUND_FOV_M = 40;
/** 滚轮缩小（放大地面范围）的上限。再远会越过观察相机 far 平面（原先约 1860 m / 590 m 视野），底图和视频被裁掉。 */
export const NADIR_MAX_GROUND_FOV_M = 640;
/** 打开时沿航迹从起点往前的距离（米），避免半个窗口留在起点后方。 */
export const NADIR_LOOKAHEAD_M = 160;
export const NADIR_FOV_DEG = 18;

export function nadirDistanceForGroundSpan(groundSpanM: number) {
  const visible = Math.min(Math.max(groundSpanM, NADIR_MIN_GROUND_FOV_M), NADIR_MAX_GROUND_FOV_M);
  return visible / 2 / Math.tan((NADIR_FOV_DEG * Math.PI) / 360);
}

/**
 * 沿观察坐标航迹（X 东、Z 南，Y 上）从最早采样往前 aheadM 米，取地面观察中心。
 * y 用地面高度，不用无人机海拔。
 */
export function nadirLookAheadCenter(
  samples: { t: number; x: number; y: number; z: number }[],
  aheadM: number,
  groundY: number,
): { x: number; y: number; z: number } {
  const pts = [...samples].sort((a, b) => a.t - b.t);
  if (!pts.length) return { x: 0, y: groundY, z: 0 };
  let remain = Math.max(aheadM, 0);
  for (let i = 0; i < pts.length - 1; i++) {
    const dx = pts[i + 1].x - pts[i].x;
    const dz = pts[i + 1].z - pts[i].z;
    const d = Math.hypot(dx, dz);
    if (d < 1e-6) continue;
    if (d >= remain) {
      const u = remain / d;
      return { x: pts[i].x + dx * u, y: groundY, z: pts[i].z + dz * u };
    }
    remain -= d;
  }
  const last = pts[pts.length - 1];
  return { x: last.x, y: groundY, z: last.z };
}

/** 固定俯视。相机在取景中心正上方，屏幕上方是北（观察坐标 -Z）。groundSpanM 是地面可见范围，夹在 NADIR_MIN/MAX_GROUND_FOV_M 之间。 */
export function nadirMapCamera(center: { x: number; y: number; z: number }, groundSpanM: number) {
  const visible = Math.min(Math.max(groundSpanM, NADIR_MIN_GROUND_FOV_M), NADIR_MAX_GROUND_FOV_M);
  const fovDeg = NADIR_FOV_DEG;
  const dist = visible / 2 / Math.tan((fovDeg * Math.PI) / 360);
  return {
    fovDeg,
    position: { x: center.x, y: center.y + dist, z: center.z },
    up: { x: 0, y: 0, z: -1 },
    target: { x: center.x, y: center.y, z: center.z },
  };
}

export function parseOsbbSource(text: string): OsbbSourceFile {
  const value = JSON.parse(text) as OsbbSourceFile;
  if (value.axis !== "z-up-x-east-y-north" && value.axis !== "y-up-x-east-z-south") {
    throw new Error("OSGB source.json 的 axis 无法识别");
  }
  if (value.status !== "preview-not-final") throw new Error("这份网格还不能标成最终成果");
  if (!value.file || !value.quality) throw new Error("OSGB source.json 缺少文件或质量说明");
  return value;
}

export function osgbTrackInsideL16(samples: { x: number; y: number }[]): boolean {
  const box = OSGB_L16_LOCAL_BOUNDS;
  return samples.every((sample) => sample.x >= box.xMin && sample.x <= box.xMax && sample.y >= box.yMin && sample.y <= box.yMax);
}
