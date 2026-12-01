import { LinearFilter, NoColorSpace, VideoTexture } from "three";
import { ingestCsv, ingestXlsx, type RiverSession } from "./dataset/session";
import { osgbLocalFromGeodetic, osgbLocalToViewer, setOsbbCrs, type OsbbCrs } from "./dataset/osgbFrame";
import { mapTrackToMesh, type FusionSettings } from "./dataset/fusion";
import { degWrap } from "./math/pose";
import type { PoseSample } from "./math/types";
import { playFmp4, type MseHandle } from "./liveMse";

export interface ProductContext {
  river: RiverSession;
  viewer: {
    setLiveMode(on: boolean): void;
    setLivePose(pose: PoseSample | null): void;
    setProjection(on: boolean): void;
  };
  loadSample(): Promise<void>;
  useMesh(buffer: ArrayBuffer, name: string, frame: "osgb" | "heightfield"): Promise<void>;
  useVideo(url: string, name: string): void;
  applyFusionPoses(): void;
  readFusionSettings(): FusionSettings;
  attachLiveVideo(video: HTMLVideoElement, name: string): void;
  setProjection(on: boolean): void;
  setLiveExtra(id: string, pose: PoseSample | null, texture?: VideoTexture | null): void;
  clearLiveExtras(): void;
  removeLiveExtra(id: string, disposeTexture?: boolean): void;
  overlay: HTMLElement;
  log: (msg: string) => void;
}

function $(id: string) {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少 #${id}`);
  return el;
}

async function readJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    throw new Error(res.ok ? "服务器返回了非 JSON" : `请求失败 ${res.status}`);
  }
  if (!res.ok) {
    const err = data as { error?: string };
    throw new Error(err.error || `请求失败 ${res.status}`);
  }
  return data;
}

function crsFromPayload(raw: Record<string, unknown> | undefined): Partial<OsbbCrs> | null {
  if (!raw) return null;
  const g = (key: string, alt?: string) => {
    const v = raw[key] ?? (alt ? raw[alt] : undefined);
    return typeof v === "number" ? v : Number(v);
  };
  return {
    originE: g("origin_e", "originE"),
    originN: g("origin_n", "originN"),
    originZ: g("origin_z", "originZ"),
    centralMeridianDeg: g("central_meridian_deg", "centralMeridianDeg"),
    falseEastingM: g("false_easting_m", "falseEastingM"),
    falseNorthingM: g("false_northing_m", "falseNorthingM"),
    semiMajorM: g("semi_major_m", "semiMajorM"),
    invFlattening: g("inv_flattening", "invFlattening"),
    srsWkt: typeof raw.srs_wkt === "string" ? raw.srs_wkt : typeof raw.srsWkt === "string" ? raw.srsWkt : "",
  };
}

function livePoseFromSample(sample: Record<string, unknown>, settings: FusionSettings): PoseSample | null {
  const lat = Number(sample.latitude_deg);
  const lon = Number(sample.longitude_deg);
  const alt = Number(sample.alt_msl_m);
  if (![lat, lon, alt].every(Number.isFinite)) return null;
  const local = osgbLocalFromGeodetic(lat, lon, alt, settings.elevationOffsetM);
  const viewer = osgbLocalToViewer(local);
  const placed = mapTrackToMesh(viewer, { ...settings, elevationOffsetM: 0 });
  const yaw = Number(sample.yaw_deg);
  const course = Number(sample.course_over_ground_deg);
  const heading = Number.isFinite(yaw) ? yaw : course;
  const t = Number(sample.seconds_from_record ?? sample.recv_unix ?? 0);
  return {
    t: Number.isFinite(t) ? t : 0,
    x: placed.x,
    y: placed.y,
    z: placed.z,
    yaw: degWrap(heading + settings.optical.mountYawDeg),
    pitch: -90 + settings.optical.mountPitchDeg,
    roll: settings.optical.mountRollDeg,
  };
}


type IngestChannelConfig = {
  id: string;
  enabled: boolean;
  name: string;
  rtspUrl: string;
  rtspTransport: string;
  username: string;
  password: string;
  transcode: string;
  telemetryKind: string;
  telemetryHost: string;
  telemetryPort: number;
  telemetryUrl: string;
  telemetryPath: string;
  takeoffAltM: number;
  takeoffSpeedMps: number;
  groundHoldSec?: number;
  simEastOffsetM?: number;
};

type IngestSnapshot = {
  channels?: IngestChannelSnap[];
  simulator?: { running?: boolean; detail?: string; paths?: string[]; note?: string };
  note?: string;
  error?: string;
  appliedConfig?: { channels?: IngestChannelConfig[]; token?: string };
  config?: { channels?: IngestChannelConfig[]; token?: string };
};

type IngestChannelSnap = {
  id: string;
  name?: string;
  status?: string;
  detail?: string;
  packets?: number;
  latest?: Record<string, unknown> | null;
  videoReady?: boolean;
  fmp4Url?: string | null;
  airborne?: boolean;
  takeoffReason?: string;
  telemetryKind?: string;
  rtspUrlPublic?: string;
  errors?: number;
};



function formatParams(ch: IngestChannelSnap, settings: FusionSettings, video?: HTMLVideoElement): string {
  const s = ch.latest || {};
  const w = video?.videoWidth || 0;
  const h = video?.videoHeight || 0;
  const lines = [
    `${ch.name || ch.id} · ${ch.status || "—"}`,
    ch.detail || "",
    `遥测 ${ch.packets ?? 0} 条${ch.errors ? `，错误 ${ch.errors}` : ""}`,
  ];
  if (s.latitude_deg != null) {
    lines.push(`位置 ${Number(s.latitude_deg).toFixed(7)}, ${Number(s.longitude_deg).toFixed(7)}, ${Number(s.alt_msl_m).toFixed(2)} m`);
  }
  if (s.yaw_deg != null || s.course_over_ground_deg != null) {
    lines.push(`机身 yaw ${fmtNum(s.yaw_deg)}°  pitch ${fmtNum(s.pitch_deg)}°  roll ${fmtNum(s.roll_deg)}°  航迹角 ${fmtNum(s.course_over_ground_deg)}°`);
  }
  if (s.ground_speed_m_s != null) lines.push(`地速 ${fmtNum(s.ground_speed_m_s)} m/s`);
  if (w && h) lines.push(`视频 ${w}×${h}`);
  lines.push(`内参 fx ${settings.intrinsics.fx.toFixed(1)} fy ${settings.intrinsics.fy.toFixed(1)} cx ${settings.intrinsics.cx.toFixed(1)} cy ${settings.intrinsics.cy.toFixed(1)}（播放器配置，通常不在 RTSP 里）`);
  if (ch.airborne) lines.push(`起飞：${ch.takeoffReason || "已识别"}`);
  else if (ch.takeoffReason) lines.push(ch.takeoffReason);
  if (typeof s.sim_note === "string") lines.push(String(s.sim_note));
  return lines.filter(Boolean).join("\n");
}

function fmtNum(v: unknown): string {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(2) : "—";
}

export function initProductUi(ctx: ProductContext) {
  const offline = $("product-offline");
  const live = $("product-live");
  const modeOffline = $("mode-offline") as HTMLButtonElement;
  const modeLive = $("mode-live") as HTMLButtonElement;
  const osgbStatus = $("osgb-status");
  const liveStatus = $("live-status");
  const progressWrap = $("osgb-progress-wrap");
  const progressBar = $("osgb-progress-bar") as HTMLElement;
  const progressText = $("osgb-progress-text");
  const pathInput = $("osgb-path") as HTMLInputElement;
  const cacheSelect = $("osgb-caches") as HTMLSelectElement;
  let eventSource: EventSource | null = null;
  const mse: Record<string, MseHandle> = {};
  const extraTextures: Record<string, VideoTexture> = {};
  let projectionArmed = false;
  let autoProject = true;

  function setMode(mode: "offline" | "live") {
    const liveOn = mode === "live";
    offline.hidden = liveOn;
    live.hidden = !liveOn;
    modeOffline.classList.toggle("active", !liveOn);
    modeLive.classList.toggle("active", liveOn);
    document.getElementById("app")?.classList.toggle("app-live", liveOn);
    const tools = document.getElementById("scene-tools") as HTMLDetailsElement | null;
    if (tools && !liveOn && !tools.dataset.userOpened) tools.open = true;
    ctx.viewer.setLiveMode(liveOn);
    if (!liveOn) ctx.viewer.setLivePose(null);
    if (liveOn) {
      const panel = document.getElementById("product-panel");
      const aside = document.querySelector("aside");
      if (panel && aside) {
        (aside as HTMLElement).scrollTop = Math.max(0, panel.offsetTop - 8);
      }
    }
  }

  modeOffline.onclick = () => setMode("offline");
  modeLive.onclick = () => setMode("live");
  const headerLive = document.getElementById("header-live");
  if (headerLive) {
    headerLive.addEventListener("click", () => setMode("live"));
  }
  const sceneTools = document.getElementById("scene-tools");
  if (sceneTools) {
    sceneTools.addEventListener("toggle", () => {
      if ((sceneTools as HTMLDetailsElement).open) sceneTools.dataset.userOpened = "1";
    });
  }

  async function refreshCaches(selectId?: string) {
    try {
      const data = await readJson<{ caches: Array<{ id: string; lod?: number; n_tiles?: number; source_root?: string }>; root: string }>(
        "/api/osgb/caches",
      );
      cacheSelect.innerHTML = "";
      if (!data.caches.length) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "（还没有缓存）";
        cacheSelect.append(opt);
        return;
      }
      for (const item of data.caches) {
        const opt = document.createElement("option");
        opt.value = item.id;
        opt.textContent = `${item.id}${item.lod ? ` · L${item.lod}` : ""}${item.n_tiles ? ` · ${item.n_tiles} 块` : ""}`;
        cacheSelect.append(opt);
      }
      if (selectId) cacheSelect.value = selectId;
    } catch (err) {
      ctx.log(`读取缓存列表失败：${(err as Error).message}`);
    }
  }

  async function loadInfo() {
    try {
      const info = await readJson<{ defaultOsgbPath?: string }>( "/api/product");
      if (info.defaultOsgbPath && !pathInput.value) pathInput.value = info.defaultOsgbPath;
    } catch {
      /* 无启动器时仍可用文件选择 */
    }
    await refreshCaches();
  }

  $("prod-sample").onclick = async () => {
    osgbStatus.textContent = "正在打开示例场景…";
    try {
      await ctx.loadSample();
      osgbStatus.textContent = "已打开包内示例（OSGB L18 缓存、代理录像和遥测）。左右岸未配准。";
      ctx.overlay.textContent = "示例场景已打开。左右岸和垂直基准尚未配准。";
    } catch (err) {
      osgbStatus.textContent = `打开示例失败：${(err as Error).message}`;
    }
  };

  $("osgb-inspect").onclick = async () => {
    osgbStatus.textContent = "正在读取 metadata.xml…";
    try {
      const info = await readJson<Record<string, unknown>>("/api/osgb/inspect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: pathInput.value }),
      });
      const crs = crsFromPayload(info);
      if (crs) setOsbbCrs(crs);
      const lods = info.lods as Record<string, number> | undefined;
      const lodLine = lods ? Object.entries(lods).map(([k, v]) => `L${k}:${v}`).join("，") : "无";
      osgbStatus.textContent = [
        `目录 ${info.root}`,
        `SRSOrigin ${info.origin_e}, ${info.origin_n}, ${info.origin_z}`,
        `中央经线 ${info.central_meridian_deg}°（按文件读取，未改成 117°）`,
        `瓦片文件夹 ${info.tile_folders}，级别 ${lodLine}`,
        "源目录不会被写入。垂直基准若文件未写则保持未知。",
      ].join("\n");
    } catch (err) {
      osgbStatus.textContent = `读取失败：${(err as Error).message}`;
    }
  };

  $("osgb-import").onclick = async () => {
    progressWrap.hidden = false;
    progressBar.style.width = "2%";
    progressText.textContent = "已提交转换任务…";
    osgbStatus.textContent = "正在转换。任务在本地进行，不会写入 OSGB 源目录。请稍候。";
    try {
      const fillLod = ($("osgb-lod") as HTMLSelectElement).value === "18" ? 17 : undefined;
      const job = await readJson<{ id: string; error?: string }>("/api/osgb/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: pathInput.value,
          lod: Number(($("osgb-lod") as HTMLSelectElement).value),
          fillLod,
        }),
      });
      const timer = window.setInterval(async () => {
        try {
          const st = await readJson<{ status: string; progress: number; message: string; error?: string; cacheId?: string; summary?: { crs?: Record<string, unknown> } }>(
            `/api/osgb/jobs/${job.id}`,
          );
          progressBar.style.width = `${Math.round((st.progress || 0) * 100)}%`;
          progressText.textContent = st.message || st.status;
          if (st.status === "done") {
            window.clearInterval(timer);
            progressBar.style.width = "100%";
            osgbStatus.textContent = "转换完成。正在打开缓存…";
            await refreshCaches(st.cacheId);
            if (st.summary?.crs) setOsbbCrs(crsFromPayload(st.summary.crs) || {});
            if (st.cacheId) await openCache(st.cacheId);
          } else if (st.status === "error") {
            window.clearInterval(timer);
            osgbStatus.textContent = `转换失败：${st.error || st.message}`;
          }
        } catch (err) {
          window.clearInterval(timer);
          osgbStatus.textContent = `查询任务失败：${(err as Error).message}`;
        }
      }, 800);
    } catch (err) {
      osgbStatus.textContent = `无法开始转换：${(err as Error).message}`;
    }
  };

  async function openCache(id: string) {
    const sourceRes = await fetch(`/api/osgb/cache/${id}/source.json`);
    if (sourceRes.ok) {
      const source = await sourceRes.json() as { crs?: Record<string, unknown>; quality?: string };
      if (source.crs) setOsbbCrs(crsFromPayload(source.crs) || {});
    }
    const mesh = await fetch(`/api/osgb/cache/${id}/scene.glb`);
    if (!mesh.ok) throw new Error(`读取缓存失败 ${mesh.status}`);
    await ctx.useMesh(await mesh.arrayBuffer(), `OSGB 缓存 ${id}`, "osgb");
    osgbStatus.textContent = `已打开缓存 ${id}。坐标来自该数据集的 metadata.xml。左右岸未配准。`;
  }

  $("osgb-open-cache").onclick = async () => {
    if (!cacheSelect.value) {
      osgbStatus.textContent = "还没有可打开的缓存。";
      return;
    }
    try {
      await openCache(cacheSelect.value);
    } catch (err) {
      osgbStatus.textContent = `打开缓存失败：${(err as Error).message}`;
    }
  };

  ($("prod-cache-glb") as HTMLInputElement).onchange = async (ev) => {
    const file = (ev.target as HTMLInputElement).files?.[0];
    if (!file) return;
    await ctx.useMesh(await file.arrayBuffer(), file.name, "osgb");
    osgbStatus.textContent = `已打开本地 GLB「${file.name}」。若它不是按本程序约定转换的 OSGB 缓存，轴向可能不对。`;
  };

  ($("prod-video") as HTMLInputElement).onchange = (ev) => {
    const file = (ev.target as HTMLInputElement).files?.[0];
    if (!file) return;
    ctx.useVideo(URL.createObjectURL(file), file.name);
    ctx.overlay.textContent = `已加载视频「${file.name}」。请同时加载轨迹 CSV。`;
    if (ctx.river.tables.gps.length >= 2) {
      try { ctx.applyFusionPoses(); } catch (err) { ctx.log((err as Error).message); }
    }
  };

  ($("prod-csv") as HTMLInputElement).onchange = async (ev) => {
    const files = Array.from((ev.target as HTMLInputElement).files || []);
    if (!files.length) return;
    try {
      for (const file of files) ingestCsv(ctx.river, await file.text());
      if (ctx.river.tables.gps.length >= 2) ctx.applyFusionPoses();
      ctx.overlay.textContent = `已读取 ${files.length} 个遥测文件。整秒对齐，精度大约 ±1 秒。左右岸未配准。`;
    } catch (err) {
      ctx.overlay.textContent = `遥测读取失败：${(err as Error).message}`;
    }
  };

  ($("prod-xlsx") as HTMLInputElement).onchange = async (ev) => {
    const file = (ev.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      await ingestXlsx(ctx.river, await file.arrayBuffer());
      if (ctx.river.tables.gps.length >= 2) ctx.applyFusionPoses();
      ctx.overlay.textContent = `已读取内参表「${file.name}」，会按视频分辨率缩放。`;
    } catch (err) {
      ctx.overlay.textContent = `内参读取失败：${(err as Error).message}`;
    }
  };


  let ingestBase = "";
  let ingestToken = "";
  const watched = new Set<string>();
  const seenWatchIds = new Set<string>();
  let lastSnap: IngestSnapshot | null = null;

  function ingestOrigin(): string {
    return ingestBase.replace(/\/$/, "");
  }
  function ingestUrl(path: string): string {
    const base = ingestOrigin();
    return base ? `${base}${path}` : path;
  }
  function currentToken(): string {
    const el = document.getElementById("ingest-token") as HTMLInputElement | null;
    return (el?.value || ingestToken || "").trim();
  }
  function authHeaders(json = false): Record<string, string> {
    const headers: Record<string, string> = {};
    if (json) headers["Content-Type"] = "application/json";
    const token = currentToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }
  async function ingestJson<T>(path: string, init?: RequestInit): Promise<T> {
    return readJson<T>(ingestUrl(path), init);
  }

  function isConnectedChannel(ch: IngestChannelSnap): boolean {
    const st = ch.status || "idle";
    if (st === "idle" && !ch.videoReady && !(ch.packets ?? 0)) return false;
    return true;
  }

  function connectedList(channels: IngestChannelSnap[]): IngestChannelSnap[] {
    return channels.filter(isConnectedChannel);
  }

  function updateLiveChrome() {
    const connected = connectedList(lastSnap?.channels || []);
    const projecting = projectionArmed ? [...watched].filter((id) => connected.some((c) => c.id === id)).length : 0;
    const text = connected.length
      ? (projectionArmed
        ? `已连接 ${connected.length} 路，正在投影 ${projecting} 路`
        : `已连接 ${connected.length} 路，尚未投影`)
      : "尚未连接现场";
    for (const id of ["live-compact-status", "live-compact-side"]) {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    }
    const start = document.getElementById("live-start-proj");
    const stop = document.getElementById("live-stop-proj");
    if (start && stop) {
      start.className = projectionArmed ? "btn-secondary" : "btn-primary";
      stop.className = projectionArmed ? "btn-primary" : "btn-secondary";
    }
  }

  function renderWatchList(channels: IngestChannelSnap[]) {
    const root = document.getElementById("live-watch-list");
    const hint = document.getElementById("live-watch-hint");
    const connected = connectedList(channels);
    for (const ch of connected) {
      if (!seenWatchIds.has(ch.id)) {
        watched.add(ch.id);
        seenWatchIds.add(ch.id);
      }
    }
    for (const id of [...watched]) {
      if (!connected.some((c) => c.id === id)) watched.delete(id);
    }
    if (root) {
      const ids = connected.map((c) => c.id).join(",");
      if (root.dataset.ids !== ids) {
        root.dataset.ids = ids;
        root.innerHTML = "";
        for (const ch of connected) {
          const box = document.createElement("input");
          box.type = "checkbox";
          box.dataset.watch = ch.id;
          box.checked = watched.has(ch.id);
          root.append(box);
        }
      } else {
        for (const ch of connected) {
          const box = root.querySelector(`[data-watch="${CSS.escape(ch.id)}"]`) as HTMLInputElement | null;
          if (box) box.checked = watched.has(ch.id);
        }
      }
    }
    if (hint) {
      hint.textContent = connected.length
        ? `现场当前已接入 ${connected.length} 路。点下方监视画面可打开或关闭投影，可只看 1 路、任意几路或全部。`
        : "连接现场后，监视条会按实际接入的路数列出，不是固定三路。";
    }
    const strip = document.getElementById("live-monitor");
    const grid = document.getElementById("live-monitor-grid");
    if (strip && grid) {
      strip.hidden = !connected.length;
      const keep = new Set(connected.map((c) => c.id));
      for (const el of Array.from(grid.querySelectorAll<HTMLElement>("[data-watch]"))) {
        if (!keep.has(el.dataset.watch || "")) el.remove();
      }
    }
  }

  function applyWatchSelection() {
    const snap = lastSnap;
    if (!snap) return;
    const channels = snap.channels || [];
    let follow: ReturnType<typeof livePoseFromSample> | null = null;
    for (const ch of channels) {
      const card = document.querySelector(`#live-channel-status [data-id="${CSS.escape(ch.id)}"]`);
      const on = watched.has(ch.id);
      if (card) card.classList.toggle("is-off", !on);
      const pose = ch.latest ? livePoseFromSample(ch.latest, ctx.readFusionSettings()) : null;
      if (on && (ch.videoReady || pose)) {
        if (ch.videoReady && !extraTextures[ch.id]) startChannelMedia(ch);
        ctx.setLiveExtra(ch.id, pose, extraTextures[ch.id]);
        if (!follow && pose) follow = pose;
      } else {
        ctx.removeLiveExtra(ch.id);
      }
    }
    ctx.viewer.setLivePose(follow);
    updateLiveChrome();
  }

  function ensureChannelStatus(ch: IngestChannelSnap) {
    const grid = document.getElementById("live-monitor-grid");
    const strip = document.getElementById("live-monitor");
    if (grid && strip) {
      strip.hidden = false;
      let tile = document.getElementById(`monitor-tile-${ch.id}`) as HTMLButtonElement | null;
      if (!tile) {
        tile = document.createElement("button");
        tile.type = "button";
        tile.className = "monitor-tile";
        tile.id = `monitor-tile-${ch.id}`;
        tile.dataset.watch = ch.id;
        const video = document.createElement("video");
        video.className = "live-preview";
        video.id = `live-preview-${ch.id}`;
        video.muted = true;
        video.playsInline = true;
        const cap = document.createElement("span");
        cap.className = "monitor-cap";
        cap.dataset.label = ch.id;
        tile.append(video, cap);
        grid.append(tile);
      }
      const on = watched.has(ch.id);
      tile.classList.toggle("is-on", on);
      tile.classList.toggle("is-off", !on);
      const cap = tile.querySelector(".monitor-cap");
      if (cap) {
        const ready = ch.videoReady ? "" : " · 等待画面";
        cap.textContent = `${ch.name || ch.id}${on ? " · 已打开" : " · 已关闭"}${ready}`;
      }
    }
    const root = document.getElementById("live-channel-status");
    if (!root) return;
    let card = root.querySelector(`[data-id="${CSS.escape(ch.id)}"]`) as HTMLElement | null;
    if (!card) {
      card = document.createElement("div");
      card.className = "live-channel-diag";
      card.dataset.id = ch.id;
      const title = document.createElement("h4");
      const pre = document.createElement("pre");
      pre.className = "live-params";
      pre.id = `live-params-${ch.id}`;
      pre.textContent = "尚未接入。";
      card.append(title, pre);
      root.append(card);
    }
    const title = card.querySelector("h4");
    if (title) title.textContent = `${ch.name || ch.id} · ${ch.status || "—"}`;
    card.classList.toggle("is-off", !watched.has(ch.id));
  }

  function channelVideo(id: string, preview: boolean): HTMLVideoElement | null {
    if (preview) return document.getElementById(`live-preview-${id}`) as HTMLVideoElement | null;
    let v = document.getElementById(`live-video-${id}`) as HTMLVideoElement | null;
    if (!v) {
      const host = document.getElementById("live-texture-host") || document.body;
      if (!host) return null;
      v = document.createElement("video");
      v.id = `live-video-${id}`;
      v.muted = true;
      v.playsInline = true;
      v.hidden = true;
      v.className = "texture-only";
      host.append(v);
    }
    return v;
  }

  function stopMedia() {
    for (const h of Object.values(mse)) h.stop();
    for (const key of Object.keys(mse)) delete mse[key];
    for (const tex of Object.values(extraTextures)) tex.dispose();
    for (const key of Object.keys(extraTextures)) delete extraTextures[key];
    ctx.clearLiveExtras();
  }

  function startChannelMedia(ch: IngestChannelSnap) {
    if (!ch.fmp4Url) return;
    const abs = ingestUrl(ch.fmp4Url);
    const token = currentToken();
    const prev = channelVideo(ch.id, true);
    const texVid = channelVideo(ch.id, false);
    if (prev && !mse[`${ch.id}-preview`]) {
      mse[`${ch.id}-preview`] = playFmp4(prev, abs, token);
    }
    if (texVid && !mse[`${ch.id}-tex`]) {
      mse[`${ch.id}-tex`] = playFmp4(texVid, abs, token);
      texVid.hidden = false;
      texVid.classList.add("texture-only");
      const tex = new VideoTexture(texVid);
      tex.colorSpace = NoColorSpace;
      tex.minFilter = LinearFilter;
      tex.magFilter = LinearFilter;
      extraTextures[ch.id] = tex;
    }
  }

  function applySnapshot(snap: IngestSnapshot) {
    lastSnap = snap;
    const channels = snap.channels || [];
    renderWatchList(channels);
    const lines = [snap.note || "尚未用真正遥控器验证。"];
    if (snap.simulator?.detail) lines.push(snap.simulator.detail);
    const listen = (snap as IngestSnapshot & { listenUrls?: string[] }).listenUrls;
    if (listen?.length) lines.push(`拉流服务地址：${listen.join(" ")}`);
    let anyAirborne = false;
    let watchedAirborne = false;
    for (const ch of channels) {
      ensureChannelStatus(ch);
      if (ch.videoReady && ch.fmp4Url) startChannelMedia(ch);
      const pre = document.getElementById(`live-params-${ch.id}`);
      if (pre) pre.textContent = formatParams(ch, ctx.readFusionSettings(), channelVideo(ch.id, true) || undefined);
      lines.push(`${ch.id}: ${ch.status || "—"} 视频${ch.videoReady ? "已就绪" : "未就绪"} 遥测${ch.packets ?? 0}条${ch.airborne ? " 已起飞" : ""}`);
      if (ch.airborne) anyAirborne = true;
      if (ch.airborne && watched.has(ch.id)) watchedAirborne = true;
    }
    applyWatchSelection();
    if (autoProject && watchedAirborne && !projectionArmed) {
      armProjection(true, "已识别起飞，开始投影到三维地形。");
    }
    const hint = $("live-takeoff-hint");
    if (projectionArmed) hint.textContent = watchedAirborne
      ? "已识别起飞，正在把已打开的画面投影到三维地形。点监视条可改路数，也可手动停止投影。"
      : "正在投影（手动开启）。起飞识别仍会在诊断里更新。";
    else hint.textContent = "连接后，点场景下方的监视画面即可打开或关闭投影。识别到起飞后，已打开的路会自动投影。";
    liveStatus.textContent = lines.filter(Boolean).join("\n");
    updateLiveChrome();
    try {
      const w = window as unknown as { __dvpLive?: unknown };
      w.__dvpLive = {
        projectionArmed,
        autoProject,
        airborne: anyAirborne,
        ingestBase,
        watched: [...watched],
        connected: connectedList(channels).map((c) => c.id),
        channels: channels.map((ch) => ({
          id: ch.id,
          status: ch.status,
          videoReady: ch.videoReady,
          packets: ch.packets,
          airborne: ch.airborne,
          takeoffReason: ch.takeoffReason,
          hasLatest: Boolean(ch.latest),
          previewReady: (channelVideo(ch.id, true)?.readyState || 0) >= 2,
          previewWidth: channelVideo(ch.id, true)?.videoWidth || 0,
          watched: watched.has(ch.id),
        })),
      };
    } catch {
      /* ignore */
    }
  }

  function armProjection(on: boolean, message?: string) {
    projectionArmed = on;
    ctx.setProjection(on);
    if (message) {
      ctx.overlay.textContent = message;
      setFeedback(message, on ? "ok" : "info");
    }
  }

  function attachEvents() {
    eventSource?.close();
    const url = ingestUrl("/api/ingest/events");
    const token = currentToken();
    const sseUrl = token ? `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}` : url;
    eventSource = new EventSource(sseUrl);
    eventSource.onmessage = (ev) => {
      try {
        applySnapshot(JSON.parse(ev.data) as IngestSnapshot);
      } catch (err) {
        liveStatus.textContent = `实时消息解析失败：${(err as Error).message}`;
      }
    };
    eventSource.onerror = () => {
      liveStatus.textContent = `${liveStatus.textContent}\n事件流中断，将自动重试。`;
    };
  }

  function setFeedback(text: string, kind: "progress" | "ok" | "error" | "info" = "info") {
    const el = document.getElementById("live-feedback");
    if (el) {
      el.textContent = text;
      el.className = `live-feedback is-${kind}`;
      el.scrollIntoView({ block: "nearest" });
    }
    liveStatus.textContent = text;
  }

  function updateIngestLinks() {
    const href = ingestBase ? `${ingestOrigin()}/` : `${window.location.origin}/live-ingest`;
    for (const id of ["live-open-config", "header-live"]) {
      const link = document.getElementById(id) as HTMLAnchorElement | null;
      if (link && link.tagName === "A") {
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener";
      }
    }
    const label = document.getElementById("live-ingest-origin-label");
    if (label) {
      label.textContent = ingestBase
        ? `将连接到 ${ingestOrigin()} 。若现场就在这台电脑，也可以用本机地址。`
        : `尚未填写现场地址。若现场服务在这台电脑的 47401 端口，连接时会自动使用。也可以打开「打开现场接入」。`;
    }
  }

  async function resolveIngestOrigin() {
    const field = document.getElementById("ingest-base-url") as HTMLInputElement | null;
    const params = new URLSearchParams(window.location.search);
    let candidate = (field?.value || params.get("ingest") || "").trim();
    if (!candidate) {
      try {
        candidate = (window.localStorage.getItem("dvp-ingest-base") || "").trim();
      } catch {
        candidate = "";
      }
    }
    if (!candidate) {
      try {
        const ac = new AbortController();
        const timer = window.setTimeout(() => ac.abort(), 1500);
        const res = await fetch("http://127.0.0.1:47401/api/ingest/health", { signal: ac.signal, cache: "no-store" });
        window.clearTimeout(timer);
        if (res.ok) candidate = "http://127.0.0.1:47401";
      } catch {
        candidate = "";
      }
    }
    ingestBase = candidate.replace(/\/$/, "");
    if (field && ingestBase && !field.value) field.value = ingestBase;
    if (ingestBase) {
      try {
        window.localStorage.setItem("dvp-ingest-base", ingestBase);
      } catch {
        /* ignore */
      }
    }
    ingestToken = currentToken();
    updateIngestLinks();
  }

  async function connectToIngest() {
    ingestToken = currentToken();
    const field = document.getElementById("ingest-base-url") as HTMLInputElement | null;
    const typed = (field?.value || "").trim().replace(/\/$/, "");
    if (typed) ingestBase = typed;
    if (ingestBase) {
      try {
        window.localStorage.setItem("dvp-ingest-base", ingestBase);
      } catch {
        /* ignore */
      }
    }
    updateIngestLinks();
    setMode("live");
    setFeedback("正在连接现场…", "progress");
    try {
      const health = await ingestJson<{ tokenRequired?: boolean }>("/api/ingest/health");
      const disc = document.getElementById("token-disclosure") as HTMLDetailsElement | null;
      if (health.tokenRequired) {
        if (disc) disc.open = true;
        if (!currentToken()) {
          setFeedback("现场要求访问令牌。请填写后再点「连接现场」。", "info");
          return;
        }
      }
      const snap = await ingestJson<IngestSnapshot>("/api/ingest/status");
      ctx.viewer.setLiveMode(true);
      applySnapshot(snap);
      attachEvents();
      const ready = (snap.channels || []).filter((c) => c.videoReady);
      const n = connectedList(snap.channels || []).length;
      setFeedback(
        ready.length
          ? `已连接现场，当前接入 ${n} 路画面。点下方监视画面可选择投影哪些路。`
          : `已连上现场服务，但还没有画面到达。请到现场接入页用演示试一下，或接入真机。`,
        ready.length ? "ok" : "info",
      );
    } catch (err) {
      const message = (err as Error).message || "";
      const disc = document.getElementById("token-disclosure") as HTMLDetailsElement | null;
      if (/\b401\b/.test(message) || /未授权|令牌|token/i.test(message)) {
        if (disc) disc.open = true;
        setFeedback("现场拒绝了这次连接，可能需要访问令牌。请填写后再试。", "error");
      } else {
        setFeedback(`没能连接现场：${message}`, "error");
      }
    }
  }

  function toggleWatch(id: string, on: boolean) {
    if (on) watched.add(id);
    else watched.delete(id);
    applyWatchSelection();
    const total = connectedList(lastSnap?.channels || []).length;
    const n = [...watched].filter((wid) => (lastSnap?.channels || []).some((c) => c.id === wid)).length;
    setFeedback(n ? `正在显示 ${n} 路（共接入 ${total} 路）。未打开的路不会投影。` : `已关闭全部画面。共接入 ${total} 路，当前没有投影。`, "info");
    if (lastSnap) applySnapshot(lastSnap);
  }

  const watchRoot = document.getElementById("live-watch-list");
  if (watchRoot) {
    watchRoot.addEventListener("change", (ev) => {
      const box = (ev.target as HTMLElement).closest("input[data-watch]") as HTMLInputElement | null;
      if (!box || !box.dataset.watch) return;
      toggleWatch(box.dataset.watch, box.checked);
    });
  }
  const monitorGrid = document.getElementById("live-monitor-grid");
  if (monitorGrid) {
    monitorGrid.addEventListener("click", (ev) => {
      const tile = (ev.target as HTMLElement).closest("[data-watch]") as HTMLElement | null;
      if (!tile?.dataset.watch) return;
      ev.preventDefault();
      toggleWatch(tile.dataset.watch, !watched.has(tile.dataset.watch));
    });
  }

  const applyBtn = document.getElementById("live-apply-ingest");
  if (applyBtn) applyBtn.addEventListener("click", () => void connectToIngest());

  $("live-disconnect").onclick = async () => {
    setFeedback("正在断开现场…", "progress");
    eventSource?.close();
    eventSource = null;
    stopMedia();
    try {
      const ac = new AbortController();
      const timer = window.setTimeout(() => ac.abort(), 4000);
      await ingestJson("/api/ingest/disconnect", { method: "POST", headers: authHeaders(true), body: "{}", signal: ac.signal });
      window.clearTimeout(timer);
    } catch {
      /* 本地画面已停；现场服务若短暂未响应也不挡住操作台 */
    }
    watched.clear();
    seenWatchIds.clear();
    lastSnap = null;
    const list = document.getElementById("live-watch-list");
    if (list) {
      list.innerHTML = "";
      delete list.dataset.ids;
    }
    const grid = document.getElementById("live-monitor-grid");
    if (grid) grid.innerHTML = "";
    const strip = document.getElementById("live-monitor");
    if (strip) strip.hidden = true;
    ctx.viewer.setLiveMode(false);
    ctx.viewer.setLivePose(null);
    armProjection(false);
    updateLiveChrome();
    setFeedback("已断开现场。三维场景仍在，可再次连接。", "info");
  };

  $("live-start-proj").onclick = () => {
    autoProject = false;
    armProjection(true, "已开始把打开的实时画面投影到三维地形。");
    updateLiveChrome();
  };
  $("live-stop-proj").onclick = () => {
    autoProject = false;
    armProjection(false, "已停止投影。监视画面仍在，可再次开始投影。");
    updateLiveChrome();
  };

  void (async () => {
    await resolveIngestOrigin();
    try {
      const snap = await ingestJson<IngestSnapshot>("/api/ingest/status");
      applySnapshot(snap);
      const ready = (snap.channels || []).some((c) => c.videoReady || (c.packets ?? 0) > 0);
      if (ready) {
        ctx.viewer.setLiveMode(true);
        attachEvents();
        if ((snap.channels || []).some((c) => c.videoReady)) {
          setFeedback("现场已有实时画面。点下方监视条选择要投影的路；识别起飞后会投影到三维地形。", "ok");
        }
      }
    } catch {
      /* 现场服务尚未启动时保持提示 */
    }
  })();

  setMode("live");
  void loadInfo();
}

