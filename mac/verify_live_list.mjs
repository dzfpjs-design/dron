import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "verify-live-output");
fs.mkdirSync(outDir, { recursive: true });
const logPath = path.join(outDir, "verify-list.log");
fs.writeFileSync(logPath, "");

const INGEST = "http://127.0.0.1:47401";
const LAN = "http://192.168.0.101:47401";
const PLAYER = "http://127.0.0.1:47371/?v=live-ops-20261130";
const FIELD = INGEST + "/?v=live-list-20261130";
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
    "--user-data-dir=/tmp/dvp-verify-chrome-t61u",
  ],
});

const result = {
  ok: false,
  checklist: {},
  screenshots: {},
  scan: {},
  token: {},
  note: "本地验证。查找是本机局域网探测，不是华测官方云查询，也没有真实华测遥控器。",
};
let stub = null;

try {
  try {
    await fetch(INGEST + "/api/ingest/simulate/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    await fetch(INGEST + "/api/ingest/disconnect", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  } catch { /* ignore */ }

  await ingest("/api/ingest/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: "",
      channels: [{ id: "ch1", enabled: true, name: "无人机 1", rtspUrl: "" }],
    }),
  });

  const field = await browser.newPage();
  await field.setCacheEnabled(false);
  field.setDefaultTimeout(60000);
  field.on("pageerror", (err) => log("field pageerror", err.message));
  await field.goto(FIELD, { waitUntil: "domcontentloaded", timeout: 30000 });
  await field.waitForSelector(".side-nav");
  await sleep(400);

  const first = await field.evaluate(() => {
    const nav = Array.from(document.querySelectorAll(".side-nav .nav-item")).map((b) => ({
      pane: b.dataset.pane,
      text: (b.textContent || "").trim(),
      active: b.classList.contains("is-active"),
    }));
    const html = document.documentElement.outerHTML;
    return {
      nav,
      title: document.title,
      hasOldLabel: /接入真机/.test(html) && Array.from(document.querySelectorAll(".side-nav .nav-item")).some((b) => /接入真机/.test(b.textContent || "")),
      statusVisible: !document.getElementById("pane-status")?.hidden,
    };
  });
  result.checklist[1] = { nav: first.nav, hasOldLabel: first.hasOldLabel };
  result.screenshots["100"] = await shot(field, "100-nav-drone-list.png");
  if (first.hasOldLabel) throw new Error("left nav still says 接入真机");
  const aircraftNav = first.nav.find((n) => n.pane === "aircraft");
  if (!aircraftNav || aircraftNav.text !== "无人机列表") throw new Error("nav item not 无人机列表: " + JSON.stringify(first.nav));
  if (!first.statusVisible) throw new Error("first view should be 当前状态");
  log("checklist 1 nav ok", JSON.stringify(first.nav));

  await field.click('.side-nav .nav-item[data-pane="aircraft"]');
  const scanning = await waitFor(async () => field.evaluate(() => {
    const wiz = document.getElementById("aircraft-wizard");
    const scan = document.getElementById("wiz-scan");
    const title = document.getElementById("wiz-scan-title")?.textContent || "";
    const note = document.getElementById("wiz-scan-note")?.textContent || "";
    const listHidden = document.getElementById("aircraft-list-view")?.hidden;
    const ok = wiz && !wiz.hidden && scan && !scan.hidden && /正在查找局域网中的无人机/.test(title) && listHidden;
    return ok ? { title, note, progress: document.getElementById("wiz-progress-bar")?.style.width } : null;
  }), 4000, "auto-start LAN scan");
  result.screenshots["101"] = await shot(field, "101-auto-scan-progress.png");
  result.checklist[1].scan = scanning;
  if (!/不是华测官方云查询/.test(scanning.note)) throw new Error("scan note missing honest LAN disclaimer");
  log("checklist 1 scan started", JSON.stringify(scanning));

  const scanDone = await waitFor(async () => field.evaluate(() => {
    const empty = document.getElementById("wiz-empty");
    const results = document.getElementById("wiz-results");
    const emptyOn = empty && !empty.hidden;
    const resultsOn = results && !results.hidden;
    if (!emptyOn && !resultsOn) return null;
    return {
      kind: emptyOn ? "empty" : "results",
      emptyTitle: document.getElementById("wiz-empty")?.querySelector(".wiz-title")?.textContent || "",
      emptyNote: document.getElementById("wiz-empty-note")?.textContent || "",
      resultTitle: document.getElementById("wiz-results")?.querySelector(".wiz-title")?.textContent || "",
      cards: Array.from(document.querySelectorAll("#wiz-result-list .discover-card")).map((c) => c.innerText),
    };
  }), 22000, "scan finished");
  result.scan.uiFirst = scanDone;
  result.screenshots["102"] = await shot(field, scanDone.kind === "empty" ? "102-scan-nothing-found.png" : "102-scan-results.png");
  log("first scan finished", JSON.stringify(scanDone).slice(0, 2000));

  if (scanDone.kind === "empty") {
    if (!/没有在局域网里找到/.test(scanDone.emptyTitle + scanDone.emptyNote)) {
      throw new Error("empty state is not clear: " + JSON.stringify(scanDone));
    }
    await field.click("#wiz-start-manual");
  } else {
    await field.click("#wiz-manual-from-results");
  }

  const step1 = await waitFor(async () => field.evaluate(() => {
    const manual = document.getElementById("wiz-manual");
    const label = document.getElementById("wiz-step-label")?.textContent || "";
    const title = document.querySelector('#wiz-manual .wiz-step:not([hidden]) .wiz-title')?.textContent || "";
    return manual && !manual.hidden && /第 1 步/.test(label) ? { label, title } : null;
  }), 3000, "manual wizard step 1");
  result.screenshots["103"] = await shot(field, "103-wizard-name.png");
  result.checklist[2] = { afterScan: scanDone, step1 };
  log("wizard step 1", JSON.stringify(step1));

  await field.click("#wiz-next");
  const step2 = await waitFor(async () => field.evaluate(() => {
    const label = document.getElementById("wiz-step-label")?.textContent || "";
    return /第 2 步/.test(label) ? { label, title: document.querySelector('#wiz-manual .wiz-step:not([hidden]) .wiz-title')?.textContent || "" } : null;
  }), 3000, "wizard video step");
  await field.evaluate(() => { const el = document.getElementById("wiz-video"); el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); });
  await field.click("#wiz-next");
  const emptyErr = await waitFor(async () => field.evaluate(() => {
    const fb = document.getElementById("wiz-manual-feedback");
    const t = fb?.textContent || "";
    const stillVideo = /第 2 步/.test(document.getElementById("wiz-step-label")?.textContent || "");
    const ok = fb && !fb.hidden && /视频地址/.test(t) && stillVideo;
    return ok ? { text: t } : null;
  }), 3000, "empty video error");
  result.screenshots["104"] = await shot(field, "104-wizard-empty-video-error.png");
  result.checklist[3] = emptyErr;
  log("checklist 3 empty video", JSON.stringify(emptyErr));

  await field.evaluate(() => {
    const el = document.getElementById("wiz-video");
    el.value = "rtsp://192.168.0.200:554/manual-test";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await field.click("#wiz-next");
  await waitFor(async () => field.evaluate(() => /第 3 步/.test(document.getElementById("wiz-step-label")?.textContent || "")), 3000, "telemetry step");
  result.screenshots["105"] = await shot(field, "105-wizard-telemetry.png");
  await field.click("#wiz-next");
  const confirm = await waitFor(async () => field.evaluate(() => {
    const label = document.getElementById("wiz-step-label")?.textContent || "";
    const summary = document.getElementById("wiz-summary")?.textContent || "";
    const next = document.getElementById("wiz-next")?.textContent || "";
    return /第 4 步/.test(label) && /manual-test/.test(summary) ? { label, summary, next } : null;
  }), 3000, "confirm step");
  if (confirm.next !== "加入列表") throw new Error("confirm button should say 加入列表");
  result.screenshots["105b"] = await shot(field, "105b-wizard-confirm.png");
  await field.click("#wiz-next");
  const listed = await waitFor(async () => field.evaluate(() => {
    const view = document.getElementById("aircraft-list-view");
    const cards = Array.from(document.querySelectorAll("#aircraft-list .aircraft-card")).map((c) => c.innerText);
    const wizHidden = document.getElementById("aircraft-wizard")?.hidden;
    return view && !view.hidden && cards.length >= 1 && wizHidden ? { cards, rescan: Boolean(document.getElementById("rescan-drones")), manual: Boolean(document.getElementById("manual-add-drone")) } : null;
  }), 8000, "drone appears on list");
  result.screenshots["106"] = await shot(field, "106-list-after-manual-add.png");
  result.checklist[2].listed = listed;
  log("checklist 2 listed", JSON.stringify(listed).slice(0, 1500));

  await field.click('.side-nav .nav-item[data-pane="status"]');
  await sleep(300);
  await field.click('.side-nav .nav-item[data-pane="aircraft"]');
  const revisit = await waitFor(async () => field.evaluate(() => {
    const view = document.getElementById("aircraft-list-view");
    const wiz = document.getElementById("aircraft-wizard");
    const scanOn = document.getElementById("wiz-scan") && !document.getElementById("wiz-scan").hidden && wiz && !wiz.hidden;
    const cards = Array.from(document.querySelectorAll("#aircraft-list .aircraft-card")).map((c) => c.innerText);
    return view && !view.hidden && !scanOn && cards.length >= 1
      ? { cards, hasRescan: !document.getElementById("rescan-drones")?.hidden, hasManual: !document.getElementById("manual-add-drone")?.hidden, wizardForced: Boolean(wiz && !wiz.hidden && view.hidden) }
      : null;
  }), 4000, "revisit shows list");
  result.screenshots["107"] = await shot(field, "107-revisit-list-not-wizard.png");
  result.checklist[5] = revisit;
  if (revisit.wizardForced) throw new Error("wizard was forced on revisit");
  log("checklist 5 revisit list", JSON.stringify(revisit).slice(0, 1500));

  stub = startStub();
  await sleep(400);
  await field.click("#rescan-drones");
  await waitFor(async () => field.evaluate(() => {
    const scan = document.getElementById("wiz-scan");
    const title = document.getElementById("wiz-scan-title")?.textContent || "";
    return scan && !scan.hidden && /正在查找/.test(title);
  }), 4000, "rescan started");
  const planted = await waitFor(async () => field.evaluate((host, port) => {
    const results = document.getElementById("wiz-results");
    if (!results || results.hidden) return null;
    const cards = Array.from(document.querySelectorAll("#wiz-result-list .discover-card")).map((c) => ({
      text: c.innerText,
      join: c.querySelector("[data-join]")?.getAttribute("data-join") || "",
    }));
    const hit = cards.find((c) => c.text.includes(host) && (c.text.includes(String(port)) || c.text.includes("15554")));
    return hit ? { cards, hit } : (cards.length ? { cards, hit: null } : null);
  }, STUB_HOST, STUB_PORT), 22000, "planted RTSP in results");
  result.scan.planted = planted;
  result.screenshots["108"] = await shot(field, "108-scan-planted-rtsp.png");
  if (!planted.hit) throw new Error("planted LAN RTSP not listed: " + JSON.stringify(planted));
  if (/华测飞机/.test(planted.hit.text) && /已确认的华测/.test(planted.hit.text) && !/不是已确认/.test(planted.hit.text)) {
    throw new Error("planted result claimed to be a confirmed Huace aircraft");
  }
  log("planted listed", JSON.stringify(planted.hit).slice(0, 800));
  await field.click(`[data-join="${planted.hit.join}"]`);
  const afterJoin = await waitFor(async () => field.evaluate((host) => {
    const view = document.getElementById("aircraft-list-view");
    const cards = Array.from(document.querySelectorAll("#aircraft-list .aircraft-card")).map((c) => c.innerText);
    return view && !view.hidden && cards.some((t) => t.includes(host) || t.includes("15554"))
      ? { cards, feedback: document.getElementById("live-aircraft-feedback")?.textContent || "" }
      : null;
  }, STUB_HOST), 8000, "one-click add appears on list");
  result.screenshots["109"] = await shot(field, "109-list-after-one-click.png");
  result.checklist[4] = { planted: planted.hit, afterJoin };
  log("checklist 4 one-click", JSON.stringify(afterJoin).slice(0, 1500));

  // Token test while list exists; restore token and keep channels.
  const beforeToken = await ingest("/api/ingest/config");
  const channels = beforeToken.json?.config?.channels || [];
  const tok = "t61u-test-token";
  const setTok = await ingest("/api/ingest/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: tok, channels }),
  });
  if (setTok.status !== 200) throw new Error("could not set test token");
  const health1 = await ingest("/api/ingest/health");
  const discNo = await ingest("/api/ingest/discover");
  const startNo = await ingest("/api/ingest/discover/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  const addNo = await ingest("/api/ingest/discover/add", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "x", rtspUrl: "rtsp://192.168.0.201:554/x" }) });
  const startYes = await ingest("/api/ingest/discover/start", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok }, body: "{}" });
  const addYesDeniedWait = startYes; // just record
  const healthPublic = health1.status === 200 && health1.json?.status === "ok";
  result.token = {
    healthStatus: health1.status,
    healthTokenRequired: health1.json?.tokenRequired,
    discoverNoAuth: discNo.status,
    startNoAuth: startNo.status,
    addNoAuth: addNo.status,
    startWithAuth: startYes.status,
    startBody: startYes.json && { status: startYes.json.status, phase: startYes.json.phase, invented: (startYes.json.devices || []).length },
  };
  if (!healthPublic) throw new Error("health should stay public");
  if (discNo.status !== 401 || startNo.status !== 401 || addNo.status !== 401) {
    throw new Error("discover/add should require token: " + JSON.stringify(result.token));
  }
  if (startYes.status !== 200) throw new Error("discover start with token failed: " + startYes.text);
  const cleared = await ingest("/api/ingest/config", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
    body: JSON.stringify({ token: "", channels }),
  });
  if (cleared.status !== 200) throw new Error("failed to clear token: " + cleared.text);
  const health2 = await ingest("/api/ingest/health");
  result.token.cleared = { status: health2.status, tokenRequired: health2.json?.tokenRequired };
  if (health2.json?.tokenRequired) throw new Error("test token was not cleared");
  // stop any scan started by token test
  await ingest("/api/ingest/discover/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  result.checklist[7] = result.token;
  log("checklist 7 token", JSON.stringify(result.token));

  await field.click('.side-nav .nav-item[data-pane="status"]');
  await sleep(200);
  await field.click("#demo-trial");
  const demoOk = await waitFor(async () => field.evaluate(() => {
    const vids = Array.from(document.querySelectorAll("#preview-grid video"));
    const ready = vids.filter((v) => v.videoWidth > 0 && v.readyState >= 2);
    const labels = Array.from(document.querySelectorAll("#preview-grid")).map((g) => g.innerText).join(" ");
    const fb = Array.from(document.querySelectorAll("#pane-status [data-live-feedback], #live-feedback")).map((e) => e.textContent).join(" ");
    if (ready.length < 3) return null;
    return { ready: ready.length, sizes: ready.map((v) => v.videoWidth + "x" + v.videoHeight), labels, fb };
  }), 30000, "demo three previews");
  result.screenshots["110"] = await shot(field, "110-status-demo.png");
  result.checklist[6] = { demo: demoOk };
  log("demo ok", JSON.stringify(demoOk));

  await field.click('.side-nav .nav-item[data-pane="share"]');
  const share = await waitFor(async () => field.evaluate(() => {
    const pane = document.getElementById("pane-share");
    const url = document.getElementById("share-url")?.value || document.getElementById("share-url")?.textContent || "";
    return pane && !pane.hidden && /192\.168\.0\./.test(url) ? { url, copy: Boolean(document.getElementById("copy-share")) } : null;
  }), 4000, "share LAN card");
  result.screenshots["111"] = await shot(field, "111-share-lan.png");
  result.checklist[6].share = share;

  await field.click('.side-nav .nav-item[data-pane="advanced"]');
  const adv = await waitFor(async () => field.evaluate(() => {
    const pane = document.getElementById("pane-advanced");
    const token = document.getElementById("ingest-token");
    return pane && !pane.hidden && token ? { tokenVisible: token.getBoundingClientRect().height > 0 } : null;
  }), 3000, "advanced settings");
  result.screenshots["112"] = await shot(field, "112-advanced.png");
  result.checklist[6].advanced = adv;
  log("checklist 6 share/advanced", JSON.stringify({ share, adv }));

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
  result.screenshots["113"] = await shot(page, "113-player-connected.png");
  const startProj = await page.$("#live-start-proj");
  if (startProj) {
    await startProj.click();
    await waitFor(async () => page.evaluate(() => window.__dvpLive?.projectionArmed ? true : null), 15000, "start proj").catch((e) => log("proj warn", e.message));
  }
  if (connected.tiles >= 2) {
    await page.evaluate(() => {
      const want = new Set(["ch1"]);
      for (const id of (window.__dvpLive?.watched || [])) {
        if (!want.has(id)) document.getElementById("monitor-tile-" + id)?.click();
      }
    });
    await sleep(800);
  }
  result.screenshots["114"] = await shot(page, "114-player-select.png");
  result.checklist[6].player = connected;
  log("player ok", JSON.stringify(connected));

  // Honest API scan record (may still be last/cancelled). Start a fresh status read.
  const finalDiscover = await ingest("/api/ingest/discover");
  result.scan.finalApi = finalDiscover.json && {
    status: finalDiscover.json.status,
    phase: finalDiscover.json.phase,
    subnets: finalDiscover.json.subnets,
    methods: finalDiscover.json.methods,
    devices: finalDiscover.json.devices,
    localDemo: finalDiscover.json.localDemo,
    note: finalDiscover.json.note,
  };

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
      result.screenshots["err-" + i] = await shot(pg, `99-list-error-${i}.png`).catch(() => null);
      i += 1;
    }
  } catch { /* ignore */ }
} finally {
  if (stub && !stub.killed) {
    stub.kill("SIGTERM");
    log("stub stopped");
  }
  const health = await ingest("/api/ingest/health").catch(() => ({ json: null }));
  result.handoff = {
    ingestPidHint: "see lsof",
    tokenRequired: health.json?.tokenRequired,
    listenUrls: health.json?.listenUrls,
  };
  fs.writeFileSync(path.join(outDir, "verify-list-result.json"), JSON.stringify(result, null, 2));
  await browser.close();
}

if (!result.ok) {
  console.error("VERIFICATION FAILED");
  process.exit(1);
}
console.log("VERIFICATION OK");
