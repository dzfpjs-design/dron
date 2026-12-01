import type { BodySample, FcTimeSample, GimbalSample, GpsSample, Quat, RiverTables } from "./types";

export type TableKind = "gps" | "body" | "gimbal" | "fc_time";

function num(row: Record<string, string>, key: string): number {
  const v = Number(row[key]);
  if (!Number.isFinite(v)) throw new Error(`字段 ${key} 不是数字`);
  return v;
}

export function parseCsv(text: string): Record<string, string>[] {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = src.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length < 2) throw new Error("CSV 没有数据行");
  const header = splitCsvLine(lines[0]);
  return lines.slice(1).map((line) => {
    const cells = splitCsvLine(line);
    const row: Record<string, string> = {};
    header.forEach((key, i) => {
      row[key] = cells[i] ?? "";
    });
    return row;
  });
}

function splitCsvLine(line: string): string[] {
  return line.split(",").map((c) => c.trim());
}

export function detectKind(header: string[]): TableKind {
  const h = new Set(header);
  if (h.has("latitude_deg") && h.has("gps_unix_usec_raw")) return "gps";
  if (h.has("roll_deg") && h.has("fc_boot_ms")) return "body";
  if (h.has("qw") && h.has("raw_ZYX_yaw_deg")) return "gimbal";
  if (h.has("time_unix_usec") && h.has("fc_boot_ms")) return "fc_time";
  throw new Error(`无法识别遥测表头：${header.join(",")}`);
}

export function parseTable(text: string): { kind: TableKind; rows: GpsSample[] | BodySample[] | GimbalSample[] | FcTimeSample[] } {
  const records = parseCsv(text);
  const kind = detectKind(Object.keys(records[0]));
  if (kind === "gps") return { kind, rows: records.map(parseGps) };
  if (kind === "body") return { kind, rows: records.map(parseBody) };
  if (kind === "gimbal") return { kind, rows: records.map(parseGimbal) };
  return { kind, rows: records.map(parseFc) };
}

function parseGps(row: Record<string, string>): GpsSample {
  const yawRaw = num(row, "gnss_yaw_raw_cdeg_0_unavailable");
  return {
    logLocalSecond: row.log_local_second,
    secondsFromRecord: num(row, "seconds_from_record_command_second_approx"),
    gpsUnixUsec: num(row, "gps_unix_usec_raw"),
    latitudeDeg: num(row, "latitude_deg"),
    longitudeDeg: num(row, "longitude_deg"),
    altMslM: num(row, "alt_msl_m"),
    altEllipsoidM: num(row, "alt_ellipsoid_m"),
    fixType: num(row, "fix_type"),
    satellites: num(row, "satellites"),
    groundSpeedMS: num(row, "ground_speed_m_s"),
    courseOverGroundDeg: num(row, "course_over_ground_deg"),
    gnssYawRawCdeg: yawRaw,
    gnssYawAvailable: yawRaw !== 0,
  };
}

function parseBody(row: Record<string, string>): BodySample {
  return {
    logLocalSecond: row.log_local_second,
    secondsFromRecord: num(row, "seconds_from_record_command_second_approx"),
    fcBootMs: num(row, "fc_boot_ms"),
    estimatedFcTimeIso: row.estimated_fc_time_utc_plus_8,
    rollDeg: num(row, "roll_deg"),
    pitchDeg: num(row, "pitch_deg"),
    yawDeg: num(row, "yaw_deg"),
    rollRateDegS: num(row, "roll_rate_deg_s"),
    pitchRateDegS: num(row, "pitch_rate_deg_s"),
    yawRateDegS: num(row, "yaw_rate_deg_s"),
  };
}

function parseGimbal(row: Record<string, string>): GimbalSample {
  const quat: Quat = {
    w: num(row, "qw"),
    x: num(row, "qx"),
    y: num(row, "qy"),
    z: num(row, "qz"),
  };
  return {
    logLocalSecond: row.log_local_second,
    secondsFromRecord: num(row, "seconds_from_record_command_second_approx"),
    gimbalBootMs: num(row, "gimbal_boot_ms"),
    gimbalFlags: num(row, "gimbal_flags"),
    quat,
    rawZyxRollDeg: num(row, "raw_ZYX_roll_deg"),
    rawZyxPitchDeg: num(row, "raw_ZYX_pitch_deg"),
    rawZyxYawDeg: num(row, "raw_ZYX_yaw_deg"),
  };
}

function parseFc(row: Record<string, string>): FcTimeSample {
  return {
    logLocalSecond: row.log_local_second,
    secondsFromRecord: num(row, "seconds_from_record_command_second_approx"),
    timeUnixUsec: num(row, "time_unix_usec"),
    timeIso: row.time_utc_plus_8,
    fcBootMs: num(row, "fc_boot_ms"),
  };
}

export function emptyTables(): RiverTables {
  return { gps: [], body: [], gimbal: [], fcTime: [] };
}

export function addTable(tables: RiverTables, text: string): TableKind {
  const parsed = parseTable(text);
  if (parsed.kind === "gps") tables.gps = parsed.rows as GpsSample[];
  if (parsed.kind === "body") tables.body = parsed.rows as BodySample[];
  if (parsed.kind === "gimbal") tables.gimbal = parsed.rows as GimbalSample[];
  if (parsed.kind === "fc_time") tables.fcTime = parsed.rows as FcTimeSample[];
  return parsed.kind;
}
