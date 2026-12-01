import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "verify-live-output");
fs.mkdirSync(outDir, { recursive: true });

const INGEST = "http://127.0.0.1:47401";
const LAN = "http://192.168.0.101:47401";
const PLAYER = "http://127.0.0.1:47371/?v=live-ops-20261130";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}`;
  console.log(line);
  fs.appendFileSync(path.join(outDir, "verify-nav.log"), line + "\n");
}
async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await fn(); last = v; if (v) return v; } catch (err) { last = String(err?.message || err); }
    await sleep(250);
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms; last=${JSON.stringify(last)}`);
}
async function shot(page, name) {
  const dest = path.join(outDir, name);
  await page.screenshot({ path: dest, fullPage: false });
  return dest;
}

async function layout(page) {
  return page.evaluate(() => {
    const panes = Array.from(document.querySelectorAll(".pane")).map((p) => {
      const r = p.getBoundingClientRect();
      return {
        id: p.dataset.pane,
        hidden: p.hidden,
        classActive: p.classList.contains("is-active"),
        width: Math.round(r.width),
        height: Math.round(r.height),
        top: Math.round(r.top),
        visible: !p.hidden && r.height > 0 && r.width > 0 && getComputedStyle(p).display !== "none",
      };
    });
    const nav = Array.from(document.querySelectorAll(".side-nav .nav-item")).map((b) => ({
      pane: b.dataset.pane,
      text: b.textContent.trim(),
      active: b.classList.contains("is-active"),
      visible: b.getBoundingClientRect().height > 0,
    }));
    const chrome = document.querySelector(".chrome")?.getBoundingClientRect();
    const navBox = document.querySelector(".side-nav")?.getBoundingClientRect();
    const host = document.querySelector(".pane-host")?.getBoundingClientRect();
    return {
      bodyScroll: document.scrollingElement?.scrollHeight || 0,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      chrome: chrome ? { top: Math.round(chrome.top), h: Math.round(chrome.height) } : null,
      navBox: navBox ? { left: Math.round(navBox.left), w: Math.round(navBox.width), h: Math.round(navBox.height) } : null,
      host: host ? { left: Math.round(host.left), top: Math.round(host.top), h: Math.round(host.height) } : null,
      nav,
      panes,
      visiblePanes: panes.filter((p) => p.visible).map((p) => p.id),
      demo: document.getElementById("demo-trial")?.getBoundingClientRect().height > 0 && !document.getElementById("pane-status")?.hidden,
      demoText: document.getElementById("demo-trial")?.textContent || "",
      chromeStatus: document.getElementById("chrome-status")?.textContent || "",
      tokenInView: (() => {
        const el = document.getElementById("ingest-token");
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.height > 0 && r.width > 0 && r.top < window.innerHeight && r.bottom > 0 && !document.getElementById("pane-advanced")?.hidden;
      })(),
      aircraftInView: !document.getElementById("pane-aircraft")?.hidden && (document.getElementById("live-channels")?.getBoundingClientRect().height || 0) > 0,
    };
  });
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: [
    "--no-sandbox", "--disable-dev-shm-usage", "--autoplay-policy=no-user-gesture-required",
    "--use-angle=metal", "--enable-webgl", "--ignore-gpu-blocklist", "--mute-audio",
    "--user-data-dir=/tmp/dvp-verify-chrome-t60u",
  ],
});

const result = { ok: false, checklist: {}, screenshots: {}, note: "本地演示链路，不是真实华测遥控器。" };

try {
  try {
    await fetch(INGEST + "/api/ingest/simulate/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    await fetch(INGEST + "/api/ingest/disconnect", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  } catch { /* ignore */ }

  const field = await browser.newPage();
  field.setDefaultTimeout(60000);
  field.on("pageerror", (err) => log("field pageerror", err.message));
  await field.goto(INGEST + "/", { waitUntil: "domcontentloaded", timeout: 30000 });
  await field.waitForSelector(".side-nav");
  const first = await layout(field);
  result.checklist[1] = first;
  result.screenshots["80"] = await shot(field, "80-field-nav-first.png");
  if (first.visiblePanes.join() !== "status") throw new Error("first view should only show status pane: " + JSON.stringify(first.visiblePanes));
  if (!first.nav.every((n) => n.visible) || first.nav.length !== 4) throw new Error("nav missing: " + JSON.stringify(first.nav));
  if (!first.demo || !first.demoText.includes("用演示画面试一下")) throw new Error("demo not on first section");
  if (first.tokenInView || first.aircraftInView) throw new Error("other sections visible on first view");
  if (!first.navBox || first.navBox.left > 40) throw new Error("nav is not on the left");
  if (!first.host || first.host.left < 150) throw new Error("content is not to the right of nav");
  if (first.chrome?.top > 8) throw new Error("chrome not at top");
  log("checklist 1 ok", JSON.stringify({ visible: first.visiblePanes, chrome: first.chromeStatus, navLeft: first.navBox, hostLeft: first.host.left }));

  const paneShots = { status: "81-nav-status.png", aircraft: "82-nav-aircraft.png", share: "83-nav-share.png", advanced: "84-nav-advanced.png" };
  const switchResults = {};
  for (const name of ["status", "aircraft", "share", "advanced"]) {
    await field.click(`.side-nav .nav-item[data-pane="${name}"]`);
    await sleep(200);
    const st = await layout(field);
    if (st.visiblePanes.join() !== name) throw new Error("after click " + name + " visible=" + st.visiblePanes);
    switchResults[name] = { visible: st.visiblePanes, tokenInView: st.tokenInView, demo: st.demo, shareUrl: null };
    result.screenshots[paneShots[name].slice(0, 2)] = await shot(field, paneShots[name]);
  }
  // confirm share URLs while we're here — will also re-check after
  await field.click('.side-nav .nav-item[data-pane="share"]');
  await sleep(150);
  const share = await field.evaluate(() => ({
    url: document.getElementById("share-url")?.textContent || "",
    alt: document.getElementById("share-alt")?.textContent || "",
    copy: document.getElementById("copy-share")?.textContent || "",
    visible: !document.getElementById("pane-share")?.hidden,
    statusStillHidden: Boolean(document.getElementById("pane-status")?.hidden),
    aircraftHidden: Boolean(document.getElementById("pane-aircraft")?.hidden),
    advancedHidden: Boolean(document.getElementById("pane-advanced")?.hidden),
  }));
  result.checklist[2] = { switchResults, share };
  result.checklist[5] = share;
  result.screenshots["88"] = await shot(field, "88-share-lan.png");
  if (!/192\.168\.\d+\.\d+/.test(share.url + share.alt) || !share.copy.includes("复制")) {
    throw new Error("LAN card missing: " + JSON.stringify(share));
  }
  log("checklist 2 and 5 ok", JSON.stringify(share));

  await field.click('.side-nav .nav-item[data-pane="advanced"]');
  await sleep(150);
  const adv = await layout(field);
  result.checklist[6] = { visible: adv.visiblePanes, tokenInView: adv.tokenInView, firstViewHadToken: first.tokenInView };
  if (!adv.tokenInView) throw new Error("token field should appear only on advanced pane");
  if (first.tokenInView) throw new Error("token was on first screen");
  log("checklist 6 ok");

  await field.click('.side-nav .nav-item[data-pane="status"]');
  await sleep(150);
  await field.click("#demo-trial");
  const demoOk = await waitFor(async () => field.evaluate(() => {
    const fb = document.getElementById("live-feedback");
    const videos = Array.from(document.querySelectorAll("#preview-grid video"));
    const ready = videos.filter((v) => v.readyState >= 2 && v.videoWidth > 0);
    const labels = Array.from(document.querySelectorAll("#preview-grid .preview-meta strong")).map((el) => el.textContent);
    const onStatus = !document.getElementById("pane-status")?.hidden;
    const ok = onStatus && fb?.classList.contains("is-ok") && /已接入/.test(fb.textContent || "") && ready.length >= 3;
    if (!ok) return null;
    return { feedback: fb.textContent, ready: ready.length, labels, sizes: ready.map((v) => [v.videoWidth, v.videoHeight]), chrome: document.getElementById("chrome-status")?.textContent };
  }), 25000, "demo three previews");
  result.checklist[3] = demoOk;
  result.screenshots["85"] = await shot(field, "85-demo-success.png");
  const labelText = (demoOk.labels || []).join(" ");
  if (!/无人机\s*1/.test(labelText) || !/无人机\s*2/.test(labelText) || !/无人机\s*3/.test(labelText)) {
    throw new Error("demo labels missing: " + labelText);
  }
  log("checklist 3 ok", JSON.stringify(demoOk));

  await field.click('.side-nav .nav-item[data-pane="aircraft"]');
  await sleep(200);
  await field.click("#add-drone");
  await sleep(250);
  result.screenshots["86"] = await shot(field, "86-add-empty-drone.png");
  await field.click("#live-test");
  const emptyErr = await waitFor(async () => field.evaluate(() => {
    const fb = document.getElementById("live-aircraft-feedback");
    const t = fb?.textContent || "";
    const onAircraft = !document.getElementById("pane-aircraft")?.hidden;
    const bad = onAircraft && fb && !fb.hidden && fb.classList.contains("is-error") && /没有填写视频地址/.test(t);
    return bad ? { text: t, statusHidden: Boolean(document.getElementById("pane-status")?.hidden) } : null;
  }), 8000, "empty address error");
  result.checklist[4] = emptyErr;
  result.screenshots["87"] = await shot(field, "87-empty-address-error.png");
  log("checklist 4 ok", JSON.stringify(emptyErr));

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
    el.value = url;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, LAN);
  await page.click("#live-apply-ingest");
  const connected = await waitFor(async () => page.evaluate(() => {
    const tiles = Array.from(document.querySelectorAll("#live-monitor-grid .monitor-tile"));
    const ready = tiles.filter((t) => { const v = t.querySelector("video"); return v && v.readyState >= 2 && v.videoWidth > 0; });
    if (tiles.length < 3 || ready.length < 3) return null;
    return { tiles: tiles.length, ready: ready.length, labels: tiles.map((t) => t.querySelector(".monitor-cap")?.textContent || "") };
  }), 25000, "player tiles");
  result.screenshots["89"] = await shot(page, "89-player-connected.png");
  await page.click("#live-start-proj");
  await waitFor(async () => page.evaluate(() => window.__dvpLive?.projectionArmed ? true : null), 15000, "start proj");
  await page.evaluate(() => {
    const want = new Set(["ch1"]);
    for (const id of (window.__dvpLive?.watched || [])) {
      if (!want.has(id)) document.getElementById("monitor-tile-" + id)?.click();
    }
  });
  const one = await waitFor(async () => page.evaluate(() => {
    const w = [...(window.__dvpLive?.watched || [])].sort();
    return w.join() === "ch1" ? { watched: w, compact: document.getElementById("live-compact-status")?.textContent } : null;
  }), 8000, "select 1");
  await sleep(700);
  result.screenshots["90"] = await shot(page, "90-player-one-only.png");
  await page.evaluate(() => {
    const want = new Set(["ch1", "ch2"]);
    const have = new Set(window.__dvpLive?.watched || []);
    for (const id of have) if (!want.has(id)) document.getElementById("monitor-tile-" + id)?.click();
    for (const id of want) if (!have.has(id)) document.getElementById("monitor-tile-" + id)?.click();
  });
  await waitFor(async () => page.evaluate(() => [...(window.__dvpLive?.watched || [])].sort().join() === "ch1,ch2" ? true : null), 8000, "select 2");
  await sleep(700);
  await page.evaluate(() => {
    const have = new Set(window.__dvpLive?.watched || []);
    for (const id of ["ch1", "ch2", "ch3"]) if (!have.has(id)) document.getElementById("monitor-tile-" + id)?.click();
  });
  const all = await waitFor(async () => page.evaluate(() => {
    const w = [...(window.__dvpLive?.watched || [])];
    return w.length === 3 && window.__dvpLive?.projectionArmed ? { watched: w, compact: document.getElementById("live-compact-status")?.textContent, scene: window.__droneApp.fusionDiagnostics().sceneKind } : null;
  }), 8000, "select all");
  await sleep(700);
  result.screenshots["91"] = await shot(page, "91-player-all-three.png");
  result.checklist[7] = { connected, one, all };
  log("checklist 7 ok", JSON.stringify(result.checklist[7]));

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
      const dest = path.join(outDir, `99-nav-error-${i}.png`);
      await p.screenshot({ path: dest, fullPage: false });
      result.screenshots["error" + i] = dest;
      i += 1;
    }
  } catch { /* ignore */ }
} finally {
  fs.writeFileSync(path.join(outDir, "verify-nav-result.json"), JSON.stringify(result, null, 2));
  await browser.close();
}

if (!result.ok) {
  console.error("VERIFY_FAILED", result.error || result);
  process.exit(1);
}
console.log("VERIFY_OK");
