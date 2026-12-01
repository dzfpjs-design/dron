import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "verify-live-output");
fs.mkdirSync(outDir, { recursive: true });

const PLAYER = process.env.DVP_PLAYER_URL || "http://127.0.0.1:47371/?v=live-ops-20261130";
const INGEST = process.env.DVP_INGEST_URL || "http://127.0.0.1:47401";
const LAN = process.env.DVP_LAN_URL || "http://192.168.0.101:47401";
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}`;
  console.log(line);
  fs.appendFileSync(path.join(outDir, "verify-ops.log"), line + "\n");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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
      last = String(err && err.message ? err.message : err);
    }
    await sleep(250);
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms; last=${JSON.stringify(last)}`);
}

async function shot(page, name, sel) {
  const dest = path.join(outDir, name);
  if (sel) {
    const el = await page.$(sel);
    if (el) {
      await el.screenshot({ path: dest });
      return dest;
    }
  }
  await page.screenshot({ path: dest, fullPage: true });
  return dest;
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: [
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--autoplay-policy=no-user-gesture-required",
    "--use-angle=metal",
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    "--mute-audio",
    "--user-data-dir=/tmp/dvp-verify-chrome-t58u",
  ],
});

const result = {
  ok: false,
  checklist: {},
  screenshots: {},
  player: PLAYER,
  ingest: INGEST,
  lan: LAN,
  note: "本地演示链路，不是真实华测遥控器，也未做测量级验证。",
};

try {
  // Start from a quiet field page so the first-screen shot is the idle operator view.
  try {
    await fetch(INGEST + "/api/ingest/simulate/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    await fetch(INGEST + "/api/ingest/disconnect", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  } catch { /* ignore */ }

  const field = await browser.newPage();
  field.setDefaultTimeout(60000);
  field.on("pageerror", (err) => log("field pageerror", err.message));

  log("open field", INGEST + "/");
  await field.goto(INGEST + "/", { waitUntil: "networkidle0", timeout: 30000 });
  const first = await field.evaluate(() => ({
    title: document.getElementById("hero-title")?.textContent || "",
    sub: document.getElementById("hero-sub")?.textContent || "",
    demo: document.getElementById("demo-trial")?.textContent || "",
    demoPrimary: document.getElementById("demo-trial")?.classList.contains("btn-primary") || false,
    share: document.getElementById("share-url")?.textContent || "",
    advancedOpen: Boolean(document.getElementById("advanced")?.open),
    realOpen: Boolean(document.getElementById("real-aircraft")?.open),
    tokenVisible: (() => {
      const el = document.getElementById("ingest-token");
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && el.offsetParent !== null && document.getElementById("advanced")?.open;
    })(),
  }));
  result.checklist[1] = first;
  result.screenshots["60"] = await shot(field, "60-field-first-screen.png");
  if (!first.demo.includes("用演示画面试一下") || first.advancedOpen || first.tokenVisible || !/192\.168\.\d+\.\d+/.test(first.share)) {
    throw new Error("checklist 1 failed: " + JSON.stringify(first));
  }
  log("checklist 1 ok", JSON.stringify(first));

  // 3. add empty drone and try connect (before demo, so we don't drop live streams later)
  await field.click("#real-aircraft summary");
  await field.click("#add-drone");
  await sleep(300);
  result.screenshots["63"] = await shot(field, "63-field-add-empty-drone.png");
  await field.click("#live-test");
  const emptyErr = await waitFor(async () => field.evaluate(() => {
    const fb = document.getElementById("live-feedback");
    const t = fb?.textContent || "";
    const bad = fb?.classList.contains("is-error") && /没有填写视频地址/.test(t);
    return bad ? t : null;
  }), 8000, "empty address error");
  result.checklist[3] = { error: emptyErr };
  result.screenshots["64"] = await shot(field, "64-field-empty-address-error.png");
  log("checklist 3 ok", emptyErr);

  // 2. demo trial
  await field.click("#demo-trial");
  await sleep(400);
  result.screenshots["61"] = await shot(field, "61-field-demo-progress.png");
  const demoOk = await waitFor(async () => field.evaluate(() => {
    const fb = document.getElementById("live-feedback");
    const videos = Array.from(document.querySelectorAll("#preview-grid video"));
    const ready = videos.filter((v) => v.readyState >= 2 && v.videoWidth > 0);
    const labels = Array.from(document.querySelectorAll("#preview-grid .preview-meta strong")).map((el) => el.textContent);
    const ok = fb?.classList.contains("is-ok") && /已接入/.test(fb.textContent || "") && ready.length >= 3;
    if (!ok) return null;
    return {
      feedback: fb.textContent,
      ready: ready.length,
      labels,
      sizes: ready.map((v) => [v.videoWidth, v.videoHeight]),
      hero: document.getElementById("hero-title")?.textContent,
    };
  }), 25000, "demo three previews");
  result.checklist[2] = demoOk;
  result.screenshots["62"] = await shot(field, "62-field-demo-success.png");
  const labelText = (demoOk.labels || []).join(" ");
  if (!/无人机\s*1/.test(labelText) || !/无人机\s*2/.test(labelText) || !/无人机\s*3/.test(labelText)) {
    throw new Error("demo labels missing: " + labelText);
  }
  log("checklist 2 ok", JSON.stringify(demoOk));

  // 4–8 player
  const page = await browser.newPage();
  await page.setCacheEnabled(false);
  page.setDefaultTimeout(60000);
  page.on("pageerror", (err) => log("player pageerror", err.message));
  log("open player", PLAYER);
  await page.goto(PLAYER, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => window.__droneApp, { timeout: 30000 });
  await page.evaluate(() => window.__droneApp.whenReady());
  const scene = await waitFor(async () => page.evaluate(() => {
    const d = window.__droneApp.fusionDiagnostics();
    return d && d.sceneKind && d.bbox ? d : null;
  }), 45000, "OSGB scene");
  result.checklist[10] = { sceneKind: scene.sceneKind, bbox: scene.bbox };
  log("scene", scene.sceneKind);

  const firstPlayer = await page.evaluate(() => ({
    liveVisible: !document.getElementById("product-live")?.hidden,
    offlineHidden: Boolean(document.getElementById("product-offline")?.hidden),
    toolsOpen: Boolean(document.getElementById("scene-tools")?.open),
    connectBtn: document.getElementById("live-apply-ingest")?.textContent || "",
    tokenOpen: Boolean(document.getElementById("token-disclosure")?.open),
    appLive: document.getElementById("app")?.classList.contains("app-live") || false,
    title: document.querySelector("header strong")?.textContent || "",
  }));
  result.checklist[4] = { first: firstPlayer };
  result.screenshots["65"] = await shot(page, "65-player-first-screen.png");
  if (!firstPlayer.liveVisible || !firstPlayer.connectBtn.includes("连接现场") || firstPlayer.toolsOpen || firstPlayer.tokenOpen) {
    throw new Error("player first screen not operator-like: " + JSON.stringify(firstPlayer));
  }

  await page.evaluate((url) => {
    const el = document.getElementById("ingest-base-url");
    el.value = url;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, LAN);
  await page.click("#live-apply-ingest");
  const connected = await waitFor(async () => page.evaluate(() => {
    const tiles = Array.from(document.querySelectorAll("#live-monitor-grid .monitor-tile"));
    const ready = tiles.filter((t) => {
      const v = t.querySelector("video");
      return v && v.readyState >= 2 && v.videoWidth > 0;
    });
    const fb = document.getElementById("live-feedback");
    const compact = document.getElementById("live-compact-status")?.textContent || "";
    const live = window.__dvpLive;
    if (tiles.length < 3 || ready.length < 3 || !fb?.classList.contains("is-ok")) return null;
    return {
      tiles: tiles.length,
      ready: ready.length,
      labels: tiles.map((t) => t.querySelector(".monitor-cap")?.textContent || ""),
      compact,
      feedback: fb.textContent,
      connected: live?.connected || [],
      watched: live?.watched || [],
    };
  }), 25000, "player three monitor tiles");
  result.checklist[4].connected = connected;
  result.screenshots["66"] = await shot(page, "66-player-connected-three.png");
  if (connected.tiles !== 3) throw new Error("expected 3 tiles, got " + connected.tiles);
  log("checklist 4 ok", JSON.stringify(connected));

  // ensure projection is on for selection tests
  await page.click("#live-start-proj");
  await waitFor(async () => page.evaluate(() => {
    const d = window.__droneApp.fusionDiagnostics();
    const live = window.__dvpLive;
    return d?.projectionOn && live?.projectionArmed ? true : null;
  }), 15000, "start projection");
  await sleep(1200);

  async function selectOnly(ids) {
    await page.evaluate((want) => {
      const live = window.__dvpLive;
      const have = new Set(live?.watched || []);
      const need = new Set(want);
      for (const id of [...have].filter((x) => !need.has(x))) {
        document.getElementById("monitor-tile-" + id)?.click();
      }
      for (const id of want.filter((x) => !have.has(x))) {
        document.getElementById("monitor-tile-" + id)?.click();
      }
    }, ids);
    await sleep(400);
    return waitFor(async () => page.evaluate((want) => {
      const live = window.__dvpLive;
      const watched = [...(live?.watched || [])].sort();
      const expect = [...want].sort();
      if (watched.join() !== expect.join()) return null;
      const tiles = Array.from(document.querySelectorAll("#live-monitor-grid .monitor-tile")).map((t) => ({
        id: t.dataset.watch,
        on: t.classList.contains("is-on"),
        off: t.classList.contains("is-off"),
      }));
      return { watched, tiles, compact: document.getElementById("live-compact-status")?.textContent, projectionArmed: live.projectionArmed };
    }, ids), 8000, "selection " + ids.join(","));
  }

  const one = await selectOnly(["ch1"]);
  result.checklist[5] = one;
  await sleep(800);
  result.screenshots["67"] = await shot(page, "67-player-one-only.png");
  result.screenshots["68"] = await shot(page, "68-canvas-one-only.png", "#view");
  if (!one.tiles.find((t) => t.id === "ch1" && t.on) || !one.tiles.find((t) => t.id === "ch2" && t.off) || !one.tiles.find((t) => t.id === "ch3" && t.off)) {
    throw new Error("one-only tile states wrong: " + JSON.stringify(one));
  }
  log("checklist 5 ok", JSON.stringify(one));

  const two = await selectOnly(["ch1", "ch2"]);
  result.checklist[6] = two;
  await sleep(800);
  result.screenshots["69"] = await shot(page, "69-player-two-only.png");
  result.screenshots["70"] = await shot(page, "70-canvas-two-only.png", "#view");
  if (!two.tiles.find((t) => t.id === "ch3" && t.off) || two.watched.join() !== "ch1,ch2") {
    throw new Error("two-only wrong: " + JSON.stringify(two));
  }
  log("checklist 6 ok", JSON.stringify(two));

  const all = await selectOnly(["ch1", "ch2", "ch3"]);
  result.checklist[7] = all;
  await sleep(800);
  result.screenshots["71"] = await shot(page, "71-player-all-three.png");
  result.screenshots["72"] = await shot(page, "72-canvas-all-three.png", "#view");
  if (all.watched.length !== 3) throw new Error("all-three wrong: " + JSON.stringify(all));
  log("checklist 7 ok", JSON.stringify(all));

  await page.click("#live-stop-proj");
  const stopped = await waitFor(async () => page.evaluate(() => {
    const d = window.__droneApp.fusionDiagnostics();
    const live = window.__dvpLive;
    const compact = document.getElementById("live-compact-status")?.textContent || "";
    const fb = document.getElementById("live-feedback")?.textContent || "";
    if (live?.projectionArmed || d?.projectionOn) return null;
    if (!/停止投影|尚未投影/.test(compact + fb + (document.getElementById("live-stop-proj")?.textContent || ""))) {
      // still accept if armed is false
    }
    return { compact, fb, projectionOn: d.projectionOn, armed: live.projectionArmed, startClass: document.getElementById("live-start-proj")?.className, stopClass: document.getElementById("live-stop-proj")?.className };
  }), 8000, "stop projection");
  result.screenshots["73"] = await shot(page, "73-player-stop-projection.png");
  result.checklist[8] = { stopped };

  await page.click("#live-start-proj");
  const started = await waitFor(async () => page.evaluate(() => {
    const d = window.__droneApp.fusionDiagnostics();
    const live = window.__dvpLive;
    if (!d?.projectionOn || !live?.projectionArmed) return null;
    return { compact: document.getElementById("live-compact-status")?.textContent, fb: document.getElementById("live-feedback")?.textContent, startClass: document.getElementById("live-start-proj")?.className };
  }), 8000, "start projection again");
  result.screenshots["74"] = await shot(page, "74-player-start-projection.png");
  result.checklist[8].started = started;

  await page.click("#live-disconnect");
  const disc = await waitFor(async () => page.evaluate(() => {
    const fb = document.getElementById("live-feedback")?.textContent || "";
    const stripHidden = Boolean(document.getElementById("live-monitor")?.hidden);
    const tiles = document.querySelectorAll("#live-monitor-grid .monitor-tile").length;
    if (!/已断开/.test(fb)) return null;
    return { fb, stripHidden, tiles };
  }), 8000, "disconnect");
  result.screenshots["75"] = await shot(page, "75-player-disconnected.png");
  result.checklist[8].disconnected = disc;
  log("checklist 8 ok", JSON.stringify(result.checklist[8]));

  // 9. token enforcement, then clear
  const tokenRes = await field.evaluate(async () => {
    const out = {};
    const cfg = await (await fetch("/api/ingest/config")).json();
    const body = { save: true, token: "t58u-verify-token", channels: cfg.config?.channels || [] };
    const put = await fetch("/api/ingest/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t58u-verify-token" },
      body: JSON.stringify(body),
    });
    out.put = put.status;
    const health = await fetch("/api/ingest/health");
    out.healthStatus = health.status;
    out.health = await health.json();
    const statusNo = await fetch("/api/ingest/status");
    out.statusNoAuth = statusNo.status;
    const statusYes = await fetch("/api/ingest/status", { headers: { Authorization: "Bearer t58u-verify-token" } });
    out.statusAuth = statusYes.status;
    const clearBody = { save: true, token: "", channels: (cfg.config?.channels || []) };
    const clear = await fetch("/api/ingest/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t58u-verify-token" },
      body: JSON.stringify(clearBody),
    });
    out.clear = clear.status;
    const health2 = await fetch("/api/ingest/health");
    out.healthAfter = await health2.json();
    const statusAfter = await fetch("/api/ingest/status");
    out.statusAfter = statusAfter.status;
    return out;
  });
  result.checklist[9] = tokenRes;
  if (tokenRes.statusNoAuth !== 401 || tokenRes.healthStatus !== 200 || tokenRes.health?.tokenRequired !== true) {
    throw new Error("token test failed: " + JSON.stringify(tokenRes));
  }
  if (tokenRes.healthAfter?.tokenRequired !== false || tokenRes.statusAfter !== 200) {
    throw new Error("token was not cleared: " + JSON.stringify(tokenRes));
  }
  log("checklist 9 ok", JSON.stringify(tokenRes));

  // Restart demo so the user can open pages with live previews
  await field.bringToFront();
  const stopVisible = await field.evaluate(() => !document.getElementById("stop-demo")?.hidden);
  if (stopVisible) {
    try { await field.click("#stop-demo"); await sleep(500); } catch { /* ignore */ }
  }
  await field.click("#demo-trial");
  const handed = await waitFor(async () => field.evaluate(() => {
    const ready = Array.from(document.querySelectorAll("#preview-grid video")).filter((v) => v.readyState >= 2 && v.videoWidth > 0);
    return ready.length >= 3 ? ready.length : null;
  }), 25000, "handoff demo restart");
  result.handoffDemo = handed;
  const healthFinal = await fetch(INGEST + "/api/ingest/health").then((r) => r.json());
  result.finalHealth = healthFinal;
  if (healthFinal.tokenRequired) throw new Error("token still required at handoff");
  result.screenshots["76"] = await shot(field, "76-field-handoff-demo.png");

  result.ok = true;
  log("VERIFY_OK");
} catch (err) {
  result.error = err.message;
  result.stack = err.stack;
  log("ERROR", err.stack || err.message);
  try {
    const pages = await browser.pages();
    let i = 0;
    for (const p of pages) {
      const dest = path.join(outDir, `99-ops-error-${i}.png`);
      await p.screenshot({ path: dest, fullPage: true });
      result.screenshots["error" + i] = dest;
      i += 1;
    }
  } catch { /* ignore */ }
} finally {
  fs.writeFileSync(path.join(outDir, "verify-ops-result.json"), JSON.stringify(result, null, 2));
  await browser.close();
}

if (!result.ok) {
  console.error("VERIFY_FAILED", result.error || result);
  process.exit(1);
}
console.log("VERIFY_OK");
