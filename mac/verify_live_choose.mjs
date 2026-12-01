import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "verify-live-output");
fs.mkdirSync(outDir, { recursive: true });
const logPath = path.join(outDir, "verify-choose.log");
fs.writeFileSync(logPath, "");

const INGEST = "http://127.0.0.1:47401";
const PLAYER = "http://127.0.0.1:47371/?v=live-ops-20261130";
const FIELD = INGEST + "/?v=live-choose-20261130";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const STUB_HOST = "192.168.0.101";
const STUB_PORT = 15554;
const PY = "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}`;
  console.log(line);
  fs.appendFileSync(logPath, line + "\n");
}
async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn();
      last = v;
      if (v) return v;
    } catch (err) {
      last = String(err?.message || err);
    }
    await sleep(250);
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms; last=${JSON.stringify(last)}`);
}
async function shot(page, name) {
  const dest = path.join(outDir, name);
  await page.screenshot({ path: dest, fullPage: false });
  return dest;
}
async function ingest(pathname, opts = {}) {
  const res = await fetch(INGEST + pathname, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* raw */ }
  return { status: res.status, json, text };
}
function discoverRunning(st) {
  return st && st.status === "running";
}
function startStub() {
  const child = spawn(PY, [path.join(__dirname, "lan_rtsp_stub.py"), STUB_HOST, String(STUB_PORT)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (b) => log("stub", String(b).trim()));
  child.stderr.on("data", (b) => log("stub-err", String(b).trim()));
  return child;
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: [
    "--no-sandbox", "--disable-dev-shm-usage", "--autoplay-policy=no-user-gesture-required",
    "--use-angle=metal", "--enable-webgl", "--ignore-gpu-blocklist", "--mute-audio",
    "--user-data-dir=/tmp/dvp-verify-chrome-t62u",
  ],
});

const result = {
  ok: false,
  checklist: {},
  screenshots: {},
  scan: {},
  note: "本地验证。查找是本机局域网探测，不是华测官方云查询，也没有真实华测遥控器。",
};
let stub = null;

try {
  const field = await browser.newPage();
  await field.setCacheEnabled(false);
  field.setDefaultTimeout(60000);
  field.on("pageerror", (err) => log("field pageerror", err.message));
  await field.goto(FIELD, { waitUntil: "domcontentloaded", timeout: 30000 });
  await field.waitForSelector(".side-nav");
  await sleep(500);

  const first = await field.evaluate(() => ({
    nav: Array.from(document.querySelectorAll(".side-nav .nav-item")).map((b) => ({
      pane: b.dataset.pane,
      text: (b.textContent || "").trim(),
      active: b.classList.contains("is-active"),
    })),
    statusVisible: !document.getElementById("pane-status")?.hidden,
    asset: document.querySelector('script[src*="live-ingest.js"]')?.src || "",
  }));
  if (!first.nav.some((n) => n.text === "无人机列表")) throw new Error("nav missing 无人机列表: " + JSON.stringify(first.nav));
  if (/live-list-20261130/.test(first.asset) && !/live-choose-20261130/.test(first.asset)) {
    throw new Error("old cache-bust still loaded: " + first.asset);
  }

  // Checklist 5 early if demo already running on 当前状态
  const demoAlready = await field.evaluate(() => {
    const vids = Array.from(document.querySelectorAll("#preview-grid video"));
    const ready = vids.filter((v) => v.videoWidth > 0 && v.readyState >= 2);
    return ready.length ? { ready: ready.length, sizes: ready.map((v) => v.videoWidth + "x" + v.videoHeight) } : null;
  });
  if (demoAlready && demoAlready.ready >= 3) {
    result.screenshots["133"] = await shot(field, "133-status-demo.png");
    result.checklist[5] = { demo: demoAlready, early: true };
    log("demo already ready", JSON.stringify(demoAlready));
  }

  await field.click('.side-nav .nav-item[data-pane="aircraft"]');
  const chooser = await waitFor(async () => field.evaluate(() => {
    const box = document.getElementById("aircraft-chooser");
    const auto = document.getElementById("choose-auto");
    const manual = document.getElementById("choose-manual");
    const scan = document.getElementById("wiz-scan");
    const list = document.getElementById("aircraft-list-view");
    const progress = document.getElementById("wiz-progress-wrap");
    const ok = box && !box.hidden && auto && manual &&
      /自动搜索/.test(auto.innerText) && /手动填入/.test(manual.innerText) &&
      (!scan || scan.hidden || document.getElementById("aircraft-wizard")?.hidden) &&
      (!list || list.hidden);
    return ok ? {
      title: box.querySelector(".wiz-title")?.textContent || "",
      auto: auto.innerText,
      manual: manual.innerText,
      scanVisible: Boolean(scan && !scan.hidden && !document.getElementById("aircraft-wizard")?.hidden),
      progressVisible: Boolean(progress && progress.offsetParent && !document.getElementById("aircraft-wizard")?.hidden),
    } : null;
  }), 4000, "chooser on open");
  await sleep(1200);
  const apiAfterOpen = await ingest("/api/ingest/discover");
  const runningAfterOpen = discoverRunning(apiAfterOpen.json);
  result.screenshots["120"] = await shot(field, "120-chooser.png");
  result.checklist[1] = { chooser, discoverStatus: apiAfterOpen.json?.status, running: runningAfterOpen, asset: first.asset };
  if (runningAfterOpen) throw new Error("discover API was running after opening 无人机列表 without clicking 自动搜索");
  if (chooser.scanVisible || chooser.progressVisible) throw new Error("scan/progress shown on chooser");
  log("checklist 1 chooser, no scan", JSON.stringify(result.checklist[1]).slice(0, 1500));

  await field.click("#choose-auto");
  const scanning = await waitFor(async () => field.evaluate(() => {
    const scan = document.getElementById("wiz-scan");
    const title = document.getElementById("wiz-scan-title")?.textContent || "";
    const chooserHidden = document.getElementById("aircraft-chooser")?.hidden;
    return scan && !scan.hidden && chooserHidden && /正在查找局域网中的无人机/.test(title)
      ? { title, progress: document.getElementById("wiz-progress-bar")?.style.width, note: document.getElementById("wiz-scan-note")?.textContent }
      : null;
  }), 4000, "scan after 自动搜索");
  const apiDuring = await ingest("/api/ingest/discover");
  result.screenshots["121"] = await shot(field, "121-auto-search-progress.png");
  if (!discoverRunning(apiDuring.json) && apiDuring.json?.status !== "done") {
    log("warn: discover status during scan", apiDuring.json?.status);
  }
  log("scan started", JSON.stringify(scanning));

  const scanDone = await waitFor(async () => field.evaluate(() => {
    const empty = document.getElementById("wiz-empty");
    const results = document.getElementById("wiz-results");
    const emptyOn = empty && !empty.hidden;
    const resultsOn = results && !results.hidden;
    if (!emptyOn && !resultsOn) return null;
    return {
      kind: emptyOn ? "empty" : "results",
      emptyTitle: document.querySelector("#wiz-empty .wiz-title")?.textContent || "",
      resultTitle: document.querySelector("#wiz-results .wiz-title")?.textContent || "",
      cards: Array.from(document.querySelectorAll("#wiz-result-list .discover-card")).map((c) => c.innerText),
      backEmpty: Boolean(document.getElementById("wiz-back-from-empty")) && emptyOn,
      backResults: Boolean(document.getElementById("wiz-back-from-results")) && resultsOn,
      manual: emptyOn ? (document.getElementById("wiz-start-manual")?.textContent || "") : (document.getElementById("wiz-manual-from-results")?.textContent || ""),
    };
  }), 22000, "scan finished");
  result.scan.first = scanDone;
  result.screenshots["122"] = await shot(field, scanDone.kind === "empty" ? "122-scan-nothing-found.png" : "122-scan-results.png");
  log("first scan finished", JSON.stringify(scanDone).slice(0, 1500));

  if (scanDone.kind === "empty") await field.click("#wiz-back-from-empty");
  else await field.click("#wiz-back-from-results");
  const backChooser = await waitFor(async () => field.evaluate(() => {
    const box = document.getElementById("aircraft-chooser");
    return box && !box.hidden && document.getElementById("choose-auto") && document.getElementById("choose-manual")
      ? { title: box.querySelector(".wiz-title")?.textContent || "" }
      : null;
  }), 4000, "back to chooser");
  result.screenshots["123"] = await shot(field, "123-back-to-chooser.png");
  result.checklist[2] = { scanning, firstScan: scanDone, backChooser, apiDuring: apiDuring.json?.status };
  log("back to chooser", JSON.stringify(backChooser));

  await field.click("#choose-manual");
  const step1 = await waitFor(async () => field.evaluate(() => {
    const manual = document.getElementById("wiz-manual");
    const label = document.getElementById("wiz-step-label")?.textContent || "";
    const apiGuess = true;
    return manual && !manual.hidden && /第 1 步/.test(label)
      ? { label, title: document.querySelector("#wiz-manual .wiz-step:not([hidden]) .wiz-title")?.textContent || "", chooserHidden: document.getElementById("aircraft-chooser")?.hidden }
      : null;
  }), 3000, "manual wizard step 1");
  const apiDuringManual = await ingest("/api/ingest/discover");
  if (discoverRunning(apiDuringManual.json)) throw new Error("scan started after 手动填入");
  result.screenshots["126"] = await shot(field, "126-manual-name.png");
  await field.click("#wiz-next");
  await waitFor(async () => field.evaluate(() => /第 2 步/.test(document.getElementById("wiz-step-label")?.textContent || "")), 3000, "video step");
  await field.evaluate(() => { const el = document.getElementById("wiz-video"); el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); });
  await field.click("#wiz-next");
  const emptyErr = await waitFor(async () => field.evaluate(() => {
    const fb = document.getElementById("wiz-manual-feedback");
    const t = fb?.textContent || "";
    const stillVideo = /第 2 步/.test(document.getElementById("wiz-step-label")?.textContent || "");
    return fb && !fb.hidden && /视频地址/.test(t) && stillVideo ? { text: t } : null;
  }), 3000, "empty video error");
  result.screenshots["127"] = await shot(field, "127-manual-empty-video-error.png");
  log("empty video", JSON.stringify(emptyErr));

  await field.evaluate(() => {
    const el = document.getElementById("wiz-video");
    el.value = "rtsp://192.168.0.200:554/manual-test";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await field.click("#wiz-next");
  await waitFor(async () => field.evaluate(() => /第 3 步/.test(document.getElementById("wiz-step-label")?.textContent || "")), 3000, "telemetry");
  result.screenshots["128"] = await shot(field, "128-manual-telemetry.png");
  await field.click("#wiz-next");
  await waitFor(async () => field.evaluate(() => /第 4 步/.test(document.getElementById("wiz-step-label")?.textContent || "")), 3000, "confirm");
  await field.click("#wiz-next");
  const listed = await waitFor(async () => field.evaluate(() => {
    const view = document.getElementById("aircraft-list-view");
    const cards = Array.from(document.querySelectorAll("#aircraft-list .aircraft-card")).map((c) => c.innerText);
    const chooserHidden = document.getElementById("aircraft-chooser")?.hidden;
    return view && !view.hidden && cards.length >= 1 && chooserHidden
      ? { cards, addAnother: document.getElementById("add-another-drone")?.textContent || "" }
      : null;
  }), 8000, "drone on list");
  result.screenshots["129"] = await shot(field, "129-list-after-manual.png");
  result.checklist[3] = { step1, emptyErr, listed, noScanDuringManual: !discoverRunning(apiDuringManual.json) };
  log("checklist 3 listed", JSON.stringify(listed).slice(0, 1200));

  await field.click('.side-nav .nav-item[data-pane="status"]');
  await sleep(300);
  await field.click('.side-nav .nav-item[data-pane="aircraft"]');
  const revisit = await waitFor(async () => field.evaluate(() => {
    const view = document.getElementById("aircraft-list-view");
    const chooserOn = document.getElementById("aircraft-chooser") && !document.getElementById("aircraft-chooser").hidden;
    const scanOn = document.getElementById("wiz-scan") && !document.getElementById("wiz-scan").hidden && !document.getElementById("aircraft-wizard")?.hidden;
    const cards = Array.from(document.querySelectorAll("#aircraft-list .aircraft-card")).map((c) => c.innerText);
    return view && !view.hidden && !chooserOn && !scanOn && cards.length >= 1
      ? { cards, addAnother: Boolean(document.getElementById("add-another-drone")) }
      : null;
  }), 4000, "revisit list");
  result.screenshots["130"] = await shot(field, "130-revisit-list.png");
  log("revisit list", JSON.stringify(revisit).slice(0, 1000));

  await field.click("#add-another-drone");
  const addChooser = await waitFor(async () => field.evaluate(() => {
    const box = document.getElementById("aircraft-chooser");
    const back = document.getElementById("choose-back-list");
    return box && !box.hidden && document.getElementById("choose-auto") && document.getElementById("choose-manual")
      ? { title: box.querySelector(".wiz-title")?.textContent, backList: back && !back.hidden, scanOn: Boolean(document.getElementById("wiz-scan") && !document.getElementById("wiz-scan").hidden && !document.getElementById("aircraft-wizard")?.hidden) }
      : null;
  }), 4000, "add another shows chooser");
  await sleep(1000);
  const apiAfterAddAnother = await ingest("/api/ingest/discover");
  if (discoverRunning(apiAfterAddAnother.json)) throw new Error("添加另一架 auto-started a scan");
  if (addChooser.scanOn) throw new Error("添加另一架 showed a scan");
  result.screenshots["131"] = await shot(field, "131-add-another-chooser.png");
  result.checklist[4] = { revisit, addChooser, running: discoverRunning(apiAfterAddAnother.json), discoverStatus: apiAfterAddAnother.json?.status };
  log("checklist 4 add another chooser, no scan", JSON.stringify(result.checklist[4]).slice(0, 1500));

  stub = startStub();
  await sleep(400);
  await field.click("#choose-auto");
  await waitFor(async () => field.evaluate(() => {
    const scan = document.getElementById("wiz-scan");
    return scan && !scan.hidden && /正在查找/.test(document.getElementById("wiz-scan-title")?.textContent || "");
  }), 4000, "rescan with stub");
  const planted = await waitFor(async () => field.evaluate((host) => {
    const results = document.getElementById("wiz-results");
    if (!results || results.hidden) return null;
    const cards = Array.from(document.querySelectorAll("#wiz-result-list .discover-card")).map((c) => ({
      text: c.innerText,
      join: c.querySelector("[data-join]")?.getAttribute("data-join") || "",
    }));
    const hit = cards.find((c) => c.text.includes(host) && (c.text.includes("15554") || c.text.includes(host)));
    const canManual = Boolean(document.getElementById("wiz-manual-from-results"));
    const canBack = Boolean(document.getElementById("wiz-back-from-results"));
    return hit ? { cards, hit, canManual, canBack } : (cards.length ? { cards, hit: null, canManual, canBack } : null);
  }, STUB_HOST), 22000, "planted RTSP in results");
  result.screenshots["124"] = await shot(field, "124-scan-planted-rtsp.png");
  if (!planted.hit) throw new Error("planted LAN RTSP not listed: " + JSON.stringify(planted));
  if (!planted.canBack || !planted.canManual) throw new Error("results missing back or switch-to-manual");
  log("planted listed", JSON.stringify(planted.hit).slice(0, 800));
  await field.click(`[data-join="${planted.hit.join}"]`);
  const afterJoin = await waitFor(async () => field.evaluate((host) => {
    const view = document.getElementById("aircraft-list-view");
    const cards = Array.from(document.querySelectorAll("#aircraft-list .aircraft-card")).map((c) => c.innerText);
    return view && !view.hidden && cards.some((t) => t.includes(host) || t.includes("15554"))
      ? { cards, feedback: document.getElementById("live-aircraft-feedback")?.textContent || "" }
      : null;
  }, STUB_HOST), 8000, "one-click add");
  result.screenshots["125"] = await shot(field, "125-list-after-one-click.png");
  result.checklist[2].planted = planted.hit;
  result.checklist[2].afterJoin = afterJoin;
  log("checklist 2 one-click", JSON.stringify(afterJoin).slice(0, 1200));

  // Spot-check remaining panes; start demo if previews were not already captured
  await field.click('.side-nav .nav-item[data-pane="status"]');
  await sleep(300);
  if (!result.screenshots["133"]) {
    const trial = await field.$("#demo-trial");
    if (trial) await trial.click();
    const demoOk = await waitFor(async () => field.evaluate(() => {
      const vids = Array.from(document.querySelectorAll("#preview-grid video"));
      const ready = vids.filter((v) => v.videoWidth > 0 && v.readyState >= 2);
      return ready.length >= 3 ? { ready: ready.length, sizes: ready.map((v) => v.videoWidth + "x" + v.videoHeight) } : null;
    }), 30000, "demo three previews");
    result.screenshots["133"] = await shot(field, "133-status-demo.png");
    result.checklist[5] = { ...(result.checklist[5] || {}), demo: demoOk };
  } else {
    // still snap current status if we didn't earlier after list changes
    result.screenshots["133b"] = await shot(field, "133b-status-after-list.png");
  }

  await field.click('.side-nav .nav-item[data-pane="share"]');
  const share = await waitFor(async () => field.evaluate(() => {
    const pane = document.getElementById("pane-share");
    const url = document.getElementById("share-url")?.value || document.getElementById("share-url")?.textContent || "";
    return pane && !pane.hidden && /192\.168\.0\./.test(url) ? { url, copy: Boolean(document.getElementById("copy-share")) } : null;
  }), 4000, "share LAN");
  result.screenshots["134"] = await shot(field, "134-share-lan.png");

  await field.click('.side-nav .nav-item[data-pane="advanced"]');
  const adv = await waitFor(async () => field.evaluate(() => {
    const pane = document.getElementById("pane-advanced");
    const token = document.getElementById("ingest-token");
    return pane && !pane.hidden && token ? { tokenVisible: token.getBoundingClientRect().height > 0 } : null;
  }), 3000, "advanced");
  result.screenshots["135"] = await shot(field, "135-advanced.png");
  result.checklist[5] = { ...(result.checklist[5] || {}), share, advanced: adv };
  log("share/advanced", JSON.stringify({ share, adv }));

  // Ensure demo is up for player
  let status = await ingest("/api/ingest/status");
  const readyCount = (status.json?.channels || []).filter((c) => c.videoReady).length;
  if (readyCount < 1) {
    await ingest("/api/ingest/simulate/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ channels: 3, connect: true, save: false }) });
  }

  const page = await browser.newPage();
  await page.setCacheEnabled(false);
  page.setDefaultTimeout(60000);
  page.on("pageerror", (err) => log("player pageerror", err.message));
  await page.goto(PLAYER, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => window.__droneApp, { timeout: 30000 });
  await page.evaluate(() => window.__droneApp.whenReady());
  await waitFor(async () => page.evaluate(() => {
    const d = window.__droneApp.fusionDiagnostics();
    return d && d.sceneKind && d.bbox ? { sceneKind: d.sceneKind } : null;
  }), 45000, "OSGB scene");
  await page.evaluate((url) => {
    const el = document.getElementById("ingest-base-url");
    if (el) {
      el.value = url;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }, INGEST);
  const connectBtn = await page.$("#live-apply-ingest");
  if (connectBtn) await connectBtn.click();
  else {
    const btn = await page.evaluateHandle(() => Array.from(document.querySelectorAll("button")).find((b) => /连接现场/.test(b.textContent || "")));
    if (btn) await btn.click();
  }
  const connected = await waitFor(async () => page.evaluate(() => {
    const tiles = Array.from(document.querySelectorAll("#live-monitor-grid .monitor-tile"));
    const ready = tiles.filter((t) => { const v = t.querySelector("video"); return v && v.readyState >= 2 && v.videoWidth > 0; });
    if (tiles.length < 1 || ready.length < 1) return null;
    return { tiles: tiles.length, ready: ready.length, labels: tiles.map((t) => t.querySelector(".monitor-cap")?.textContent || "") };
  }), 25000, "player tiles");
  result.screenshots["136"] = await shot(page, "136-player-connected.png");
  result.checklist[5].player = connected;
  log("player ok", JSON.stringify(connected));

  result.ok = true;
  log("ALL CHECKLISTS PASSED");
} catch (err) {
  result.ok = false;
  result.error = String(err?.stack || err);
  log("FAIL", result.error);
  try {
    const pages = await browser.pages();
    let i = 0;
    for (const pg of pages) {
      result.screenshots["err-" + i] = await shot(pg, `99-choose-error-${i}.png`).catch(() => null);
      i += 1;
    }
  } catch { /* ignore */ }
} finally {
  if (stub && !stub.killed) {
    stub.kill("SIGTERM");
    log("stub stopped");
  }
  fs.writeFileSync(path.join(outDir, "verify-choose-result.json"), JSON.stringify(result, null, 2));
  await browser.close();
}

if (!result.ok) {
  console.error("VERIFICATION FAILED");
  process.exit(1);
}
console.log("VERIFICATION OK");
