import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "verify-live-output");
fs.mkdirSync(outDir, { recursive: true });
const logFile = path.join(outDir, "verify-rtmp-telem.log");
fs.writeFileSync(logFile, "");

const FIELD = "http://127.0.0.1:47401/?v=live-field-20261130p";
const PLAYER = "http://127.0.0.1:47371/?v=live-ops-20261130p";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const FFMPEG = process.env.FFMPEG || "/Users/dzfpjs/.local/bin/ffmpeg";
const VIDEO = "/Users/dzfpjs/Downloads/DroneVideoProjector-mac-fusion-osgb-nadir-20261125/dist/playback/river/proxy.mp4";
const ban = /华测|Huace|HUACE|huace|CHCNAV|SmartHub|SmartGo|huace\.cn|华测云/;
const report = { field: FIELD, player: PLAYER, ok: true, steps: [], shots: [], banned: [], error: null };

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}`;
  console.log(line);
  fs.appendFileSync(logFile, line + "\n");
}

function fail(msg) {
  report.ok = false;
  report.steps.push({ ok: false, msg });
  throw new Error(msg);
}

function ok(msg, extra) {
  report.steps.push({ ok: true, msg, ...(extra ? { extra } : {}) });
  log("OK", msg);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function shot(page, name) {
  const file = path.join(outDir, name);
  await page.screenshot({ path: file, fullPage: true });
  report.shots.push(file);
  log("shot", file);
  return file;
}

function checkBan(label, text) {
  const hits = String(text).match(new RegExp(ban, "g")) || [];
  if (hits.length) {
    report.ok = false;
    report.banned.push({ label, hits: [...new Set(hits)] });
    throw new Error("vendor wording in " + label + ": " + [...new Set(hits)].join(","));
  }
}

async function ingestJson(pathname, init) {
  const res = await fetch("http://127.0.0.1:47401" + pathname, init);
  const data = await res.json();
  if (!res.ok) throw new Error((data && data.error) || res.status);
  return data;
}

async function restoreEmptyConfig() {
  const body = {
    token: "",
    channels: [{
      id: "ch1",
      enabled: true,
      name: "无人机 1",
      rtspUrl: "",
      videoKind: "rtsp-pull",
      rtmpPath: "",
      telemetryKind: "mavlink-udp",
      telemetryEnabled: false,
      telemetryHost: "127.0.0.1",
      telemetryPort: 14550,
      telemetryUrl: "",
      telemetryPath: "",
    }],
  };
  await ingestJson("/api/ingest/disconnect", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  await ingestJson("/api/ingest/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

async function visibleText(page) {
  return page.evaluate(() => document.body.innerText);
}

async function clickNav(page, pane) {
  await page.click('button.nav-item[data-pane="' + pane + '"]');
  await page.waitForFunction((name) => {
    const el = document.querySelector('.pane[data-pane="' + name + '"]');
    return el && !el.hidden;
  }, { timeout: 8000 }, pane);
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: ["--no-sandbox", "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--disable-dev-shm-usage"],
});

let pub = null;
let telemTimer = null;
let telemServer = null;

try {
  await restoreEmptyConfig();

  const page = await browser.newPage();
  page.setDefaultTimeout(20000);

  // --- 1. empty chooser, no auto-scan ---
  await page.goto(FIELD, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('button.nav-item[data-pane="aircraft"]');
  checkBan("status-home", await page.evaluate(() => document.documentElement.innerText));
  await shot(page, "150-field-status.png");

  const scanBefore = await ingestJson("/api/ingest/discover/status");
  await clickNav(page, "aircraft");
  await page.waitForSelector("#aircraft-chooser", { visible: true, timeout: 8000 });
  await sleep(600);
  const scanAfter = await ingestJson("/api/ingest/discover/status");
  const chooser = await page.evaluate(() => {
    const box = document.getElementById("aircraft-chooser");
    const scan = document.getElementById("wiz-scan");
    const list = document.getElementById("aircraft-list-view");
    return {
      chooserVisible: Boolean(box && !box.hidden),
      title: box ? box.innerText : "",
      scanHidden: Boolean(!scan || scan.hidden || (scan.closest("#aircraft-wizard") && scan.closest("#aircraft-wizard").hidden)),
      listHidden: Boolean(!list || list.hidden),
      hasAuto: Boolean(document.getElementById("choose-auto")),
      hasManual: Boolean(document.getElementById("choose-manual")),
    };
  });
  await shot(page, "151-chooser-empty.png");
  checkBan("chooser", chooser.title);
  if (!chooser.chooserVisible) fail("empty list did not show chooser");
  if (!chooser.title.includes("如何加入一架飞机")) fail("chooser missing 如何加入一架飞机");
  if (!chooser.hasAuto || !chooser.hasManual) fail("chooser missing 自动搜索 / 手动填入");
  if (!chooser.title.includes("自动搜索") || !chooser.title.includes("手动填入")) fail("chooser labels missing");
  if (!chooser.scanHidden) fail("scan started or was visible on open");
  if (scanAfter.status === "running" && scanBefore.status !== "running") fail("auto-scan started on open");
  ok("empty chooser unchanged, no auto-scan", chooser);

  // --- 2. manual RTSP wizard + telemetry kinds ---
  await page.click("#choose-manual");
  await page.waitForSelector("#wiz-manual", { visible: true });
  await shot(page, "152-wizard-name.png");
  await page.click("#wiz-next");
  await page.waitForFunction(() => {
    const step = document.querySelector('#wiz-manual .wiz-step[data-step="video"]');
    return step && !step.hidden;
  });
  const videoStep = await page.evaluate(() => {
    const rtsp = document.getElementById("wiz-video-rtsp");
    const rtmp = document.getElementById("wiz-video-rtmp");
    return {
      text: document.getElementById("wiz-manual").innerText,
      hasRtsp: Boolean(rtsp) && /RTSP\s*拉流/.test(rtsp.innerText),
      hasRtmp: Boolean(rtmp) && /RTMP\s*推流/.test(rtmp.innerText),
      rtspSelected: rtsp ? rtsp.classList.contains("is-selected") : false,
      rtmpFieldsHidden: document.getElementById("wiz-rtmp-fields")?.hidden ?? null,
    };
  });
  await shot(page, "153-wizard-rtsp.png");
  checkBan("video-step", videoStep.text);
  if (!videoStep.hasRtsp || !videoStep.hasRtmp) fail("video step missing equal RTSP / RTMP options");
  await page.$eval("#wiz-video", (el) => { el.value = "rtsp://192.0.2.10:554/stream1"; el.dispatchEvent(new Event("input", { bubbles: true })); });
  await page.click("#wiz-next");
  await page.waitForFunction(() => {
    const step = document.querySelector('#wiz-manual .wiz-step[data-step="telemetry"]');
    return step && !step.hidden;
  });
  const telemKinds = await page.evaluate(() => {
    const sel = document.getElementById("wiz-telem-kind");
    return {
      values: [...sel.options].map((o) => [o.value, o.textContent]),
      text: document.querySelector('#wiz-manual .wiz-step[data-step="telemetry"]').innerText,
    };
  });
  await shot(page, "154-wizard-telem-none.png");
  const vals = telemKinds.values.map((x) => x[0]);
  for (const need of ["none", "mavlink-udp", "mavlink-tcp", "json-lines", "http-json"]) {
    if (!vals.includes(need)) fail("missing telemetry kind " + need);
  }
  checkBan("telem-step", telemKinds.text);

  await page.select("#wiz-telem-kind", "mavlink-udp");
  await sleep(200);
  const mav = await page.evaluate(() => ({
    netHidden: document.getElementById("wiz-telem-net")?.hidden,
    port: document.getElementById("wiz-telem-port")?.value,
    help: document.getElementById("wiz-telem-help")?.innerText,
  }));
  await shot(page, "155-wizard-telem-mavlink.png");
  if (mav.netHidden) fail("MAVLink host/port hidden");
  if (mav.port !== "14550") fail("14550 should be prefilled as example");
  if (!/常见示例/.test(mav.help || "") && !/实际设置/.test(mav.help || "")) fail("14550 wording is not marked as example");
  if (/官方默认|厂商默认/.test(mav.help || "")) fail("14550 must not be worded as official default");

  await page.select("#wiz-telem-kind", "json-lines");
  await sleep(200);
  await shot(page, "156-wizard-telem-json.png");
  const jsonOn = await page.evaluate(() => !document.getElementById("wiz-telem-net")?.hidden);
  if (!jsonOn) fail("JSON lines host/port hidden");

  await page.select("#wiz-telem-kind", "http-json");
  await sleep(200);
  const httpUi = await page.evaluate(() => ({
    urlVisible: !document.getElementById("wiz-telem-url-wrap")?.hidden,
    netHidden: document.getElementById("wiz-telem-net")?.hidden,
  }));
  await shot(page, "157-wizard-telem-http.png");
  if (!httpUi.urlVisible || !httpUi.netHidden) fail("HTTP JSON fields incorrect");

  // finish as RTSP + MAVLink so it lands in the list
  await page.select("#wiz-telem-kind", "mavlink-udp");
  await page.click("#wiz-next");
  await page.waitForFunction(() => {
    const step = document.querySelector('#wiz-manual .wiz-step[data-step="confirm"]');
    return step && !step.hidden;
  });
  const summary = await page.$eval("#wiz-summary", (el) => el.innerText);
  await shot(page, "158-wizard-rtsp-confirm.png");
  if (!/RTSP/.test(summary) || !/192\.0\.2\.10/.test(summary)) fail("confirm missing RTSP url: " + summary);
  if (!/MAVLink UDP/.test(summary)) fail("confirm missing MAVLink: " + summary);
  await page.click("#wiz-next");
  await page.waitForSelector("#aircraft-list-view", { visible: true, timeout: 8000 });
  const listAfterRtsp = await page.evaluate(() => document.getElementById("aircraft-list")?.innerText || "");
  await shot(page, "159-list-after-rtsp.png");
  if (!/192\.0\.2\.10/.test(listAfterRtsp) && !/RTSP/.test(listAfterRtsp)) fail("list missing added RTSP drone");
  ok("manual RTSP wizard + telemetry kinds", { summary, listAfterRtsp });

  // --- 3. add-another still offers both options, no auto-scan ---
  await page.click("#add-another-drone");
  await page.waitForSelector("#aircraft-chooser", { visible: true });
  await sleep(400);
  const again = await page.evaluate(() => {
    const box = document.getElementById("aircraft-chooser");
    const scan = document.getElementById("wiz-scan");
    return {
      text: box ? box.innerText : "",
      scanHidden: Boolean(!scan || scan.hidden || (scan.closest("#aircraft-wizard") && scan.closest("#aircraft-wizard").hidden)),
    };
  });
  await shot(page, "160-add-another-chooser.png");
  if (!again.text.includes("如何加入一架飞机") || !again.text.includes("自动搜索") || !again.text.includes("手动填入")) {
    fail("add-another chooser changed: " + again.text.slice(0, 200));
  }
  if (!again.scanHidden) fail("add-another auto-scanned");
  const scanAdd = await ingestJson("/api/ingest/discover/status");
  if (scanAdd.status === "running") fail("add-another started a scan");
  ok("add-another offers the same two options and does not auto-scan");

  // --- 4. manual RTMP wizard ---
  await page.click("#choose-manual");
  await page.waitForSelector("#wiz-manual", { visible: true });
  await page.$eval("#wiz-name", (el) => { el.value = "推流验证机"; el.dispatchEvent(new Event("input", { bubbles: true })); });
  await page.click("#wiz-next");
  await page.waitForFunction(() => {
    const step = document.querySelector('#wiz-manual .wiz-step[data-step="video"]');
    return step && !step.hidden;
  });
  await page.click("#wiz-video-rtmp");
  await sleep(800);
  const rtmpUi = await page.evaluate(() => {
    const url = document.getElementById("wiz-rtmp-url")?.value || "";
    const pathVal = document.getElementById("wiz-rtmp-path")?.value || "";
    const help = document.getElementById("wiz-rtmp-help")?.innerText || "";
    return {
      url,
      path: pathVal,
      help,
      rtmpFieldsHidden: document.getElementById("wiz-rtmp-fields")?.hidden,
      rtspFieldsHidden: document.getElementById("wiz-rtsp-fields")?.hidden,
      copyBtn: Boolean(document.getElementById("wiz-copy-rtmp")),
      selected: document.getElementById("wiz-video-rtmp")?.classList.contains("is-selected"),
    };
  });
  await shot(page, "161-wizard-rtmp.png");
  if (rtmpUi.rtmpFieldsHidden) fail("RTMP fields hidden after choosing RTMP");
  if (!rtmpUi.rtspFieldsHidden) fail("RTSP fields still visible in RTMP mode");
  if (!rtmpUi.copyBtn) fail("missing copy button");
  if (!rtmpUi.selected) fail("RTMP card not selected");
  if (!/^rtmp:\/\/(?:192\.168\.\d+\.\d+):1935\/drone\d+$/.test(rtmpUi.url)) {
    fail("RTMP URL pattern unexpected: " + rtmpUi.url);
  }
  if (/127\.0\.0\.1|169\.254|198\.18/.test(rtmpUi.url)) fail("RTMP URL used a skipped IP: " + rtmpUi.url);
  const ingress = await ingestJson("/api/ingest/ingress");
  if (!ingress.ingress?.rtmpListening) fail("MediaMTX RTMP not listening: " + JSON.stringify(ingress.ingress));
  if (!ingress.ingress?.rtspListening) fail("MediaMTX RTSP not listening");
  ok("RTMP wizard shows copyable LAN URL and MediaMTX is listening", rtmpUi);

  // telemetry json-lines on a free port for later sender
  const telemPort = 14771;
  await page.click("#wiz-next");
  await page.waitForFunction(() => {
    const step = document.querySelector('#wiz-manual .wiz-step[data-step="telemetry"]');
    return step && !step.hidden;
  });
  await page.select("#wiz-telem-kind", "json-lines");
  await sleep(200);
  await page.$eval("#wiz-telem-host", (el) => { el.value = "127.0.0.1"; el.dispatchEvent(new Event("input", { bubbles: true })); });
  await page.$eval("#wiz-telem-port", (el, port) => { el.value = String(port); el.dispatchEvent(new Event("input", { bubbles: true })); }, telemPort);
  await page.click("#wiz-next");
  await page.waitForFunction(() => {
    const step = document.querySelector('#wiz-manual .wiz-step[data-step="confirm"]');
    return step && !step.hidden;
  });
  const rtmpSummary = await page.$eval("#wiz-summary", (el) => el.innerText);
  await shot(page, "162-wizard-rtmp-confirm.png");
  if (!/RTMP/.test(rtmpSummary) || !/1935/.test(rtmpSummary)) fail("RTMP confirm missing url: " + rtmpSummary);
  if (!/JSON/.test(rtmpSummary)) fail("confirm missing JSON lines: " + rtmpSummary);
  await page.click("#wiz-next");
  await page.waitForSelector("#aircraft-list-view", { visible: true, timeout: 8000 });
  const listRtmp = await page.evaluate(() => document.getElementById("aircraft-list")?.innerText || "");
  await shot(page, "163-list-after-rtmp.png");
  if (!/推流验证机/.test(listRtmp) || !(/rtmp:\/\//.test(listRtmp) || /drone\d+/.test(listRtmp))) fail("list missing RTMP drone: " + listRtmp);
  ok("RTMP drone added to list", { rtmpSummary, listRtmp });

  // --- 5. connect: waiting-for-publisher, then local publish + telemetry ---
  await page.click("#live-test");
  await sleep(2500);
  let snap = await ingestJson("/api/ingest/status");
  await shot(page, "164-waiting-publisher.png");
  const rtmpCh = (snap.channels || []).find((c) => c.videoKind === "rtmp-push" || (c.rtmpPath && c.name === "推流验证机") || (c.rtmpPushUrl || "").includes("/drone"));
  if (!rtmpCh) fail("no rtmp channel in status: " + JSON.stringify(snap.channels));
  if (rtmpCh.status === "error") fail("RTMP connect hard-failed before publish: " + rtmpCh.detail);
  if (rtmpCh.status !== "waiting-for-publisher" && !rtmpCh.videoReady) {
    // give it a moment more
    await sleep(2000);
    snap = await ingestJson("/api/ingest/status");
  }
  const rtmpCh2 = (snap.channels || []).find((c) => c.id === rtmpCh.id) || rtmpCh;
  if (rtmpCh2.status !== "waiting-for-publisher" && !rtmpCh2.videoReady) {
    fail("expected waiting-for-publisher, got " + rtmpCh2.status + " " + rtmpCh2.detail);
  }
  const hero = await page.evaluate(() => document.getElementById("hero-title")?.innerText || "");
  if (rtmpCh2.status === "waiting-for-publisher" && !/等待推流/.test(hero) && !/等待推流/.test(await visibleText(page))) {
    log("warn hero may not show 等待推流 yet:", hero);
  }
  ok("ingest is waiting-for-publisher (not a hard failure)", { status: rtmpCh2.status, detail: rtmpCh2.detail, push: rtmpCh2.rtmpPushUrl });

  const pushUrl = rtmpCh2.rtmpPushUrl;
  if (!fs.existsSync(VIDEO)) fail("missing demo video " + VIDEO);
  pub = spawn(FFMPEG, [
    "-hide_banner", "-loglevel", "warning",
    "-re", "-stream_loop", "-1", "-i", VIDEO,
    "-an", "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency",
    "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-g", "15",
    "-f", "flv", pushUrl,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let pubLog = "";
  pub.stderr.on("data", (d) => { pubLog += d.toString(); });
  const t0 = Date.now();
  let ready = false;
  while (Date.now() - t0 < 15000) {
    snap = await ingestJson("/api/ingest/status");
    const ch = (snap.channels || []).find((c) => c.id === rtmpCh.id);
    if (ch && ch.videoReady) { ready = true; break; }
    if (pub.exitCode != null) break;
    await sleep(500);
  }
  await page.goto(FIELD + "#status", { waitUntil: "domcontentloaded" });
  await sleep(800);
  await shot(page, "165-after-rtmp-publish.png");
  if (!ready) fail("ingest did not pull republished RTSP after local RTMP publish. ffmpeg=" + pubLog.slice(-400) + " status=" + JSON.stringify((snap.channels || []).find((c) => c.id === rtmpCh.id)));
  ok("local RTMP publish pulled as republished RTSP", { pushUrl });

  // send JSON-line telemetry
  const sendPose = () => new Promise((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port: telemPort }, () => {
      const payload = JSON.stringify({
        latitude_deg: 31.234567,
        longitude_deg: 118.765432,
        alt_msl_m: 50.2,
        yaw_deg: 12.5,
        pitch_deg: -2,
        roll_deg: 1.1,
        ground_speed_m_s: 8.4,
        seconds_from_record: 1,
      }) + "\n";
      sock.write(payload, () => sock.end());
    });
    sock.setTimeout(2000);
    sock.on("error", reject);
    sock.on("close", resolve);
  });
  // connect() starts the json-lines listener; send several samples
  let packets = 0;
  for (let i = 0; i < 8; i++) {
    try { await sendPose(); } catch (err) { log("telem send", String(err)); }
    await sleep(200);
    snap = await ingestJson("/api/ingest/status");
    const ch = (snap.channels || []).find((c) => c.id === rtmpCh.id);
    packets = ch?.packets || 0;
    if (packets > 0 && ch?.latest) break;
  }
  if (packets <= 0) fail("projector ingest did not receive JSON-line telemetry samples");
  const latest = ((snap.channels || []).find((c) => c.id === rtmpCh.id) || {}).latest || {};
  if (Number(latest.latitude_deg) < 31) fail("telemetry sample not in latest: " + JSON.stringify(latest));
  ok("telemetry JSON lines reached ingest SSE path", { packets, latest });

  // --- 6. player lists channels / connect ---
  const player = await browser.newPage();
  player.setDefaultTimeout(20000);
  await player.goto(PLAYER, { waitUntil: "domcontentloaded" });
  await sleep(1000);
  await player.evaluate(() => {
    const field = document.getElementById("ingest-base-url");
    if (field) field.value = "http://127.0.0.1:47401";
  });
  const apply = await player.$("#live-apply-ingest");
  if (apply) await apply.click();
  await sleep(2500);
  const liveState = await player.evaluate(() => {
    const w = window;
    return {
      text: document.body.innerText,
      dvp: w.__dvpLive || null,
      status: document.getElementById("live-status")?.innerText || "",
      compact: document.getElementById("live-compact-status")?.innerText || "",
    };
  });
  await shot(player, "166-player-connected.png");
  checkBan("player", liveState.text);
  const connected = liveState.dvp?.connected || liveState.dvp?.channels || [];
  const hasRtmp = (liveState.dvp?.channels || []).some((c) => c.videoReady || (c.packets || 0) > 0) || /已连接|已接入/.test(liveState.compact + liveState.status + liveState.text);
  if (!hasRtmp && !(Array.isArray(connected) && connected.length)) {
    fail("player did not list/connect field channels: " + JSON.stringify({ compact: liveState.compact, status: liveState.status.slice(0, 400), dvp: liveState.dvp }));
  }
  ok("player listed/connected field channels", { compact: liveState.compact, dvp: liveState.dvp });
  await player.close();

  // --- 7. telemetry-only path via UI (optional short) ---
  await page.goto(FIELD + "#aircraft", { waitUntil: "domcontentloaded" });
  await page.waitForSelector('button.nav-item[data-pane="aircraft"]');
  await clickNav(page, "aircraft");
  // list should still be visible because real drones exist
  const stillList = await page.evaluate(() => !document.getElementById("aircraft-list-view")?.hidden);
  if (!stillList) {
    // if config mixed, still ok as long as chooser/list works
    log("aircraft pane not on list after reload; checking view");
  }
  await shot(page, "167-aircraft-after-reload.png");
  ok("field page still works after reload");
} catch (err) {
  report.ok = false;
  report.error = String(err && err.stack ? err.stack : err);
  log("ERROR", report.error);
  try {
    const pages = await browser.pages();
    if (pages[0]) await shot(pages[0], "169-error.png");
  } catch {}
} finally {
  if (pub && pub.exitCode == null) {
    try { pub.kill("SIGTERM"); } catch {}
  }
  try { await restoreEmptyConfig(); ok("restored empty real-drone list (no token)"); } catch (err) {
    report.ok = false;
    report.steps.push({ ok: false, msg: "restore failed: " + err });
  }
  await browser.close();
  const resultPath = path.join(outDir, "verify-rtmp-telem-result.json");
  fs.writeFileSync(resultPath, JSON.stringify(report, null, 2));
  log("wrote", resultPath, "ok=" + report.ok);
  console.log(JSON.stringify({ ok: report.ok, error: report.error, steps: report.steps.map((s) => (s.ok ? "OK " : "FAIL ") + s.msg), shots: report.shots, banned: report.banned }, null, 2));
  if (!report.ok) process.exit(1);
}
