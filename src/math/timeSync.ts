/**
 * 时间轴是纯函数：录像时间 + 偏移 → 轨迹时间 → 姿态 / 帧号。
 * 与播放方向无关，向前或向后拖动到同一时刻得到同一结果。
 */

export function videoTimeToTrajectoryTime(videoTimeSec: number, timeOffsetSec: number): number {
  return videoTimeSec + timeOffsetSec;
}

/** 帧 i 对应时刻 i/fps。半帧进位，只处理非负时间。 */
export function frameIndexForTime(videoTimeSec: number, fps: number, frameCount: number): number {
  if (frameCount <= 0) return 0;
  if (!(fps > 0)) throw new Error("fps 必须为正");
  const t = Math.max(0, videoTimeSec);
  let i = Math.floor(t * fps + 0.5);
  if (i > frameCount - 1) i = frameCount - 1;
  return i;
}

export function frameTime(index: number, fps: number): number {
  return index / fps;
}

/** 播放时姿态和画面共用这一时刻，避免帧还没换、投影相机已经往前滑。 */
export function lockedMediaTime(videoTimeSec: number, fps: number, frameCount: number): number {
  return frameTime(frameIndexForTime(videoTimeSec, fps, frameCount), fps);
}

export function videoDuration(frameCount: number, fps: number): number {
  if (frameCount <= 0) return 0;
  return (frameCount - 1) / fps;
}
