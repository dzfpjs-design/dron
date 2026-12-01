/** 精简包默认只走河道预设。来安和模拟帧必须由地址栏明确点名。 */

export type BootTarget = "river-preset" | "laian" | "synthetic";

export function bootTarget(sceneParam: string | null): BootTarget {
  if (sceneParam === "laian") return "laian";
  if (sceneParam === "synthetic") return "synthetic";
  return "river-preset";
}
