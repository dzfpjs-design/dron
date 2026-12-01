import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "verify-live-output");
const PLAYER = "http://127.0.0.1:47371/?v=live-ops-20261130";
const LAN = "http://192.168.0.101:47401";
const INGEST = "http://127.0.0.1:47401";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await fn(); last = v; if (v) return v; } catch (err) { last = String(err?.message || err); }
    await sleep(250);
  }
  throw new Error(`${label} timed out; last=${JSON.stringify(last)}`);
}
async function shot(page, name, sel) {
  const dest = path.join(outDir, name);
  if (sel) {
    const el = await page.$(sel);
    if (el) { await el.screenshot({ path: dest }); return dest; }
  }
  await page.screenshot({ path: dest, fullPage: true });
  return dest;
}

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: ["--no-sandbox","--disable-dev-shm-usage","--autoplay-policy=no-user-gesture-required","--use-angle=metal","--enable-webgl","--ignore-gpu-blocklist","--mute-audio","--user-data-dir=/tmp/dvp-verify-chrome-t58u-b"],
});
const result = { ok: false };
try {
  const page = await browser.newPage();
  await page.setCacheEnabled(false);
  page.setDefaultTimeout(60000);
  await page.goto(PLAYER, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => window.__droneApp, { timeout: 30000 });
  await page.evaluate(() => window.__droneApp.whenReady());
  await waitFor(async () => page.evaluate(() => {
    const d = window.__droneApp.fusionDiagnostics();
    return d && d.sceneKind && d.bbox ? d : null;
  }), 45000, "scene");
  await shot(page, "65-player-first-screen.png");

  await page.evaluate((url) => {
    const el = document.getElementById("ingest-base-url");
    el.value = url;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, LAN);
  await page.click("#live-apply-ingest");
  await waitFor(async () => page.evaluate(() => {
    const tiles = document.querySelectorAll("#live-monitor-grid .monitor-tile");
    const ready = Array.from(tiles).filter((t) => { const v = t.querySelector("video"); return v && v.videoWidth > 0; });
    const overlay = Array.from(document.querySelectorAll("#stage video")).filter((v) => {
      const r = v.getBoundingClientRect();
      return r.height > 80 && r.width > 80 && !v.closest("#live-monitor");
    });
    return (tiles.length >= 3 && ready.length >= 3) ? { ready: ready.length, stray: overlay.length } : null;
  }), 25000, "three tiles");
  await sleep(600);
  const strayAfterConnect = await page.evaluate(() => Array.from(document.querySelectorAll("#stage video")).filter((v) => {
    const r = v.getBoundingClientRect();
    return r.height > 80 && r.width > 80 && !v.closest("#live-monitor");
  }).map((v) => ({ id: v.id, w: v.getBoundingClientRect().width, h: v.getBoundingClientRect().height })));
  result.strayVideos = strayAfterConnect;
  await shot(page, "66-player-connected-three.png");

  await page.click("#live-start-proj");
  await waitFor(async () => page.evaluate(() => window.__dvpLive?.projectionArmed && window.__droneApp.fusionDiagnostics().projectionOn ? true : null), 15000, "proj");

  async function selectOnly(ids) {
    await page.evaluate((want) => {
      const have = new Set(window.__dvpLive?.watched || []);
      const need = new Set(want);
      for (const id of [...have].filter((x) => !need.has(x))) document.getElementById("monitor-tile-" + id)?.click();
      for (const id of want.filter((x) => !have.has(x))) document.getElementById("monitor-tile-" + id)?.click();
    }, ids);
    await waitFor(async () => page.evaluate((want) => {
      const watched = [...(window.__dvpLive?.watched || [])].sort();
      return watched.join() === [...want].sort().join() ? watched : null;
    }, ids), 8000, "sel " + ids.join());
    await sleep(800);
  }
  await selectOnly(["ch1"]);
  await shot(page, "67-player-one-only.png");
  await shot(page, "68-canvas-one-only.png", "#view");
  await selectOnly(["ch1","ch2"]);
  await shot(page, "69-player-two-only.png");
  await shot(page, "70-canvas-two-only.png", "#view");
  await selectOnly(["ch1","ch2","ch3"]);
  await shot(page, "71-player-all-three.png");
  await shot(page, "72-canvas-all-three.png", "#view");

  await page.click("#live-stop-proj");
  await waitFor(async () => page.evaluate(() => window.__dvpLive?.projectionArmed ? null : true), 8000, "stop");
  await shot(page, "73-player-stop-projection.png");
  await page.click("#live-start-proj");
  await waitFor(async () => page.evaluate(() => window.__dvpLive?.projectionArmed ? true : null), 8000, "start");
  await shot(page, "74-player-start-projection.png");
  await page.click("#live-disconnect");
  await waitFor(async () => page.evaluate(() => /已断开/.test(document.getElementById("live-feedback")?.textContent || "") ? true : null), 8000, "disc");
  await shot(page, "75-player-disconnected.png");
  result.ok = strayAfterConnect.length === 0;
  if (!result.ok) result.error = "stray stage videos: " + JSON.stringify(strayAfterConnect);
  else result.ok = true;
} catch (err) {
  result.error = err.message;
  try { await (await browser.pages()).at(-1)?.screenshot({ path: path.join(outDir, "99-ops-error-player.png"), fullPage: true }); } catch {}
} finally {
  fs.writeFileSync(path.join(outDir, "verify-ops-player-fix.json"), JSON.stringify(result, null, 2));
  await browser.close();
}
if (!result.ok) { console.error("FAIL", result); process.exit(1); }
console.log("PLAYER_RESHOT_OK", JSON.stringify(result));
