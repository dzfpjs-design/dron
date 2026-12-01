/**
 * 模拟帧图只要失败一次就停止后续请求。
 * 同一序号在飞行中不重复发起。reset 之后才能手动再加载。
 */

export interface FrameGate {
  shouldStart(index: number): boolean;
  markStarted(index: number): void;
  markShown(index: number): void;
  noteFailure(index: number): boolean;
  reset(): void;
  readonly stopped: boolean;
  readonly failures: number;
}

export function createFrameGate(limit = 1): FrameGate {
  let stopped = false;
  let inflight: number | null = null;
  let shown = -1;
  let failures = 0;
  return {
    shouldStart(index: number) {
      if (stopped || index === shown || inflight === index) return false;
      return true;
    },
    markStarted(index: number) {
      inflight = index;
    },
    markShown(index: number) {
      shown = index;
      if (inflight === index) inflight = null;
    },
    noteFailure(index: number) {
      failures += 1;
      if (inflight === index) inflight = null;
      if (failures >= limit) stopped = true;
      return stopped;
    },
    reset() {
      stopped = false;
      inflight = null;
      shown = -1;
      failures = 0;
    },
    get stopped() {
      return stopped;
    },
    get failures() {
      return failures;
    },
  };
}
