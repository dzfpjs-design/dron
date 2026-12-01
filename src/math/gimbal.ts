import { GIMBAL_RANGE_SE } from "./types";
import type { PoseSample } from "./types";

/**
 * 只检查俯仰和横滚。存储的航向是世界方位角；
 * 彩页 ±150° 是相对机头的云台机械限位，零位未定义，不能拿来夹世界航向。
 */
export function gimbalRangeWarnings(pose: Pick<PoseSample, "yaw" | "pitch" | "roll">): string[] {
  const notes: string[] = [];
  if (Math.abs(pose.roll) > GIMBAL_RANGE_SE.rollAbsMax) {
    notes.push(`横滚 ${pose.roll.toFixed(1)}° 超出彩页机械范围 ±${GIMBAL_RANGE_SE.rollAbsMax}°`);
  }
  if (pose.pitch < GIMBAL_RANGE_SE.pitchMin || pose.pitch > GIMBAL_RANGE_SE.pitchMax) {
    notes.push(
      `俯仰 ${pose.pitch.toFixed(1)}° 超出彩页机械范围 ${GIMBAL_RANGE_SE.pitchMin}° 至 +${GIMBAL_RANGE_SE.pitchMax}°`,
    );
  }
  return notes;
}
