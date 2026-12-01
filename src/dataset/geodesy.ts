/**
 * 高斯-克吕格 3° 带、中央经线 117°、假东 500 km。
 * 椭球常数取 CGCS2000，只作为试算公式。
 * 经纬度文件没有写明是 CGCS2000 还是 WGS84，结果不能当成已核实的 EPSG:4548。
 * 高程不参加这个平面公式，也不默认 1985 国家高程。
 */

const A = 6378137;
const F = 1 / 298.257222101;
const E2 = F * (2 - F);
const EP2 = E2 / (1 - E2);
const FALSE_EASTING = 500000;
const CM117 = (117 * Math.PI) / 180;

export interface TrialEn {
  eastM: number;
  northM: number;
  status: "trial_formula_unverified";
  horizontalDatum: "unspecified";
}

export function trialGaussKrugerCm117(latitudeDeg: number, longitudeDeg: number): TrialEn {
  const lat = (latitudeDeg * Math.PI) / 180;
  const lon = (longitudeDeg * Math.PI) / 180;
  const l = lon - CM117;
  const sin = Math.sin(lat);
  const cos = Math.cos(lat);
  const tan = Math.tan(lat);
  const n2 = EP2 * cos * cos;
  const N = A / Math.sqrt(1 - E2 * sin * sin);
  const m = meridian(lat);
  const l2 = l * l;
  const east =
    FALSE_EASTING +
    N *
      (l * cos +
        (l2 * l * Math.pow(cos, 3) * (1 - tan * tan + n2)) / 6 +
        (l2 * l2 * l * Math.pow(cos, 5) * (5 - 18 * tan * tan + Math.pow(tan, 4))) / 120);
  const north =
    m +
    (N * tan * l2 * cos * cos) / 2 +
    (N * tan * l2 * l2 * Math.pow(cos, 4) * (5 - tan * tan + 9 * n2)) / 24;
  return {
    eastM: east,
    northM: north,
    status: "trial_formula_unverified",
    horizontalDatum: "unspecified",
  };
}

function meridian(lat: number): number {
  const e4 = E2 * E2;
  const a0 = 1 - E2 / 4 - (3 * e4) / 64;
  const a2 = (3 / 8) * (E2 + e4 / 4);
  const a4 = (15 * e4) / 256;
  return A * (a0 * lat - a2 * Math.sin(2 * lat) + a4 * Math.sin(4 * lat));
}

/** 罐体工程用过的局部原点。河道数据禁止当作默认原点。 */
export const TANK_ORIGIN_NOT_FOR_RIVER = { eastM: 629024, northM: 3586203 };

export function riverOriginFromFirstFix(first: TrialEn): { eastM: number; northM: number } {
  return { eastM: first.eastM, northM: first.northM };
}
