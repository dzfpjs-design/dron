/**
 * 遮挡判断用沿投影相机光轴的距离（米），不是窗口深度，也不是激光斜距。
 * fragmentDistance > storedDistance + bias 视为被更近的表面挡住。
 * bias 是数值容差，用来压自遮挡斑点，不是测量值。
 */
export function isOccluded(fragmentDistance: number, storedDistance: number, biasMeters: number): boolean {
  if (!(fragmentDistance > 0) || !(storedDistance > 0)) return true;
  return fragmentDistance > storedDistance + biasMeters;
}
