import { configFromJson, configToJson, defaultRiverConfig, pendingItems } from "./config";
import { estimateTrackOrigin } from "./originEstimate";
import { addTable, emptyTables } from "./parseTelemetry";
import { parseIntrinsicsXlsx } from "./xlsxIntrinsics";
import { analyzeSync, sampleAtVideoTime } from "./timeline";
import type { DatasetConfig, IntrinsicsRecord, RiverTables } from "./types";

export interface RiverSession {
  tables: RiverTables;
  config: DatasetConfig;
}

export function createSession(): RiverSession {
  return { tables: emptyTables(), config: defaultRiverConfig(null) };
}

export function ingestCsv(session: RiverSession, text: string): void {
  addTable(session.tables, text);
  const intrinsics = session.config.intrinsics;
  const offset = session.config.timeOffsetSec;
  const intra = session.config.intraSecondAttitude;
  session.config = defaultRiverConfig(session.tables, intrinsics.source === "brochure_estimate" ? undefined : intrinsics);
  session.config.timeOffsetSec = offset;
  session.config.intraSecondAttitude = intra;
}

export async function ingestXlsx(session: RiverSession, data: ArrayBuffer): Promise<void> {
  session.config.intrinsics = await parseIntrinsicsXlsx(data);
}

export function setTimeOffset(session: RiverSession, seconds: number): void {
  session.config.timeOffsetSec = seconds;
}

export function setIntraSecond(session: RiverSession, on: boolean): void {
  session.config.intraSecondAttitude = on ? "estimated_fc_clock" : "off";
}

export function exportConfig(session: RiverSession): string {
  return configToJson(session.config);
}

export function importConfig(text: string): DatasetConfig {
  return configFromJson(text);
}

export function applyEstimatedOrigin(session: RiverSession): void {
  if (session.tables.gps.length < 2) return;
  const estimate = estimateTrackOrigin(session.tables);
  session.config.localOrigin = {
    source: "track_centroid_trial_en",
    eastM: estimate.eastM,
    northM: estimate.northM,
    note: estimate.note,
  };
  session.config.mesh = {
    status: "test_envelope",
    format: "glb_or_gltf_draco_ok",
    crs: "trial_gk_cm117_unverified",
    originNote: estimate.note,
  };
}

export function statusText(session: RiverSession, videoTimeSec = 0): string {
  const sync = analyzeSync(session.tables);
  const sample = sampleAtVideoTime(session.tables, session.config, videoTimeSec);
  const pending = pendingItems(session.config, session.tables);
  const lines = [
    `GPS ${sync.gpsRows} 行，唯一整秒戳 ${sync.uniqueGpsUnixSeconds}，重复戳 ${sync.duplicatedGpsStamps}`,
    `机身 ${sync.bodyRows} 行，云台 ${sync.gimbalRows} 行，飞控授时 ${sync.fcTimeRows} 行`,
    `飞控授时缺秒 ${sync.missingFcSecondsFrom.length} 个`,
    `镜头光轴：${sample.opticalAxis === null ? "未输出" : "已输出"}`,
    sample.precisionNote,
  ];
  if (session.tables.gps.length >= 2) {
    const estimate = estimateTrackOrigin(session.tables);
    lines.push(
      `估计原点 试算 E ${estimate.eastM.toFixed(1)}  N ${estimate.northM.toFixed(1)}  椭球高均值 ${estimate.verticalM.toFixed(2)} m（基准未知）`,
    );
    lines.push(`航迹约 ${estimate.trackLengthM.toFixed(0)} m，质心距首秒 ${estimate.firstFixOffsetM.toFixed(0)} m`);
  }
  lines.push("待标定：", ...pending.map((item) => `- ${item.title}：${item.detail}`));
  return lines.join("\n");
}
