/**
 * 来安样本坐标。
 * glTF：Y 向上，无节点变换。+X 东，+Y 上，+Z 南。
 * EPSG:4548（CGCS2000 三度带 CM 117°，米）：
 *   E = x + 629024
 *   N = -z + 3586203
 *   Z_osgb = y
 * 垂直基准未确认，Z 只是网格里的高程数字。
 */

export const LAIAN_CRS = "EPSG:4548";
export const LAIAN_CRS_NAME = "CGCS2000 / 3-degree Gauss-Kruger CM 117E";
export const LAIAN_ORIGIN = { e: 629024, n: 3586203, z: 0 } as const;

/** 用户给出的样本范围。垂直基准未知。 */
export const LAIAN_BOUNDS_EPSG = {
  eMin: 628865.5,
  eMax: 628937.2,
  nMin: 3587331.2,
  nMax: 3587402.4,
  zMin: 48.3,
  zMax: 69.7,
} as const;

export interface Enu {
  e: number;
  n: number;
  z: number;
}

export interface LocalXyz {
  x: number;
  y: number;
  z: number;
}

export function localToEpsg4548(p: LocalXyz, origin: { e: number; n: number; z: number } = LAIAN_ORIGIN): Enu {
  return {
    e: p.x + origin.e,
    n: -p.z + origin.n,
    z: p.y,
  };
}

export function epsg4548ToLocal(p: Enu, origin: { e: number; n: number; z: number } = LAIAN_ORIGIN): LocalXyz {
  return {
    x: p.e - origin.e,
    y: p.z,
    z: origin.n - p.n,
  };
}

export function laianBoundsLocal(): { min: LocalXyz; max: LocalXyz; center: LocalXyz } {
  const a = epsg4548ToLocal({
    e: LAIAN_BOUNDS_EPSG.eMin,
    n: LAIAN_BOUNDS_EPSG.nMin,
    z: LAIAN_BOUNDS_EPSG.zMin,
  });
  const b = epsg4548ToLocal({
    e: LAIAN_BOUNDS_EPSG.eMax,
    n: LAIAN_BOUNDS_EPSG.nMax,
    z: LAIAN_BOUNDS_EPSG.zMax,
  });
  const min = {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    z: Math.min(a.z, b.z),
  };
  const max = {
    x: Math.max(a.x, b.x),
    y: Math.max(a.y, b.y),
    z: Math.max(a.z, b.z),
  };
  return {
    min,
    max,
    center: {
      x: (min.x + max.x) / 2,
      y: (min.y + max.y) / 2,
      z: (min.z + max.z) / 2,
    },
  };
}

export interface GeoMetaView {
  crs: string;
  verticalDatum: string;
  axisNote: string;
  origin: { e: number; n: number; z: number };
  raw: unknown;
  synthetic: boolean;
}

export function interpretMetadata(raw: unknown, synthetic: boolean): GeoMetaView {
  const meta = (raw ?? {}) as Record<string, unknown>;
  const crs = (meta.crs ?? {}) as Record<string, unknown>;
  const originObj = (meta.origin ??
    meta.local_origin ??
    meta.osgb_local_origin ??
    crs.srs_origin_epsg4548_m) as Record<string, unknown> | number[] | undefined;
  let e: number = LAIAN_ORIGIN.e;
  let n: number = LAIAN_ORIGIN.n;
  let z: number = LAIAN_ORIGIN.z;
  if (Array.isArray(originObj) && originObj.length >= 2) {
    e = Number(originObj[0]);
    n = Number(originObj[1]);
    z = Number(originObj[2] ?? 0);
  } else if (originObj && !Array.isArray(originObj)) {
    e = Number(originObj.e ?? originObj.east ?? originObj.E ?? e);
    n = Number(originObj.n ?? originObj.north ?? originObj.N ?? n);
    z = Number(originObj.z ?? originObj.up ?? originObj.Z ?? z);
  }
  const vertical = String(
    crs.vertical_datum ?? meta.vertical_datum ?? meta.verticalDatum ?? meta.vertical ?? "unconfirmed",
  );
  const epsg = crs.epsg ?? meta.epsg ?? LAIAN_CRS;
  const crsName = typeof meta.crs === "string" ? meta.crs : `EPSG:${epsg}`;
  return {
    crs: crsName,
    verticalDatum: vertical,
    axisNote: "glTF Y-up：+X 东，+Y 上，+Z 南。E = x + originE，N = -z + originN，Z_osgb = y。",
    origin: { e, n, z },
    raw,
    synthetic,
  };
}
