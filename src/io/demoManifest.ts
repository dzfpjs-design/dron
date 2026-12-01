import type { Intrinsics } from "../math/types";

export interface DemoManifest {
  label: "模拟数据";
  scene: "laian" | "synthetic" | "imported";
  fps: number;
  width: number;
  height: number;
  note: string;
  frames: string[];
  intrinsics: Intrinsics;
}

export async function fetchManifest(url: string): Promise<{ manifest: DemoManifest; frameUrls: string[] }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`没有模拟录像清单 ${url}`);
  const manifest = (await res.json()) as DemoManifest;
  const base = new URL(url, window.location.href);
  return {
    manifest,
    frameUrls: manifest.frames.map((rel) => new URL(rel, base).href),
  };
}
