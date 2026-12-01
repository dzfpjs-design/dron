/** Low-latency fMP4 playback via Media Source Extensions. */

export type MseHandle = {
  stop: () => void;
  video: HTMLVideoElement;
};

const CODEC = 'video/mp4; codecs="avc1.42E01E"';

export function playFmp4(video: HTMLVideoElement, url: string, token = ""): MseHandle {
  const ac = new AbortController();
  let stopped = false;
  const ms = new MediaSource();
  const objectUrl = URL.createObjectURL(ms);
  video.pause();
  video.src = objectUrl;
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;

  ms.addEventListener("sourceopen", () => {
    void pump(ms, video, url, token, ac, () => stopped);
  }, { once: true });

  return {
    video,
    stop() {
      stopped = true;
      ac.abort();
      try {
        if (ms.readyState === "open") ms.endOfStream();
      } catch {
        /* already closed */
      }
      video.pause();
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(objectUrl);
    },
  };
}

async function pump(
  ms: MediaSource,
  video: HTMLVideoElement,
  url: string,
  token: string,
  ac: AbortController,
  isStopped: () => boolean,
) {
  if (!MediaSource.isTypeSupported(CODEC)) {
    throw new Error("当前浏览器不能用 MSE 播放 baseline H.264 fMP4。");
  }
  const sb = ms.addSourceBuffer(CODEC);
  sb.mode = "sequence";
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { signal: ac.signal, headers, cache: "no-store" });
  if (!res.ok || !res.body) {
    throw new Error(`拉流失败 ${res.status}`);
  }
  const reader = res.body.getReader();
  const pending: Uint8Array[] = [];
  let waiting = false;

  const append = () => {
    if (waiting || isStopped() || !pending.length || sb.updating) return;
    const chunk = pending.shift()!;
    waiting = true;
    try {
      sb.appendBuffer(chunk);
    } catch {
      waiting = false;
      pending.unshift(chunk);
    }
  };
  sb.addEventListener("updateend", () => {
    waiting = false;
    if (video.buffered.length && video.paused) {
      void video.play().catch(() => undefined);
    }
    try {
      if (sb.buffered.length && video.currentTime > 0) {
        const end = sb.buffered.end(sb.buffered.length - 1);
        if (end - video.currentTime > 2.5) video.currentTime = Math.max(0, end - 0.4);
      }
    } catch {
      /* ignore seek errors */
    }
    append();
  });

  let acc = new Uint8Array(0);
  try {
    while (!isStopped()) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      const next = new Uint8Array(acc.byteLength + value.byteLength);
      next.set(acc, 0);
      next.set(value, acc.byteLength);
      acc = next;
      let offset = 0;
      while (acc.byteLength - offset >= 8) {
        const view = new DataView(acc.buffer, acc.byteOffset + offset);
        let size = view.getUint32(0);
        if (size === 1) {
          if (acc.byteLength - offset < 16) break;
          size = view.getUint32(8) * 2 ** 32 + view.getUint32(12);
        }
        if (size < 8 || acc.byteLength - offset < size) break;
        offset += size;
      }
      if (offset > 0) {
        pending.push(acc.slice(0, offset));
        acc = acc.slice(offset);
        append();
      }
    }
  } catch (err) {
    if (!isStopped() && (err as Error).name !== "AbortError") {
      console.warn("fMP4 流中断", err);
    }
  }
}
