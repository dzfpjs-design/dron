import type { GpsSample, RiverTables } from "./types";
import { trialGaussKrugerCm117 } from "./geodesy";

/**
 * 检查纪要里 400 个等间隔高斯中心的抽样范围，不是 4.2GB 文件的全图包围盒。
 * y 跨度只有约 29 m，暂按“向上”使用。这是假设。
 */
export const PLY_SAMPLE_AABB = {
  xMin: -237.1,
  xMax: 219.5,
  yMin: -32,
  yMax: -3.1,
  zMin: -362.4,
  zMax: 348.2,
} as const;

export interface TrackFix {
  tSec: number;
  eastM: number;
  northM: number;
  altEllipsoidM: number;
  altMslM: number;
  courseDeg: number;
}

export interface OriginEstimate {
  source: "track_centroid_trial_en";
  eastM: number;
  northM: number;
  /** 各整秒椭球高的平均。不是 1985 国家高程，基准仍未知。 */
  verticalM: number;
  verticalQuantity: "mean_alt_ellipsoid_m";
  verticalDatum: "unknown";
  axis: "gltf_x_east_y_up_z_south_hypothesis";
  uniqueSeconds: number;
  trackLengthM: number;
  /** 首条整秒相对质心的平面距离，用来说明没有把航迹北端当成原点。 */
  firstFixOffsetM: number;
  note: string;
}

export interface LocalTrackSample {
  t: number;
  x: number;
  y: number;
  z: number;
  /** 地面航迹角，0 为北、顺时针。不是镜头光轴。 */
  yaw: number;
  pitch: number;
  roll: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function circularMeanDeg(values: number[]): number {
  let s = 0;
  let c = 0;
  for (const deg of values) {
    const r = (deg * Math.PI) / 180;
    s += Math.sin(r);
    c += Math.cos(r);
  }
  const deg = (Math.atan2(s, c) * 180) / Math.PI;
  return (deg + 360) % 360;
}

/** 每个日志整秒取中位经纬度再投影。同秒重复戳不当成多次定位。 */
export function fixesPerLogSecond(gps: GpsSample[]): TrackFix[] {
  const groups = new Map<number, GpsSample[]>();
  for (const row of gps) {
    const list = groups.get(row.secondsFromRecord) ?? [];
    list.push(row);
    groups.set(row.secondsFromRecord, list);
  }
  const seconds = [...groups.keys()].sort((a, b) => a - b);
  return seconds.map((tSec) => {
    const rows = groups.get(tSec)!;
    const lat = median(rows.map((row) => row.latitudeDeg));
    const lon = median(rows.map((row) => row.longitudeDeg));
    const en = trialGaussKrugerCm117(lat, lon);
    return {
      tSec,
      eastM: en.eastM,
      northM: en.northM,
      altEllipsoidM: median(rows.map((row) => row.altEllipsoidM)),
      altMslM: median(rows.map((row) => row.altMslM)),
      courseDeg: circularMeanDeg(rows.map((row) => row.courseOverGroundDeg)),
    };
  });
}

export function estimateTrackOrigin(tables: RiverTables): OriginEstimate {
  const fixes = fixesPerLogSecond(tables.gps);
  if (fixes.length < 2) throw new Error("GPS 整秒不足，无法估计原点");
  const eastM = mean(fixes.map((fix) => fix.eastM));
  const northM = mean(fixes.map((fix) => fix.northM));
  const verticalM = mean(fixes.map((fix) => fix.altEllipsoidM));
  let length = 0;
  for (let i = 1; i < fixes.length; i++) {
    length += Math.hypot(fixes[i].eastM - fixes[i - 1].eastM, fixes[i].northM - fixes[i - 1].northM);
  }
  const firstFixOffsetM = Math.hypot(fixes[0].eastM - eastM, fixes[0].northM - northM);
  return {
    source: "track_centroid_trial_en",
    eastM,
    northM,
    verticalM,
    verticalQuantity: "mean_alt_ellipsoid_m",
    verticalDatum: "unknown",
    axis: "gltf_x_east_y_up_z_south_hypothesis",
    uniqueSeconds: fixes.length,
    trackLengthM: length,
    firstFixOffsetM,
    note:
      "场景原点取各日志整秒 GPS 中位后的试算平面坐标质心。高斯抽样包围盒跨过局部零点，所以不用航迹北端，也不用罐体原点。高程减去椭球高均值，不写成 1985。轴向是假设：+X 东，+Y 上，+Z 南。",
  };
}

export function trackInLocalFrame(tables: RiverTables, origin: OriginEstimate): LocalTrackSample[] {
  return fixesPerLogSecond(tables.gps).map((fix) => ({
    t: fix.tSec,
    x: fix.eastM - origin.eastM,
    y: fix.altEllipsoidM - origin.verticalM,
    z: origin.northM - fix.northM,
    yaw: fix.courseDeg,
    pitch: 0,
    roll: 0,
  }));
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
