import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "verify-live-output");
fs.mkdirSync(outDir, { recursive: true });

const PLAYER = process.env.DVP_PLAYER_URL || "http://127.0.0.1:47381/?v=live-ingest-20261129";
const INGEST = process.env.DVP_INGEST_URL || "http://127.0.0.1:47401";
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}`;
  console.log(line);
  fs.appendFileSync(path.join(outDir, "verify.log"), line + "\n");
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
      last = String(err);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms; last=${JSON.stringify(last)}`);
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
  ],
});

const page = await browser.newPage();
page.setDefaultTimeout(60000);
page.on("console", (msg) => log("console", msg.type(), msg.text()));
page.on("pageerror", (err) => log("pageerror", err.message));

const result = {
  ok: false,
  player: PLAYER,
  ingest: INGEST,
  sceneKind: null,
  before: null,
  after: null,
  screenshots: {},
  note: "本地模拟链路，不是真实华测遥控器。",
};

try {
  log("open", PLAYER);
  await page.goto(PLAYER, { waitUntil: "networkidle0", timeout: 60000 });
  await page.waitForFunction(() => window.__droneApp, { timeout: 30000 });
  await page.evaluate(() => window.__droneApp.whenReady());
  const scene = await waitFor(async () => {
    return page.evaluate(() => {
      const d = window.__droneApp.fusionDiagnostics();
      return d && d.sceneKind === "river-fusion" && d.bbox ? d : null;
    });
  }, 40000, "OSGB scene");
  result.sceneKind = scene.sceneKind;
  log("scene ready", scene.sceneKind, "bbox", JSON.stringify(scene.bbox));

  await page.click("#mode-live");
  await page.waitForSelector("#product-live", { visible: true });
  await page.evaluate((url) => {
    const el = document.getElementById("ingest-base-url");
    el.value = url;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, INGEST);

  const tClick = Date.now();
  await page.click("#live-sim-start");
  log("clicked live-sim-start");

  const before = await waitFor(async () => {
    return page.evaluate(() => {
      const live = window.__dvpLive;
      const diag = window.__droneApp.fusionDiagnostics();
      const preview = document.getElementById("live-preview-ch1");
      const params = document.getElementById("live-params-ch1")?.textContent || "";
      if (!live || !live.channels || !live.channels.length) return null;
      const ch1 = live.channels.find((c) => c.id === "ch1") || live.channels[0];
      const videoOk = ch1.previewReady || (preview && preview.readyState >= 2 && preview.videoWidth > 0);
      const paramsOk = /位置|地速|内参/.test(params);
      if (!videoOk || !paramsOk) {
        return null;
      }
      return {
        live,
        projectionOn: diag.projectionOn,
        pose: diag.pose,
        finite: diag.finite,
        previewWidth: preview?.videoWidth || ch1.previewWidth,
        previewHeight: preview?.videoHeight || 0,
        params: params.slice(0, 800),
        status: document.getElementById("live-status")?.textContent || "",
      };
    });
  }, 25000, "video+params after connect");
  result.before = {
    elapsedMs: Date.now() - tClick,
    projectionOn: before.projectionOn,
    airborne: before.live.airborne,
    previewWidth: before.previewWidth,
    previewHeight: before.previewHeight,
    finitePose: before.finite,
    pose: before.pose,
    params: before.params,
    channels: before.live.channels,
  };
  const shot1 = path.join(outDir, "01-connected-preview-params.png");
  await page.screenshot({ path: shot1, fullPage: true });
  result.screenshots.connected = shot1;
  log("screenshot1", shot1, "proj", before.projectionOn, "air", before.live.airborne, "size", before.previewWidth);

  const after = await waitFor(async () => {
    return page.evaluate(() => {
      const live = window.__dvpLive;
      const diag = window.__droneApp.fusionDiagnostics();
      if (!live || !live.airborne || !live.projectionArmed || !diag.projectionOn) return null;
      if (!diag.finite) return null;
      return {
        live,
        projectionOn: diag.projectionOn,
        pose: diag.pose,
        finite: diag.finite,
        params: document.getElementById("live-params-ch1")?.textContent || "",
        params2: document.getElementById("live-params-ch2")?.textContent || "",
        status: document.getElementById("live-status")?.textContent || "",
        canvas: document.getElementById("view") instanceof HTMLCanvasElement
          ? { w: document.getElementById("view").width, h: document.getElementById("view").height }
          : null,
      };
    });
  }, 20000, "takeoff auto projection");
  // give a couple frames for the projection to draw
  await new Promise((r) => setTimeout(r, 800));
  const shot2 = path.join(outDir, "02-takeoff-projected-on-osgb.png");
  await page.screenshot({ path: shot2, fullPage: true });
  // also crop-ish: canvas only
  const shotCanvas = path.join(outDir, "03-canvas-projection.png");
  const canvas = await page.$("#view");
  if (canvas) await canvas.screenshot({ path: shotCanvas });
  const shotAside = path.join(outDir, "04-sidebar-live-params.png");
  const aside = await page.$("aside");
  if (aside) await aside.screenshot({ path: shotAside });
  result.after = {
    elapsedMs: Date.now() - tClick,
    projectionOn: after.projectionOn,
    airborne: after.live.airborne,
    projectionArmed: after.live.projectionArmed,
    pose: after.pose,
    finitePose: after.finite,
    params: after.params,
    params2: after.params2,
    channels: after.live.channels,
  };
  result.screenshots.projected = shot2;
  result.screenshots.canvas = shotCanvas;
  result.screenshots.sidebar = shotAside;
  result.ok = Boolean(
    result.before.previewWidth > 0
    && result.before.finitePose
    && result.after.projectionOn
    && result.after.airborne
    && result.after.finitePose,
  );
  log("screenshot2", shot2, "ok", result.ok);
} catch (err) {
  result.error = err.message;
  log("ERROR", err.stack || err.message);
  try {
    await page.screenshot({ path: path.join(outDir, "99-error.png"), fullPage: true });
    result.screenshots.error = path.join(outDir, "99-error.png");
  } catch {
    /* ignore */
  }
} finally {
  fs.writeFileSync(path.join(outDir, "verify-result.json"), JSON.stringify(result, null, 2));
  await browser.close();
}

if (!result.ok) {
  console.error("VERIFY_FAILED", result.error || result);
  process.exit(1);
}
console.log("VERIFY_OK");
