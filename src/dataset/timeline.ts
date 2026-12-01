import type { BodySample, DatasetConfig, FcTimeSample, GimbalSample, GpsSample, Quat, RiverTables } from "./types";
import { quatFromReportedZyx, quatNormalize, quatSlerp } from "./quat";
import { frameTime, lockedMediaTime } from "../math/timeSync";

export interface SyncReport {
  gpsRows: number;
  bodyRows: number;
  gimbalRows: number;
  fcTimeRows: number;
  uniqueGpsUnixSeconds: number;
  duplicatedGpsStamps: number;
  gpsSecondsFrom: number[];
  missingFcSecondsFrom: number[];
  gimbalBootAlwaysZero: boolean;
  gnssYawAllUnavailable: boolean;
  /** 首条 GPS 的 Unix 整秒减去开录日志整秒，单位秒。只说明标签差，不是曝光偏差。 */
  firstGpsVersusRecordLabelSec: number | null;
  notes: string[];
}

export interface TimedSample<T> {
  secondsFromRecord: number;
  item: T;
}

export interface BodyState {
  secondsFromRecord: number;
  /** 插值用的数学四元数，不是光轴。 */
  quat: Quat;
  rollDeg: number;
  pitchDeg: number;
  yawDeg: number;
  source: "held_log_second" | "estimated_fc_clock";
  precision: "whole_second" | "estimated_fc_clock";
}

export interface TimelineSample {
  videoTimeSec: number;
  lockedVideoTimeSec: number;
  frameIndex: number;
  logSecond: number | null;
  outOfRange: boolean;
  body: BodyState | null;
  gimbalQuat: Quat | null;
  gps: GpsSample | null;
  /** 镜头光轴。安装未标定则为 null，禁止用 raw ZYX 填充。 */
  opticalAxis: null;
  precisionNote: string;
}

export function analyzeSync(tables: RiverTables): SyncReport {
  const gpsSeconds = uniqueSorted(tables.gps.map((g) => g.secondsFromRecord));
  const stamps = new Map<number, number>();
  for (const g of tables.gps) stamps.set(g.gpsUnixUsec, (stamps.get(g.gpsUnixUsec) ?? 0) + 1);
  const fcSeconds = new Set(tables.fcTime.map((s) => s.secondsFromRecord));
  const missing: number[] = [];
  if (gpsSeconds.length) {
    for (let s = gpsSeconds[0]; s <= gpsSeconds[gpsSeconds.length - 1]; s++) {
      if (!fcSeconds.has(s)) missing.push(s);
    }
  }
  const firstGps = tables.gps[0];
  let labelDelta: number | null = null;
  if (firstGps) {
    const gpsSec = Math.round(firstGps.gpsUnixUsec / 1e6);
    const log = Date.parse(firstGps.logLocalSecond.replace(" ", "T") + "+08:00") / 1000;
    if (Number.isFinite(log)) labelDelta = gpsSec - log;
  }
  return {
    gpsRows: tables.gps.length,
    bodyRows: tables.body.length,
    gimbalRows: tables.gimbal.length,
    fcTimeRows: tables.fcTime.length,
    uniqueGpsUnixSeconds: stamps.size,
    duplicatedGpsStamps: [...stamps.values()].filter((n) => n > 1).length,
    gpsSecondsFrom: gpsSeconds,
    missingFcSecondsFrom: missing,
    gimbalBootAlwaysZero: tables.gimbal.length > 0 && tables.gimbal.every((g) => g.gimbalBootMs === 0),
    gnssYawAllUnavailable: tables.gps.length > 0 && tables.gps.every((g) => !g.gnssYawAvailable),
    firstGpsVersusRecordLabelSec: labelDelta,
    notes: [
      "GPS 时间戳只有整秒，同秒多条不能分成多次曝光。",
      "视频时刻是帧号除以帧率。MP4 创建时间不能用来同步。",
      "机身 estimated_fc_time 是估算时钟。云台 boot 毫秒若全为 0，则没有自身时间。",
    ],
  };
}

export function sampleAtVideoTime(
  tables: RiverTables,
  config: DatasetConfig,
  videoTimeSec: number,
): TimelineSample {
  const fps = config.video.fps;
  const frameCount = config.video.frameCount ?? Math.max(1, Math.round(videoTimeSec * fps) + 1);
  const frameIndex = clamp(Math.round(videoTimeSec * fps), 0, Math.max(0, frameCount - 1));
  const locked = frameCount > 1 ? lockedMediaTime(videoTimeSec, fps, frameCount) : frameTime(frameIndex, fps);
  const shifted = locked + config.timeOffsetSec;
  const logSecond = Math.round(shifted);
  const gpsSeconds = uniqueSorted(tables.gps.map((g) => g.secondsFromRecord));
  const outOfRange = gpsSeconds.length === 0 || logSecond < gpsSeconds[0] || logSecond > gpsSeconds[gpsSeconds.length - 1];
  const body = outOfRange ? null : bodyAt(tables.body, logSecond, shifted, config.intraSecondAttitude);
  const gimbal = outOfRange ? null : gimbalAt(tables.gimbal, logSecond, shifted);
  const gps = nearestBySecond(tables.gps, logSecond);
  return {
    videoTimeSec,
    lockedVideoTimeSec: locked,
    frameIndex,
    logSecond: outOfRange ? null : logSecond,
    outOfRange,
    body,
    gimbalQuat: gimbal,
    gps,
    opticalAxis: null,
    precisionNote:
      config.intraSecondAttitude === "off"
        ? "对齐到日志整秒。小数秒不是曝光时间。"
        : "秒内插值使用飞控估算时钟，仍然不是逐帧曝光。",
  };
}

function bodyAt(
  rows: BodySample[],
  logSecond: number,
  shiftedVideoSec: number,
  mode: DatasetConfig["intraSecondAttitude"],
): BodyState | null {
  const inSecond = rows.filter((r) => r.secondsFromRecord === logSecond).sort((a, b) => a.fcBootMs - b.fcBootMs);
  if (inSecond.length === 0) {
    const nearest = nearestBySecond(rows, logSecond);
    return nearest ? heldBody(nearest) : null;
  }
  if (mode === "off" || inSecond.length === 1) return heldBody(inSecond[Math.floor(inSecond.length / 2)]);
  const frac = shiftedVideoSec - Math.floor(shiftedVideoSec);
  const i = Math.min(inSecond.length - 2, Math.max(0, Math.floor(frac * (inSecond.length - 1))));
  const u = frac * (inSecond.length - 1) - i;
  const a = inSecond[i];
  const b = inSecond[i + 1];
  return {
    secondsFromRecord: logSecond,
    quat: quatSlerp(quatFromReportedZyx(a.rollDeg, a.pitchDeg, a.yawDeg), quatFromReportedZyx(b.rollDeg, b.pitchDeg, b.yawDeg), u),
    rollDeg: a.rollDeg + (b.rollDeg - a.rollDeg) * u,
    pitchDeg: a.pitchDeg + (b.pitchDeg - a.pitchDeg) * u,
    yawDeg: shortestBlend(a.yawDeg, b.yawDeg, u),
    source: "estimated_fc_clock",
    precision: "estimated_fc_clock",
  };
}

function heldBody(row: BodySample): BodyState {
  return {
    secondsFromRecord: row.secondsFromRecord,
    quat: quatFromReportedZyx(row.rollDeg, row.pitchDeg, row.yawDeg),
    rollDeg: row.rollDeg,
    pitchDeg: row.pitchDeg,
    yawDeg: row.yawDeg,
    source: "held_log_second",
    precision: "whole_second",
  };
}

function gimbalAt(rows: GimbalSample[], logSecond: number, shiftedVideoSec: number): Quat | null {
  if (rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => a.secondsFromRecord - b.secondsFromRecord);
  if (shiftedVideoSec <= sorted[0].secondsFromRecord) return quatNormalize(sorted[0].quat);
  const last = sorted[sorted.length - 1];
  if (shiftedVideoSec >= last.secondsFromRecord) return quatNormalize(last.quat);
  let i = 0;
  while (i + 1 < sorted.length && sorted[i + 1].secondsFromRecord < shiftedVideoSec) i++;
  const a = sorted[i];
  const b = sorted[Math.min(sorted.length - 1, i + 1)];
  const span = b.secondsFromRecord - a.secondsFromRecord;
  const u = span === 0 ? 0 : (shiftedVideoSec - a.secondsFromRecord) / span;
  return quatSlerp(quatNormalize(a.quat), quatNormalize(b.quat), u);
}

function nearestBySecond<T extends { secondsFromRecord: number }>(rows: T[], second: number): T | null {
  if (rows.length === 0) return null;
  let best = rows[0];
  let bestD = Math.abs(rows[0].secondsFromRecord - second);
  for (const row of rows) {
    const d = Math.abs(row.secondsFromRecord - second);
    if (d < bestD) {
      best = row;
      bestD = d;
    }
  }
  return best;
}

function shortestBlend(a: number, b: number, t: number): number {
  const d = ((b - a + 180) % 360 + 360) % 360 - 180;
  return ((a + d * t + 180) % 360 + 360) % 360 - 180;
}

function uniqueSorted(values: number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function fcBootSpanMs(rows: FcTimeSample[]): number | null {
  if (rows.length < 2) return null;
  const boots = rows.map((r) => r.fcBootMs);
  return Math.max(...boots) - Math.min(...boots);
}
