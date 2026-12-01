/* 现场接入操作台 */
const KIND_OPTIONS = [
  ["mavlink-udp", "MAVLink UDP（常见地面站方式）"],
  ["mavlink-tcp", "MAVLink TCP"],
  ["json-lines", "JSON 行"],
  ["http-json", "按网址定期读取 JSON"],
  ["replay-csv", "本机遥测回放（不是飞机）"],
  ["csv-file", "指定 CSV 文件回放"],
];

const mse = {};
let eventSource = null;
let preferredShare = "";
let lastIngestSnap = null;
let aircraftView = "idle";
let scanTimer = null;
let manualStep = 0;
let wizardVideoKind = "rtsp-pull";
let wizardSkipVideo = false;
let ingressInfo = null;


function $(id) {
  const el = document.getElementById(id);
  if (!el) throw new Error("缺少 #" + id);
  return el;
}

function escapeAttr(v) {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function defaultChannel(n) {
  return {
    id: "ch" + n,
    enabled: true,
    name: "无人机 " + n,
    rtspUrl: "",
    rtspTransport: "tcp",
    username: "",
    password: "",
    transcode: "copy",
    videoKind: "rtsp-pull",
    rtmpPath: "",
    telemetryKind: "none",
    telemetryEnabled: false,
    telemetryHost: "127.0.0.1",
    telemetryPort: 14550,
    telemetryUrl: "",
    telemetryPath: "",
    takeoffAltM: 3,
    takeoffSpeedMps: 2,
    groundHoldSec: 0,
    simEastOffsetM: 0,
    simNorthOffsetM: 0,
  };
}

function nextChannelId(existing) {
  const used = new Set(existing.map((c) => c.id));
  let n = 1;
  while (used.has("ch" + n)) n += 1;
  return n;
}

function authHeaders(json) {
  const headers = {};
  if (json) headers["Content-Type"] = "application/json";
  const token = $("ingest-token").value.trim();
  if (token) headers.Authorization = "Bearer " + token;
  return headers;
}

async function ingestJson(path, init) {
  const res = await fetch(path, init);
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(res.ok ? "服务器返回了无法识别的内容" : "请求失败 " + res.status); }
  if (!res.ok) throw new Error(data.error || "请求失败 " + res.status);
  return data;
}

function readChannelsFromForm() {
  const cards = Array.from($("live-channels").querySelectorAll(".drone-card"));
  const list = [];
  for (const card of cards) {
    const val = (suffix) => card.querySelector('[data-f="' + suffix + '"]')?.value ?? "";
    const chk = (suffix) => card.querySelector('[data-f="' + suffix + '"]')?.checked ?? false;
    list.push({
      id: card.dataset.id || "ch" + (list.length + 1),
      enabled: chk("enabled"),
      name: val("name") || card.dataset.id,
      rtspUrl: val("rtspUrl").trim(),
      rtspTransport: val("rtspTransport") || "tcp",
      username: val("username").trim(),
      password: val("password"),
      transcode: val("transcode") || "copy",
      videoKind: val("videoKind") || "rtsp-pull",
      rtmpPath: val("rtmpPath").trim(),
      rtmpPushUrl: val("rtmpPushUrl").trim(),
      telemetryKind: val("telemetryKind") || "none",
      telemetryEnabled: chk("telemetryEnabled") || val("telemetryEnabled") === "true",
      telemetryHost: val("telemetryHost") || "127.0.0.1",
      telemetryPort: Number(val("telemetryPort") || 14550),
      telemetryUrl: val("telemetryUrl").trim(),
      telemetryPath: val("telemetryPath").trim(),
      takeoffAltM: Number(val("takeoffAltM") || 3),
      takeoffSpeedMps: Number(val("takeoffSpeedMps") || 2),
      groundHoldSec: Number(val("groundHoldSec") || 0),
      simEastOffsetM: Number(val("simEastOffsetM") || 0),
      simNorthOffsetM: Number(val("simNorthOffsetM") || 0),
    });
  }
  return list;
}

function renderChannels(channels) {
  const root = $("live-channels");
  const currentPw = {};
  for (const ch of readChannelsFromForm()) currentPw[ch.id] = ch.password;
  root.innerHTML = "";
  const list = Array.isArray(channels) && channels.length ? channels : [defaultChannel(1)];
  for (const ch of list) {
    const card = document.createElement("article");
    card.className = "drone-card";
    card.dataset.id = ch.id;
    const pw = ch.password && ch.password !== "***" ? ch.password : (currentPw[ch.id] || "");
    const kinds = KIND_OPTIONS.map(([v, lab]) =>
      '<option value="' + v + '"' + (v === ch.telemetryKind ? " selected" : "") + ">" + lab + "</option>"
    ).join("");
    card.innerHTML =
      '<div class="drone-head">' +
        "<h3>" + escapeAttr(ch.name || ("无人机")) + "</h3>" +
        '<button type="button" class="btn-danger" data-action="remove">删除</button>' +
      "</div>" +
      '<label class="check"><input data-f="enabled" type="checkbox"' + (ch.enabled ? " checked" : "") + " /> 启用这路画面</label>" +
      '<label>名称<input data-f="name" type="text" value="' + escapeAttr(ch.name || "") + '" /></label>' +
      '<input data-f="videoKind" type="hidden" value="' + escapeAttr(ch.videoKind || "rtsp-pull") + '" />' +
      '<input data-f="rtmpPath" type="hidden" value="' + escapeAttr(ch.rtmpPath || "") + '" />' +
      '<input data-f="rtmpPushUrl" type="hidden" value="' + escapeAttr(ch.rtmpPushUrl || "") + '" />' +
      '<input data-f="telemetryEnabled" type="hidden" value="' + (ch.telemetryEnabled ? "true" : "false") + '" />' +
      (ch.videoKind === "rtmp-push"
        ? ('<label>RTMP 推流地址<input type="text" class="push-url" readonly value="' + escapeAttr(ch.rtmpPushUrl || "") + '" /></label>' +
           '<p class="help">把地面站或转流软件的推流目标设成上面这一条。接入程序会从本机转出的 RTSP 拉取。</p>')
        : ('<label>视频地址<input data-f="rtspUrl" type="text" spellcheck="false" placeholder="例如 rtsp://主机:554/路径" value="' + escapeAttr(ch.rtspUrl || "") + '" /></label>' +
           '<p class="help">RTSP 拉流地址。可把账号写在地址里，或填在下面的「更多参数」。若用 RTMP 推流，请通过「添加另一架」选择该方式。</p>')) +
      (ch.videoKind === "rtmp-push" ? '<input data-f="rtspUrl" type="hidden" value="' + escapeAttr(ch.rtspUrl || "") + '" />' : "") +
      '<div class="grid-2">' +
        '<label>遥测主机<input data-f="telemetryHost" type="text" value="' + escapeAttr(ch.telemetryHost || "127.0.0.1") + '" /></label>' +
        '<label>遥测端口<input data-f="telemetryPort" type="number" value="' + escapeAttr(String(ch.telemetryPort ?? 14550)) + '" /></label>' +
      "</div>" +
      '<p class="help">向地面站或飞控要实际地址。14550 只是常见示例端口，请以地面站或飞控的实际设置为准。</p>' +
      '<details class="card-more"><summary>更多参数</summary>' +
        '<div class="grid-2">' +
          '<label>用户名<input data-f="username" type="text" autocomplete="off" value="' + escapeAttr(ch.username || "") + '" /></label>' +
          '<label>密码<input data-f="password" type="password" autocomplete="off" value="' + escapeAttr(pw) + '" /></label>' +
        "</div>" +
        '<div class="grid-2">' +
          "<label>传输方式<select data-f=\"rtspTransport\">" +
            '<option value="tcp"' + (ch.rtspTransport !== "udp" ? " selected" : "") + ">更稳定（TCP）</option>" +
            '<option value="udp"' + (ch.rtspTransport === "udp" ? " selected" : "") + ">更低延迟（UDP）</option>" +
          "</select></label>" +
          "<label>画面转换<select data-f=\"transcode\">" +
            '<option value="copy"' + (ch.transcode !== "always" ? " selected" : "") + ">尽量直接转发（更低延迟）</option>" +
            '<option value="always"' + (ch.transcode === "always" ? " selected" : "") + ">转换为更兼容的画面</option>" +
          "</select></label>" +
        "</div>" +
        "<label>遥测方式<select data-f=\"telemetryKind\">" + kinds + "</select></label>" +
        '<label>遥测网址或文件' +
          '<input data-f="telemetryUrl" type="text" spellcheck="false" placeholder="需要时填写" value="' + escapeAttr(ch.telemetryUrl || "") + '" />' +
          '<input data-f="telemetryPath" type="text" spellcheck="false" placeholder="CSV 文件路径（如需要）" value="' + escapeAttr(ch.telemetryPath || "") + '" />' +
        "</label>" +
        '<div class="grid-2">' +
          '<label>起飞高差（米）<input data-f="takeoffAltM" type="number" step="0.1" value="' + escapeAttr(String(ch.takeoffAltM ?? 3)) + '" /></label>' +
          '<label>起飞速度（米/秒）<input data-f="takeoffSpeedMps" type="number" step="0.1" value="' + escapeAttr(String(ch.takeoffSpeedMps ?? 2)) + '" /></label>' +
        "</div>" +
      "</details>" +
      '<input data-f="groundHoldSec" type="hidden" value="' + escapeAttr(String(ch.groundHoldSec ?? 0)) + '" />' +
      '<input data-f="simEastOffsetM" type="hidden" value="' + escapeAttr(String(ch.simEastOffsetM ?? 0)) + '" />' +
      '<input data-f="simNorthOffsetM" type="hidden" value="' + escapeAttr(String(ch.simNorthOffsetM ?? 0)) + '" />';
    root.append(card);
  }
}

function showPane(name) {
  const panes = document.querySelectorAll(".pane[data-pane]");
  const navs = document.querySelectorAll(".side-nav .nav-item");
  let found = false;
  for (const pane of panes) {
    const on = pane.dataset.pane === name;
    pane.hidden = !on;
    pane.classList.toggle("is-active", on);
    if (on) found = true;
  }
  for (const btn of navs) {
    const on = btn.dataset.pane === name;
    btn.classList.toggle("is-active", on);
    if (on) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  }
  if (found) {
    try { history.replaceState(null, "", "#" + name); } catch { /* ignore */ }
  }
  const host = document.querySelector(".pane-host");
  if (host) host.scrollTop = 0;
  if (name === "aircraft") {
    try { onAircraftPaneShown(); } catch (err) { console.warn(err); }
  }
}

function setHero(title, sub) {
  $("hero-title").textContent = title;
  const chrome = document.getElementById("chrome-status");
  if (chrome) chrome.textContent = title;
  if (typeof sub === "string") $("hero-sub").textContent = sub;
}

function setFeedback(text, kind) {
  const active = document.querySelector(".pane.is-active [data-live-feedback]") || document.getElementById("live-feedback");
  if (!active) return;
  active.hidden = false;
  active.textContent = text;
  active.className = "callout is-" + (kind || "info");
  active.scrollIntoView({ block: "nearest" });
}

function collectBody(save) {
  return { save, token: $("ingest-token").value, channels: readChannelsFromForm() };
}

function stopMedia() {
  for (const h of Object.values(mse)) {
    try { h.stop(); } catch { /* ignore */ }
  }
  for (const key of Object.keys(mse)) delete mse[key];
}

function ensurePreviewTile(ch) {
  const grid = $("preview-grid");
  $("preview-section").hidden = false;
  let tile = document.getElementById("tile-" + ch.id);
  if (!tile) {
    tile = document.createElement("article");
    tile.className = "preview-tile";
    tile.id = "tile-" + ch.id;
    tile.innerHTML =
      '<video class="live-preview" id="live-preview-' + escapeAttr(ch.id) + '" muted playsinline></video>' +
      '<div class="preview-meta"><strong></strong><p class="live-params" id="live-params-' + escapeAttr(ch.id) + '"></p></div>';
    grid.append(tile);
  }
  const title = tile.querySelector("strong");
  if (title) title.textContent = ch.name || ch.id;
}

function playPreview(ch) {
  if (!ch.fmp4Url) return;
  ensurePreviewTile(ch);
  const video = document.getElementById("live-preview-" + ch.id);
  if (!video || mse[ch.id]) return;
  const token = $("ingest-token").value.trim();
  mse[ch.id] = playFmp4(video, ch.fmp4Url, token);
}

const FMP4_CODEC = 'video/mp4; codecs="avc1.42E01E"';

function playFmp4(video, url, token) {
  const ac = new AbortController();
  let stopped = false;
  const ms = new MediaSource();
  const objectUrl = URL.createObjectURL(ms);
  video.pause();
  video.src = objectUrl;
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  ms.addEventListener("sourceopen", () => { void pumpFmp4(ms, video, url, token, ac, () => stopped); }, { once: true });
  return {
    stop() {
      stopped = true;
      ac.abort();
      try { if (ms.readyState === "open") ms.endOfStream(); } catch { /* ignore */ }
      video.pause();
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(objectUrl);
    },
  };
}

async function pumpFmp4(ms, video, url, token, ac, isStopped) {
  if (!MediaSource.isTypeSupported(FMP4_CODEC)) throw new Error("当前浏览器不能播放这种实时画面。");
  const sb = ms.addSourceBuffer(FMP4_CODEC);
  sb.mode = "sequence";
  const headers = {};
  if (token) headers.Authorization = "Bearer " + token;
  const res = await fetch(url, { signal: ac.signal, headers, cache: "no-store" });
  if (!res.ok || !res.body) throw new Error("拉取画面失败 " + res.status);
  const reader = res.body.getReader();
  const pending = [];
  let waiting = false;
  const append = () => {
    if (waiting || isStopped() || !pending.length || sb.updating) return;
    const chunk = pending.shift();
    waiting = true;
    try { sb.appendBuffer(chunk); } catch { waiting = false; pending.unshift(chunk); }
  };
  sb.addEventListener("updateend", () => {
    waiting = false;
    if (video.buffered.length && video.paused) void video.play().catch(() => undefined);
    try {
      if (sb.buffered.length && video.currentTime > 0) {
        const end = sb.buffered.end(sb.buffered.length - 1);
        if (end - video.currentTime > 2.5) video.currentTime = Math.max(0, end - 0.4);
      }
    } catch { /* ignore */ }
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
          size = view.getUint32(8) * (2 ** 32) + view.getUint32(12);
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
    if (!isStopped() && err.name !== "AbortError") console.warn("画面中断", err);
  }
}

function fmtNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(2) : "—";
}

function formatParams(ch) {
  const s = ch.latest || {};
  const video = document.getElementById("live-preview-" + ch.id);
  const w = video?.videoWidth || 0;
  const h = video?.videoHeight || 0;
  const bits = [];
  if (ch.videoReady || (w && h)) bits.push(w && h ? "画面 " + w + "×" + h : "已收到画面");
  else bits.push(ch.status === "error" ? "画面未到达" : "等待画面");
  if (s.latitude_deg != null) bits.push("位置已更新");
  if (ch.airborne) bits.push("已识别起飞");
  return bits.join(" · ");
}

function applySnapshot(snap) {
  lastIngestSnap = snap;
  const channels = snap.channels || [];
  const ready = channels.filter((c) => c.videoReady);
  const connected = channels.filter((c) => {
    const st = c.status || "idle";
    return st !== "idle" || c.videoReady || (c.packets ?? 0) > 0;
  });
  for (const ch of channels) {
    if (ch.videoReady && ch.fmp4Url) playPreview(ch);
    else if (connected.some((c) => c.id === ch.id)) ensurePreviewTile(ch);
    const pre = document.getElementById("live-params-" + ch.id);
    if (pre) pre.textContent = formatParams(ch);
    const tile = document.getElementById("tile-" + ch.id);
    const title = tile?.querySelector("strong");
    if (title) title.textContent = ch.name || ch.id;
  }
  const caption = $("preview-caption");
  if (ready.length) {
    setHero("已接入 " + ready.length + " 路画面", "视频已到达。把上面的地址发给后台后，办公室就可以监视和投影。");
    caption.textContent = ready.length + " 路已收到画面" + (snap.simulator?.running ? "（演示）" : "");
    $("preview-section").hidden = false;
    $("stop-demo").hidden = !snap.simulator?.running;
  } else if (channels.some((c) => c.status === "waiting-for-publisher")) {
    setHero("正在等待推流", "本机已在监听 RTMP。请把画面推到页面给出的地址，接入端会自动拉取。这不是服务器故障。");
    caption.textContent = "正在等待推流…";
    $("preview-section").hidden = false;
  } else if (connected.length) {
    setHero("正在接入", "已经向服务发出连接，正在等待视频或位置信息到达。");
    caption.textContent = "正在等待接入…";
    $("preview-section").hidden = false;
  }
  if (aircraftView === "list") {
    try { renderAircraftList(); } catch { /* ignore */ }
  }
}

function attachEvents() {
  eventSource?.close();
  const token = $("ingest-token").value.trim();
  const url = token ? "/api/ingest/events?token=" + encodeURIComponent(token) : "/api/ingest/events";
  eventSource = new EventSource(url);
  eventSource.onmessage = (ev) => {
    try { applySnapshot(JSON.parse(ev.data)); } catch { /* ignore */ }
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForVideo(withRtsp, already) {
  let snap = already;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const list = snap.channels || [];
    if (list.some((c) => c.videoReady)) break;
    if (list.some((c) => c.status === "waiting-for-publisher")) break;
    if (list.some((c) => c.status === "error" && String(c.detail || "").includes("ffmpeg"))) break;
    if (list.some((c) => (c.packets ?? 0) > 0) && !(withRtsp || []).length) break;
    await sleep(500);
    snap = await ingestJson("/api/ingest/status");
    applySnapshot(snap);
  }
  const wanted = withRtsp || [];
  const list = (snap.channels || []).filter((c) => {
    if (!wanted.length) return true;
    if (wanted.some((w) => w.id === c.id)) return true;
    return Boolean(c.telemetryEnabled) && !c.videoReady;
  });
  const ready = list.filter((c) => c.videoReady);
  const waiting = list.filter((c) => c.status === "waiting-for-publisher");
  const telem = list.filter((c) => (c.packets ?? 0) > 0);
  if (ready.length) {
    setFeedback(
      "已接入 " + ready.map((c) => c.name || c.id).join("、") + " 的画面"
      + (telem.length ? "，位置信息也已到达。" : "。位置信息还在等待。")
      + " 可以把上面的地址发给后台。尚未用真正遥控器验证。",
      "ok",
    );
    return true;
  }
  if (waiting.length) {
    const urls = waiting.map((c) => c.rtmpPushUrl || (c.name || c.id)).join("、");
    setFeedback("已准备好接收推流，正在等待画面推到 " + urls + " 。这不是服务器故障。推流开始后会自动拉取。", "info");
    setHero("正在等待推流", "本机已经在监听 RTMP。请把地面站或转流软件的目标设成页面给出的推流地址。");
    return true;
  }
  if (telem.length || list.some((c) => c.status === "listening")) {
    setFeedback(
      telem.length
        ? "已接入位置信息（" + telem.map((c) => c.name || c.id).join("、") + "）。这一路没有视频，或视频还在等待。"
        : "已开始监听位置信息。视频未接入或尚未到达。",
      "ok",
    );
    setHero("已接入位置信息", "位置信息已按你填写的方式开始接收。若还需要画面，请补充视频接入。");
    return true;
  }
  const details = list.map((c) => (c.name || c.id) + "：" + (c.detail || c.status || "没有画面")).join("；") || "服务没有返回通道状态";
  setFeedback("没有收到实时画面或位置信息。" + details + "。可检查填写项后重试，或先用演示画面试一下。", "error");
  setHero("接入没有成功", "请检查视频或位置信息填写，或改用演示画面确认本机流程是通的。");
  return false;
}

$("live-channels").addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-action=remove]");
  if (!btn) return;
  const card = btn.closest(".drone-card");
  if (!card?.dataset.id) return;
  const list = readChannelsFromForm().filter((c) => c.id !== card.dataset.id);
  renderChannels(list);
  setFeedback(list.length ? "已删除一架无人机。" : "已删完。可再添加一路，或用演示画面试一下。", "info");
});

$("live-channels").addEventListener("input", (ev) => {
  const input = ev.target.closest('[data-f="name"]');
  if (!input) return;
  const card = input.closest(".drone-card");
  const title = card?.querySelector("h3");
  if (title) title.textContent = input.value || "无人机";
});

$("add-drone").onclick = () => {
  showPane("aircraft");
  showChooser();
};

$("live-save-config").onclick = async () => {
  setFeedback("正在保存配置…", "progress");
  try {
    const snap = await ingestJson("/api/ingest/config", {
      method: "PUT",
      headers: authHeaders(true),
      body: JSON.stringify(collectBody(true)),
    });
    if (snap.config?.channels) renderChannels(snap.config.channels);
    setFeedback("配置已保存到这台现场电脑。密码不会出现在状态文字里。", "ok");
  } catch (err) {
    setFeedback("保存没有成功：" + err.message, "error");
  }
};

$("live-test").onclick = async () => {
  const channels = readChannelsFromForm();
  const enabled = channels.filter((c) => c.enabled);
  const withVideo = enabled.filter(hasVideoSource);
  const withRtsp = withVideo;
  if (!enabled.length) {
    showPane("aircraft");
    setFeedback("没有启用的飞机。请至少添加并启用一路，或点「用演示画面试一下」。", "error");
    return;
  }
  const missing = enabled.filter((c) => !hasVideoSource(c) && !hasTelemetrySource(c));
  if (missing.length) {
    showPane("aircraft");
    setFeedback(
      "「" + missing.map((c) => c.name || c.id).join("、") + "」还没有视频或位置信息。请补全后再接入，或先停用/删除该路，也可以点「用演示画面试一下」。",
      "error",
    );
    return;
  }
  const btn = $("live-test");
  btn.disabled = true;
  setFeedback("正在接入，正在检查视频和位置信息…", "progress");
  setHero("正在接入", "正在按你填写的方式连接视频和位置信息。");
  try {
    let snap = await ingestJson("/api/ingest/connect", {
      method: "POST",
      headers: authHeaders(true),
      body: JSON.stringify({ ...collectBody(false), save: false }),
    });
    if (snap.error) throw new Error(String(snap.error));
    applySnapshot(snap);
    attachEvents();
    await waitForVideo(withRtsp, snap);
  } catch (err) {
    setFeedback("接入没有成功：" + err.message, "error");
    setHero("接入没有成功", "请检查视频地址和现场服务是否仍在运行。");
  } finally {
    btn.disabled = false;
  }
};

$("demo-trial").onclick = async () => {
  const btn = $("demo-trial");
  btn.disabled = true;
  $("stop-demo").hidden = false;
  showPane("status");
  setFeedback("正在准备演示画面… 这不是真实飞机。", "progress");
  setHero("正在准备演示画面", "本机循环播放代理录像，用来确认现场到后台的通路。");
  try {
    const snap = await ingestJson("/api/ingest/simulate/start", {
      method: "POST",
      headers: authHeaders(true),
      body: JSON.stringify({
        connect: true,
        channels: 3,
        groundHoldSec: 6,
        save: false,
        currentChannels: readChannelsFromForm(),
      }),
    });
    if (snap.error) throw new Error(String(snap.error));
    if (snap.appliedConfig?.channels) renderChannels(snap.appliedConfig.channels);
    applySnapshot(snap);
    attachEvents();
    const withRtsp = (snap.appliedConfig?.channels || []).filter((c) => c.enabled && (c.rtspUrl || "").trim());
    await waitForVideo(withRtsp, snap);
  } catch (err) {
    setFeedback("演示没有启动成功：" + err.message, "error");
    setHero("演示没有启动成功", "请确认本机演示工具仍可用，或查看高级设置中的说明。");
  } finally {
    btn.disabled = false;
  }
};

$("stop-demo").onclick = async () => {
  try {
    await ingestJson("/api/ingest/simulate/stop", { method: "POST", headers: authHeaders(true), body: "{}" });
    setFeedback("已停止演示。真机配置还在，可再接入真机或重新演示。", "info");
    setHero("演示已停止", "可以接入真机画面，或再试一次演示。");
    $("stop-demo").hidden = true;
  } catch (err) {
    setFeedback("停止演示没有成功：" + err.message, "error");
  }
};

async function renderShareCard() {
  try {
    const data = await ingestJson("/api/ingest/health");
    const urls = data.listenUrls || [];
    const local = urls.filter((u) => u.indexOf("127.0.0.1") >= 0);
    const lan = urls.filter((u) => u.indexOf("127.0.0.1") < 0);
    preferredShare = (lan[0] || local[0] || (location.origin + "/")).replace(/\/?$/, "/");
    $("share-url").textContent = preferredShare;
    const alt = lan.slice(1);
    $("share-alt").innerHTML = alt.length
      ? "同一台电脑的其它网址：" + alt.map((u) => "<code>" + u + "</code>").join(" ")
      : (lan.length ? "本机访问也可用 <code>" + (local[0] || "http://127.0.0.1:47401/") + "</code>" : "没有发现局域网地址，请检查网线或 Wi-Fi 后刷新。后台若就在这台电脑上，可用本机地址。");
    const box = document.getElementById("listen-details");
    if (box) {
      box.innerHTML = "本服务在这台电脑上接收现场画面，局域网地址："
        + (lan.length ? lan.map((u) => "<code>" + u + "</code>").join("、") : "（未发现）")
        + "。本机：<code>" + (local[0] || "http://127.0.0.1:47401/") + "</code>"
        + (data.tokenRequired ? "。已启用访问令牌，后台也需要同一令牌。" : "。");
    }
  } catch (err) {
    $("share-url").textContent = location.origin + "/";
    $("share-alt").textContent = "暂时无法列出全部地址：" + err.message;
  }
}

$("copy-share").onclick = async () => {
  const text = preferredShare || $("share-url").textContent.trim();
  try {
    await navigator.clipboard.writeText(text);
    const btn = $("copy-share");
    const old = btn.textContent;
    btn.textContent = "已复制";
    setTimeout(() => { btn.textContent = old; }, 1600);
  } catch {
    setFeedback("无法自动复制，请手动选中上面的地址。", "info");
  }
};

(function initPlayerLink() {
  const a = document.getElementById("open-player");
  if (!a) return;
  if (location.port === "47371") a.setAttribute("href", "/?v=live-ops-20261130p");
})();

document.querySelector(".side-nav")?.addEventListener("click", (ev) => {
  const btn = ev.target.closest(".nav-item[data-pane]");
  if (!btn) return;
  showPane(btn.dataset.pane);
});

const initialPane = (location.hash || "").replace("#", "");
showPane(["status", "aircraft", "share", "advanced"].includes(initialPane) ? initialPane : "status");

renderChannels([defaultChannel(1)]);
void renderShareCard();

void (async () => {
  try {
    const data = await ingestJson("/api/ingest/config");
    if (data.config?.token && data.config.token !== "***") $("ingest-token").value = data.config.token;
    if (data.config?.channels?.length) renderChannels(data.config.channels);
  } catch { /* keep one empty card */ }
  try {
    const snap = await ingestJson("/api/ingest/status");
    const ready = (snap.channels || []).some((c) => c.videoReady);
    if (ready) {
      applySnapshot(snap);
      attachEvents();
    }
  } catch { /* idle */ }
})();


/* —— 无人机列表与接入向导 —— */
const MANUAL_STEPS = ["name", "video", "telemetry", "confirm"];

function isLocalSimChannel(ch) {
  if ((ch.videoKind || "") === "rtmp-push") return false;
  const url = (ch.rtspUrl || "").trim();
  if (!url) return false;
  try {
    const u = new URL(url);
    const host = (u.hostname || "").toLowerCase();
    const port = String(u.port || "");
    const path = u.pathname || "";
    if (!/^\/ch\d+\/?$/.test(path)) return false;
    if (host === "127.0.0.1" || host === "localhost") return true;
    if (port === "8554") return true;
  } catch { /* ignore */ }
  return false;
}

function hasVideoSource(ch) {
  if ((ch.videoKind || "") === "rtmp-push" && String(ch.rtmpPath || "").trim()) return true;
  return Boolean((ch.rtspUrl || "").trim());
}

function hasTelemetrySource(ch) {
  if (ch.telemetryEnabled === true || ch.telemetryEnabled === "true") {
    return (ch.telemetryKind || "none") !== "none";
  }
  return false;
}

function isPlaceholderChannel(ch) {
  return !hasVideoSource(ch) && !hasTelemetrySource(ch);
}

function isRealDrone(ch) {
  return !isPlaceholderChannel(ch) && !isLocalSimChannel(ch);
}

function realDronesFromForm() {
  return readChannelsFromForm().filter(isRealDrone);
}

function showAircraftSub(view) {
  const list = document.getElementById("aircraft-list-view");
  const chooser = document.getElementById("aircraft-chooser");
  const wiz = document.getElementById("aircraft-wizard");
  if (list) list.hidden = view !== "list";
  if (chooser) chooser.hidden = view !== "choose";
  if (wiz) wiz.hidden = view === "list" || view === "choose";
  const map = { scan: "wiz-scan", results: "wiz-results", empty: "wiz-empty", manual: "wiz-manual" };
  for (const [key, id] of Object.entries(map)) {
    const el = document.getElementById(id);
    if (el) el.hidden = view !== key;
  }
  const backList = document.getElementById("choose-back-list");
  if (backList) backList.hidden = !(view === "choose" && realDronesFromForm().length);
}

function showChooser() {
  aircraftView = "choose";
  showAircraftSub("choose");
  void stopLeftoverScan();
}

async function stopLeftoverScan() {
  if (scanTimer) {
    window.clearInterval(scanTimer);
    scanTimer = null;
  }
  try {
    const st = await ingestJson("/api/ingest/discover/status");
    if (st && st.status === "running") {
      await ingestJson("/api/ingest/discover/stop", { method: "POST", headers: authHeaders(true), body: "{}" });
    }
  } catch { /* ignore */ }
}

function onAircraftPaneShown() {
  if (realDronesFromForm().length) {
    renderAircraftList();
    showAircraftSub("list");
    aircraftView = "list";
    return;
  }
  showChooser();
}

function startDiscover() {
  aircraftView = "scan";
  showAircraftSub("scan");
  const title = document.getElementById("wiz-scan-title");
  if (title) title.textContent = "正在查找局域网中的无人机…";
  const bar = document.getElementById("wiz-progress-bar");
  if (bar) bar.style.width = "8%";
  const detail = document.getElementById("wiz-scan-detail");
  if (detail) detail.textContent = "";
  void runDiscover();
}

async function runDiscover() {
  try {
    await ingestJson("/api/ingest/discover/start", { method: "POST", headers: authHeaders(true), body: "{}" });
  } catch (err) {
    aircraftView = "empty";
    showAircraftSub("empty");
    const note = document.getElementById("wiz-empty-note");
    if (note) note.textContent = "无法开始查找：" + err.message;
    return;
  }
  if (scanTimer) window.clearInterval(scanTimer);
  const tick = async () => {
    try {
      const st = await ingestJson("/api/ingest/discover/status");
      applyDiscoverStatus(st);
      if (st.status === "done" || st.status === "cancelled") {
        window.clearInterval(scanTimer);
        scanTimer = null;
      }
    } catch (err) {
      window.clearInterval(scanTimer);
      scanTimer = null;
      aircraftView = "empty";
      showAircraftSub("empty");
      const note = document.getElementById("wiz-empty-note");
      if (note) note.textContent = "查找状态读取失败：" + err.message;
    }
  };
  await tick();
  scanTimer = window.setInterval(tick, 450);
}

function applyDiscoverStatus(st) {
  const bar = document.getElementById("wiz-progress-bar");
  if (bar) bar.style.width = Math.max(8, Math.round((Number(st.progress) || 0) * 100)) + "%";
  const title = document.getElementById("wiz-scan-title");
  if (title && aircraftView === "scan") title.textContent = st.phase || "正在查找局域网中的无人机…";
  const detail = document.getElementById("wiz-scan-detail");
  if (detail) {
    const bits = [];
    if (st.subnets && st.subnets.length) bits.push("范围 " + st.subnets.join("、"));
    if (st.elapsedSec) bits.push("已用 " + Math.round(st.elapsedSec) + " 秒");
    detail.textContent = bits.join(" · ");
  }
  if (st.status !== "done" && st.status !== "cancelled") return;
  const devices = (st.devices || []).filter((d) => !d.localDemo);
  if (devices.length) {
    aircraftView = "results";
    showAircraftSub("results");
    renderDiscoverResults(devices);
    return;
  }
  if (realDronesFromForm().length) {
    aircraftView = "list";
    renderAircraftList();
    showAircraftSub("list");
    setFeedback("没有在局域网里找到新的可加入对象。列表里已有的飞机还在。", "info");
    return;
  }
  aircraftView = "empty";
  showAircraftSub("empty");
  const note = document.getElementById("wiz-empty-note");
  if (note) note.textContent = (st.phase || "没有在局域网里找到可加入的无人机。") + " " + (st.note || "");
}

function renderDiscoverResults(devices) {
  const root = document.getElementById("wiz-result-list");
  if (!root) return;
  root.innerHTML = "";
  let joinable = 0;
  for (const dev of devices) {
    const card = document.createElement("article");
    card.className = "discover-card";
    const can = Boolean(dev.rtspUrl);
    if (can) joinable += 1;
    card.innerHTML =
      "<h3>" + escapeAttr(dev.name || dev.address) + "</h3>" +
      '<p class="help">' + escapeAttr(dev.address || "") + (dev.foundLabel ? " · 找到 " + escapeAttr(dev.foundLabel) : "") + "</p>" +
      '<p class="help">' + escapeAttr(dev.detail || "") + "</p>" +
      (dev.rtspUrl ? '<p class="help">视频：' + escapeAttr(dev.rtspUrl) + "</p>" : "") +
      '<div class="hero-actions">' +
        (can
          ? '<button type="button" class="btn-primary" data-join="' + escapeAttr(dev.id) + '">一键加入</button>'
          : '<button type="button" class="btn-secondary" data-manual-from="' + escapeAttr(dev.address || "") + '">手动补充视频地址</button>') +
      "</div>";
    root.append(card);
  }
  const all = document.getElementById("wiz-join-all");
  if (all) all.hidden = joinable < 2;
}

async function joinDevices(ids) {
  const snap = await ingestJson("/api/ingest/discover/add", {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({ devices: ids, save: true }),
  });
  if (snap.error) throw new Error(String(snap.error));
  if (snap.config?.channels) renderChannels(snap.config.channels);
  aircraftView = "list";
  renderAircraftList();
  showAircraftSub("list");
  const names = (snap.added || []).map((c) => c.name || c.id).join("、") || "设备";
  setFeedback("已加入 " + names + "。可在列表中点「接入这些飞机」。请确认后再接入。", "ok");
}

function renderAircraftList() {
  const root = document.getElementById("aircraft-list");
  if (!root) return;
  const reals = realDronesFromForm();
  const statusById = {};
  for (const ch of (lastIngestSnap?.channels || [])) statusById[ch.id] = ch;
  root.innerHTML = "";
  for (const ch of reals) {
    const st = statusById[ch.id] || {};
    const card = document.createElement("article");
    card.className = "aircraft-card";
    const ready = Boolean(st.videoReady);
    let state = "尚未接入";
    if (ready) state = "已收到画面";
    else if (st.status === "waiting-for-publisher") state = "正在等待推流";
    else if (st.status && st.status !== "idle") state = "正在接入";
    const bits = [state];
    if ((ch.videoKind || "") === "rtmp-push") {
      const push = ch.rtmpPushUrl || st.rtmpPushUrl || (ch.rtmpPath ? rtmpUrlFromIngress(ch.rtmpPath, ingressInfo) : "");
      bits.push("RTMP 推流 " + (push || ("路径 " + (ch.rtmpPath || ""))));
    }
    else if (ch.rtspUrl) bits.push("RTSP " + ch.rtspUrl);
    else bits.push("未接视频");
    if (hasTelemetrySource(ch)) bits.push("位置 " + (ch.telemetryKind || "") + (ch.telemetryKind === "http-json" ? " " + (ch.telemetryUrl || "") : " " + (ch.telemetryHost || "") + ":" + (ch.telemetryPort || "")));
    else bits.push("未接位置信息");
    card.innerHTML =
      "<h3>" + escapeAttr(ch.name || ch.id) + "</h3>" +
      '<p class="help">' + escapeAttr(bits.join(" · ")) + "</p>" +
      (ready && st.fmp4Url ? '<video class="live-preview" id="list-preview-' + escapeAttr(ch.id) + '" muted playsinline></video>' : "") +
      '<div class="hero-actions"><button type="button" class="btn-danger" data-remove-real="' + escapeAttr(ch.id) + '">从列表删除</button></div>';
    root.append(card);
    if (ready && st.fmp4Url) {
      const video = document.getElementById("list-preview-" + ch.id);
      if (video && !mse["list-" + ch.id] && st.fmp4Url) {
        /* list preview would duplicate MSE; skip if status page already plays */
      }
    }
  }
}

function videoKindLabel(kind) {
  if (kind === "rtmp-push") return "RTMP 推流";
  if (kind === "none") return "不接视频";
  return "RTSP 拉流";
}

function telemetryKindLabel(kind) {
  const found = KIND_OPTIONS.find(([v]) => v === kind);
  if (kind === "none" || !kind) return "不接位置信息";
  return found ? found[1] : kind;
}

function rtmpUrlFromIngress(path, ingress) {
  const info = ingress || ingressInfo || {};
  const ip = info.preferredLanIp || (info.lanIps && info.lanIps[0]) || "";
  const port = info.rtmpPort || 1935;
  const host = ip || "127.0.0.1";
  return "rtmp://" + host + ":" + port + "/" + path;
}

async function refreshIngress(force) {
  if (ingressInfo && !force) return ingressInfo;
  try {
    const data = await ingestJson("/api/ingest/ingress");
    ingressInfo = data.ingress || data;
  } catch (err) {
    ingressInfo = { detail: err.message, lanIps: [], rtmpPort: 1935, rtspPort: 8554 };
  }
  return ingressInfo;
}

function nextRtmpPath() {
  const existing = readChannelsFromForm();
  const used = new Set(existing.map((c) => String(c.rtmpPath || "").trim()).filter(Boolean));
  const n = nextChannelId(existing);
  let i = n;
  while (used.has("drone" + i)) i += 1;
  return "drone" + i;
}

function syncWizardVideoFields() {
  const skip = document.getElementById("wiz-skip-video")?.checked;
  wizardSkipVideo = Boolean(skip);
  const rtspBox = document.getElementById("wiz-rtsp-fields");
  const rtmpBox = document.getElementById("wiz-rtmp-fields");
  const rtspBtn = document.getElementById("wiz-video-rtsp");
  const rtmpBtn = document.getElementById("wiz-video-rtmp");
  if (rtspBtn) {
    rtspBtn.classList.toggle("is-selected", wizardVideoKind === "rtsp-pull" && !skip);
    rtspBtn.classList.toggle("is-disabled", Boolean(skip));
  }
  if (rtmpBtn) {
    rtmpBtn.classList.toggle("is-selected", wizardVideoKind === "rtmp-push" && !skip);
    rtmpBtn.classList.toggle("is-disabled", Boolean(skip));
  }
  if (rtspBox) rtspBox.hidden = skip || wizardVideoKind !== "rtsp-pull";
  if (rtmpBox) rtmpBox.hidden = skip || wizardVideoKind !== "rtmp-push";
}

function syncWizardTelemFields() {
  const kind = document.getElementById("wiz-telem-kind")?.value || "none";
  const net = document.getElementById("wiz-telem-net");
  const urlWrap = document.getElementById("wiz-telem-url-wrap");
  const help = document.getElementById("wiz-telem-help");
  if (net) net.hidden = !(kind === "mavlink-udp" || kind === "mavlink-tcp" || kind === "json-lines");
  if (urlWrap) urlWrap.hidden = kind !== "http-json";
  if (help) {
    if (kind === "none") help.textContent = "若暂时不接位置信息，可保持这一项。需要接入时再选一种方式。视频和位置可以只接一路。";
    else if (kind === "http-json") help.textContent = "填写可定期读取的 JSON 网址，字段名与本程序使用的位置字段一致。";
    else if (kind === "json-lines") help.textContent = "本机将监听这一地址上的 JSON 行（每行一个 JSON）。请向现场或接口文档要实际主机和端口。";
    else help.textContent = "向地面站或飞控要实际地址。14550 只是常见示例端口，请以地面站或飞控的实际设置为准。";
  }
}

function fillRtmpFields() {
  const pathEl = document.getElementById("wiz-rtmp-path");
  const urlEl = document.getElementById("wiz-rtmp-url");
  const help = document.getElementById("wiz-rtmp-help");
  const path = (pathEl && pathEl.value) || nextRtmpPath();
  if (pathEl) pathEl.value = path;
  const url = rtmpUrlFromIngress(path, ingressInfo);
  if (urlEl) urlEl.value = url;
  if (help) {
    const info = ingressInfo || {};
    const alts = (info.lanIps || []).slice(1);
    let extra = "";
    if (!info.preferredLanIp && !(info.lanIps && info.lanIps[0])) {
      extra = " 没有发现可用的局域网 IPv4（已跳过 127.0.0.1、169.254、198.18 和 utun）。上面暂时用本机环回地址，仅适合在同一台电脑上试推流。";
    } else if (alts.length) {
      extra = " 同一台电脑的其它地址：" + alts.map((ip) => "rtmp://" + ip + ":" + (info.rtmpPort || 1935) + "/" + path).join("、") + "。";
    }
    if (info.rtmpListening === false) extra += " " + (info.detail || "本机推流接收尚未就绪。");
    help.textContent = "把地面站或转流软件的推流目标设成上面这一条。本机在 1935 端口接收后，会转成 RTSP 给接入程序拉取。如果还没有开始推流，接入时会显示「正在等待推流」，这不是服务器故障。" + extra;
  }
}

function startManualWizard(prefill) {
  aircraftView = "manual";
  manualStep = 0;
  wizardVideoKind = (prefill && prefill.videoKind) || "rtsp-pull";
  wizardSkipVideo = Boolean(prefill && prefill.skipVideo);
  showAircraftSub("manual");
  const n = nextChannelId(readChannelsFromForm());
  const nameEl = document.getElementById("wiz-name");
  const videoEl = document.getElementById("wiz-video");
  const hostEl = document.getElementById("wiz-telem-host");
  const portEl = document.getElementById("wiz-telem-port");
  const kindEl = document.getElementById("wiz-telem-kind");
  const urlEl = document.getElementById("wiz-telem-url");
  const skipEl = document.getElementById("wiz-skip-video");
  const pathEl = document.getElementById("wiz-rtmp-path");
  if (nameEl) nameEl.value = (prefill && prefill.name) || ("无人机 " + n);
  if (videoEl) videoEl.value = (prefill && prefill.rtspUrl) || "";
  if (hostEl) hostEl.value = (prefill && prefill.telemetryHost) || "127.0.0.1";
  if (portEl) portEl.value = String((prefill && prefill.telemetryPort) || 14550);
  if (kindEl) kindEl.value = (prefill && prefill.telemetryKind) || "none";
  if (urlEl) urlEl.value = (prefill && prefill.telemetryUrl) || "";
  if (skipEl) skipEl.checked = wizardSkipVideo;
  if (pathEl) pathEl.value = (prefill && prefill.rtmpPath) || nextRtmpPath();
  const fb = document.getElementById("wiz-manual-feedback");
  if (fb) { fb.hidden = true; fb.textContent = ""; }
  syncWizardVideoFields();
  syncWizardTelemFields();
  showManualStep();
  void refreshIngress(true).then(() => fillRtmpFields());
}

function showManualStep() {
  const steps = document.querySelectorAll("#wiz-manual .wiz-step");
  steps.forEach((el, i) => { el.hidden = i !== manualStep; });
  const label = document.getElementById("wiz-step-label");
  if (label) label.textContent = "第 " + (manualStep + 1) + " 步，共 " + MANUAL_STEPS.length + " 步";
  const back = document.getElementById("wiz-back");
  const next = document.getElementById("wiz-next");
  if (back) {
    back.hidden = false;
    back.textContent = manualStep === 0 ? "返回" : "上一步";
  }
  if (next) next.textContent = manualStep === MANUAL_STEPS.length - 1 ? "加入列表" : "下一步";
  if (MANUAL_STEPS[manualStep] === "video") {
    syncWizardVideoFields();
    fillRtmpFields();
  }
  if (MANUAL_STEPS[manualStep] === "telemetry") syncWizardTelemFields();
  if (MANUAL_STEPS[manualStep] === "confirm") {
    const sum = document.getElementById("wiz-summary");
    if (sum) {
      const skip = document.getElementById("wiz-skip-video")?.checked;
      const kind = document.getElementById("wiz-telem-kind")?.value || "none";
      const videoLine = skip
        ? "视频：不接视频，只接位置信息"
        : (wizardVideoKind === "rtmp-push"
          ? ("视频：RTMP 推流 " + (document.getElementById("wiz-rtmp-url")?.value || rtmpUrlFromIngress(document.getElementById("wiz-rtmp-path")?.value || "", ingressInfo)))
          : ("视频：RTSP 拉流 " + (document.getElementById("wiz-video")?.value.trim() || "（还没有填写）")));
      let telemLine = "位置信息：不接";
      if (kind === "http-json") telemLine = "位置信息：HTTP JSON " + (document.getElementById("wiz-telem-url")?.value || "（还没有填写网址）");
      else if (kind !== "none") telemLine = "位置信息：" + telemetryKindLabel(kind) + " " + (document.getElementById("wiz-telem-host")?.value || "") + ":" + (document.getElementById("wiz-telem-port")?.value || "");
      sum.textContent = [
        "名称：" + (document.getElementById("wiz-name")?.value || "无人机"),
        videoLine,
        telemLine,
      ].join("\n");
    }
  }
}

function setManualFeedback(text, kind) {
  const el = document.getElementById("wiz-manual-feedback");
  if (!el) return;
  el.hidden = false;
  el.textContent = text;
  el.className = "callout is-" + (kind || "error");
}

function wizardVideoChoice() {
  if (document.getElementById("wiz-skip-video")?.checked) return "none";
  return wizardVideoKind || "rtsp-pull";
}

async function submitManualWizard() {
  const name = (document.getElementById("wiz-name")?.value || "").trim() || "无人机";
  const videoKind = wizardVideoChoice();
  const rtspUrl = (document.getElementById("wiz-video")?.value || "").trim();
  const rtmpPath = (document.getElementById("wiz-rtmp-path")?.value || "").trim();
  const telemKind = document.getElementById("wiz-telem-kind")?.value || "none";
  const telemOn = telemKind !== "none";
  if (videoKind === "rtsp-pull" && !rtspUrl) {
    manualStep = MANUAL_STEPS.indexOf("video");
    showManualStep();
    setManualFeedback("还没有填写 RTSP 地址，不能加入。请填写现场给出的地址，或改用 RTMP 推流，或选择只接位置信息。", "error");
    return;
  }
  if (videoKind === "none" && !telemOn) {
    setManualFeedback("请至少接入视频或位置信息中的一路。", "error");
    return;
  }
  if (telemKind === "http-json" && !(document.getElementById("wiz-telem-url")?.value || "").trim()) {
    manualStep = MANUAL_STEPS.indexOf("telemetry");
    showManualStep();
    setManualFeedback("按网址读取 JSON 时，请填写遥测网址。", "error");
    return;
  }
  try {
    const snap = await ingestJson("/api/ingest/discover/add", {
      method: "POST",
      headers: authHeaders(true),
      body: JSON.stringify({
        name,
        videoKind,
        rtspUrl: videoKind === "rtsp-pull" ? rtspUrl : "",
        rtmpPath: videoKind === "rtmp-push" ? rtmpPath : "",
        telemetryHost: document.getElementById("wiz-telem-host")?.value || "127.0.0.1",
        telemetryPort: Number(document.getElementById("wiz-telem-port")?.value || 14550),
        telemetryKind: telemKind,
        telemetryEnabled: telemOn,
        telemetryUrl: document.getElementById("wiz-telem-url")?.value || "",
        save: true,
      }),
    });
    if (snap.error) throw new Error(String(snap.error));
    if (snap.config?.channels) renderChannels(snap.config.channels);
    aircraftView = "list";
    renderAircraftList();
    showAircraftSub("list");
    setFeedback("已把「" + name + "」加入列表。可点「接入这些飞机」。", "ok");
  } catch (err) {
    setManualFeedback("加入没有成功：" + err.message, "error");
  }
}

document.getElementById("wiz-result-list")?.addEventListener("click", (ev) => {
  const join = ev.target.closest("[data-join]");
  if (join?.dataset.join) {
    void joinDevices([join.dataset.join]).catch((err) => setFeedback("加入没有成功：" + err.message, "error"));
    return;
  }
  const manual = ev.target.closest("[data-manual-from]");
  if (manual) {
    startManualWizard({ telemetryHost: manual.dataset.manualFrom, name: "无人机" });
  }
});

document.getElementById("wiz-join-all")?.addEventListener("click", () => {
  const ids = Array.from(document.querySelectorAll("#wiz-result-list [data-join]")).map((b) => b.dataset.join).filter(Boolean);
  void joinDevices(ids).catch((err) => setFeedback("加入没有成功：" + err.message, "error"));
});

function bindRescan(...ids) {
  for (const id of ids) {
    document.getElementById(id)?.addEventListener("click", () => {
      aircraftView = "scan";
      startDiscover();
    });
  }
}
bindRescan("wiz-rescan", "wiz-rescan-empty");

function leaveScanToStart() {
  if (scanTimer) {
    window.clearInterval(scanTimer);
    scanTimer = null;
  }
  void ingestJson("/api/ingest/discover/stop", { method: "POST", headers: authHeaders(true), body: "{}" }).catch(() => {});
  if (realDronesFromForm().length) {
    aircraftView = "list";
    renderAircraftList();
    showAircraftSub("list");
  } else {
    showChooser();
  }
}

document.getElementById("wiz-cancel-scan")?.addEventListener("click", () => leaveScanToStart());
document.getElementById("choose-auto")?.addEventListener("click", () => startDiscover());
document.getElementById("choose-manual")?.addEventListener("click", () => startManualWizard());
document.getElementById("choose-back-list")?.addEventListener("click", () => {
  aircraftView = "list";
  renderAircraftList();
  showAircraftSub("list");
});
document.getElementById("add-another-drone")?.addEventListener("click", () => showChooser());
document.getElementById("wiz-start-manual")?.addEventListener("click", () => startManualWizard());
document.getElementById("wiz-manual-from-results")?.addEventListener("click", () => startManualWizard());
document.getElementById("wiz-back-from-results")?.addEventListener("click", () => showChooser());
document.getElementById("wiz-back-from-empty")?.addEventListener("click", () => showChooser());

document.getElementById("wiz-back")?.addEventListener("click", () => {
  const fb = document.getElementById("wiz-manual-feedback");
  if (fb) fb.hidden = true;
  if (manualStep > 0) {
    manualStep -= 1;
    showManualStep();
    return;
  }
  showChooser();
});

document.getElementById("wiz-next")?.addEventListener("click", () => {
  if (MANUAL_STEPS[manualStep] === "video") {
    const skip = document.getElementById("wiz-skip-video")?.checked;
    if (!skip && wizardVideoKind === "rtsp-pull") {
      const url = (document.getElementById("wiz-video")?.value || "").trim();
      if (!url) {
        setManualFeedback("请先填写 RTSP 地址，或改选 RTMP 推流，或勾选只接位置信息。不要填写猜测的云端播放地址。", "error");
        return;
      }
    }
    if (!skip && wizardVideoKind === "rtmp-push") {
      fillRtmpFields();
      if (!(document.getElementById("wiz-rtmp-path")?.value || "").trim()) {
        setManualFeedback("还没有生成推流路径，请稍后再试或刷新页面。", "error");
        return;
      }
    }
  }
  if (MANUAL_STEPS[manualStep] === "telemetry") {
    const kind = document.getElementById("wiz-telem-kind")?.value || "none";
    const skip = document.getElementById("wiz-skip-video")?.checked;
    if (skip && kind === "none") {
      setManualFeedback("请至少接入视频或位置信息中的一路。", "error");
      return;
    }
    if (kind === "http-json" && !(document.getElementById("wiz-telem-url")?.value || "").trim()) {
      setManualFeedback("按网址读取 JSON 时，请填写遥测网址。", "error");
      return;
    }
  }
  if (manualStep >= MANUAL_STEPS.length - 1) {
    void submitManualWizard();
    return;
  }
  const fb = document.getElementById("wiz-manual-feedback");
  if (fb) fb.hidden = true;
  manualStep += 1;
  showManualStep();
});

document.getElementById("aircraft-list")?.addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-remove-real]");
  if (!btn?.dataset.removeReal) return;
  const list = readChannelsFromForm().filter((c) => c.id !== btn.dataset.removeReal);
  renderChannels(list);
  if (realDronesFromForm().length) {
    renderAircraftList();
    setFeedback("已从列表删除一架飞机。", "info");
  } else {
    aircraftView = "idle";
    onAircraftPaneShown();
  }
});

document.getElementById("wiz-video-rtsp")?.addEventListener("click", () => {
  wizardVideoKind = "rtsp-pull";
  const skip = document.getElementById("wiz-skip-video");
  if (skip) skip.checked = false;
  syncWizardVideoFields();
});
document.getElementById("wiz-video-rtmp")?.addEventListener("click", () => {
  wizardVideoKind = "rtmp-push";
  const skip = document.getElementById("wiz-skip-video");
  if (skip) skip.checked = false;
  syncWizardVideoFields();
  void refreshIngress(true).then(() => fillRtmpFields());
});
document.getElementById("wiz-skip-video")?.addEventListener("change", () => {
  syncWizardVideoFields();
});
document.getElementById("wiz-telem-kind")?.addEventListener("change", () => {
  syncWizardTelemFields();
});
document.getElementById("wiz-copy-rtmp")?.addEventListener("click", async () => {
  fillRtmpFields();
  const url = document.getElementById("wiz-rtmp-url")?.value || "";
  if (!url) {
    setManualFeedback("还没有推流地址可复制。", "error");
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    const btn = document.getElementById("wiz-copy-rtmp");
    if (btn) {
      const old = btn.textContent;
      btn.textContent = "已复制";
      setTimeout(() => { btn.textContent = old; }, 1600);
    }
  } catch {
    setManualFeedback("无法自动复制，请手动选中上面的推流地址。", "info");
  }
});

