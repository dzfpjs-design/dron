import JSZip from "jszip";
import type { IntrinsicsRecord } from "./types";

/** 只读两列表格。k2 单元格里的负号可能是 Unicode 减号。 */
export async function parseIntrinsicsXlsx(data: ArrayBuffer): Promise<IntrinsicsRecord> {
  const zip = await JSZip.loadAsync(data);
  const shared = await zip.file("xl/sharedStrings.xml")?.async("string");
  const sheet = await zip.file("xl/worksheets/sheet1.xml")?.async("string");
  if (!sheet) throw new Error("xlsx 没有 sheet1");
  const strings = shared ? readSharedStrings(shared) : [];
  const rows = readSheet(sheet, strings);
  const map = new Map<string, string>();
  for (const row of rows.slice(1)) {
    if (row.length >= 2) map.set(row[0], row[1]);
  }
  const fx = must(map, "水平焦距 fx（像素）");
  const fy = must(map, "垂直焦距 fy（像素）");
  const cx = must(map, "主点横坐标 cx（像素）");
  const cy = must(map, "主点纵坐标 cy（像素）");
  return {
    source: "xlsx_table_unverified",
    width: 4000,
    height: 3000,
    fx,
    fy,
    cx,
    cy,
    distortion: {
      model: "brown_conrady_k1k2p1p2k3",
      k1: must(map, "径向畸变 k1"),
      k2: must(map, "径向畸变 k2"),
      p1: must(map, "切向畸变 p1"),
      p2: must(map, "切向畸变 p2"),
      k3: must(map, "径向畸变 k3"),
    },
    reportedHfovDeg: angle(map.get("水平视场角（针孔模型推算）")),
    reportedVfovDeg: angle(map.get("垂直视场角（针孔模型推算）")),
    certifiedForThisFlight: false,
    note: "表格已读入。未证明标定过程、镜头档位或是否已对本次 MP4 去畸变。投影网格前不把这些系数当成已生效标定。",
  };
}

function must(map: Map<string, string>, key: string): number {
  const raw = map.get(key);
  if (raw == null) throw new Error(`内参表缺少 ${key}`);
  const n = Number(raw.replace(/−/g, "-").replace(/,/g, ""));
  if (!Number.isFinite(n)) throw new Error(`内参 ${key} 无法解析：${raw}`);
  return n;
}

function angle(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.replace("°", "").replace(/−/g, "-"));
  return Number.isFinite(n) ? n : null;
}

function readSharedStrings(xml: string): string[] {
  const out: string[] = [];
  const si = xml.split(/<si[\s>]/).slice(1);
  for (const block of si) {
    const texts = [...block.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((m) => decodeXml(m[1]));
    out.push(texts.join(""));
  }
  return out;
}

function readSheet(xml: string, strings: string[]): string[][] {
  const rows: string[][] = [];
  for (const rowXml of xml.split(/<row[\s>]/).slice(1)) {
    const cells: string[] = [];
    for (const cell of rowXml.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cell[1];
      const body = cell[2];
      const ref = /r="([A-Z]+)/.exec(attrs)?.[1] ?? "A";
      const col = ref.charCodeAt(0) - 65;
      const t = /t="([^"]+)"/.exec(attrs)?.[1];
      const v = /<v>([^<]*)<\/v>/.exec(body)?.[1] ?? "";
      const value = t === "s" ? strings[Number(v)] ?? "" : decodeXml(v);
      while (cells.length < col) cells.push("");
      cells[col] = value;
    }
    if (cells.length) rows.push(cells);
  }
  return rows;
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}
