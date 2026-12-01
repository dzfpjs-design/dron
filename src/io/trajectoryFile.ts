import type { PoseSample } from "../math/types";

export function parseTrajectoryText(text: string): PoseSample[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const json = JSON.parse(trimmed) as unknown;
    const arr = Array.isArray(json)
      ? json
      : ((json as { samples?: unknown[] }).samples ?? []);
    if (!Array.isArray(arr) || arr.length === 0) throw new Error("轨迹 JSON 里没有 samples");
    return arr.map((row, i) => sampleFromRecord(row, i));
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("//"));
  if (lines.length === 0) throw new Error("轨迹文件是空的");
  let start = 0;
  if (/[a-zA-Z]/.test(lines[0])) start = 1;
  const samples: PoseSample[] = [];
  for (const line of lines.slice(start)) {
    const p = line.split(/[,;\s]+/).map(Number);
    if (p.length < 7 || p.some((n) => !Number.isFinite(n))) {
      throw new Error(`无法解析轨迹行：${line}`);
    }
    samples.push({ t: p[0], x: p[1], y: p[2], z: p[3], yaw: p[4], pitch: p[5], roll: p[6] });
  }
  if (samples.length === 0) throw new Error("轨迹文件没有数据行");
  return samples;
}

function sampleFromRecord(row: unknown, index: number): PoseSample {
  const r = row as Record<string, unknown>;
  const num = (...keys: string[]) => {
    for (const k of keys) {
      if (r[k] !== undefined && r[k] !== null && r[k] !== "") return Number(r[k]);
    }
    return NaN;
  };
  const sample: PoseSample = {
    t: num("t", "time", "t_sec", "time_s"),
    x: num("x", "east_m", "x_east_m"),
    y: num("y", "up_m", "y_up_m"),
    z: num("z", "south_m", "z_south_m"),
    yaw: num("yaw", "yaw_deg"),
    pitch: num("pitch", "pitch_deg"),
    roll: num("roll", "roll_deg"),
  };
  if (Object.values(sample).some((v) => !Number.isFinite(v))) {
    throw new Error(`轨迹第 ${index} 个采样字段不全`);
  }
  return sample;
}
