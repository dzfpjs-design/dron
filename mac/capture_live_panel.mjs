import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";

const outDir = "/Users/dzfpjs/Downloads/DroneVideoProjector-mac-fusion-osgb-nadir-20261125/mac/verify-live-output";
const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: ["--no-sandbox","--autoplay-policy=no-user-gesture-required","--use-angle=metal","--enable-webgl","--ignore-gpu-blocklist","--mute-audio"],
});
const page = await browser.newPage();
page.on("console", (m) => {
  if (m.type() === "error") console.log("console", m.text());
});
await page.goto("http://127.0.0.1:47381/?v=live-panel-shot", { waitUntil: "networkidle0", timeout: 60000 });
await page.waitForFunction(() => window.__droneApp, { timeout: 30000 });
await page.evaluate(() => window.__droneApp.whenReady());
await page.waitForFunction(() => window.__droneApp.fusionDiagnostics()?.sceneKind === "river-fusion", { timeout: 40000 });
await page.click("#mode-live");
await page.waitForSelector("#product-live", { visible: true });
await page.evaluate(() => { document.getElementById("ingest-base-url").value = "http://127.0.0.1:47401"; });
await page.click("#live-sim-start");
const t0 = Date.now();
await page.waitForFunction(() => {
  const live = window.__dvpLive;
  const p = document.getElementById("live-params-ch1")?.textContent || "";
  const v = document.getElementById("live-preview-ch1");
  return live && /位置/.test(p) && v && v.videoWidth >= 320 && (live.airborne ? live.projectionArmed : true);
}, { timeout: 30000 });
// wait until airborne+projected so the panel shows takeoff text too
await page.waitForFunction(() => window.__dvpLive?.airborne && window.__dvpLive?.projectionArmed, { timeout: 20000 });
await new Promise((r) => setTimeout(r, 500));
await page.evaluate(() => {
  const aside = document.querySelector("aside");
  const live = document.getElementById("product-live");
  if (aside && live) aside.scrollTop = Math.max(0, live.offsetTop - 12);
});
await new Promise((r) => setTimeout(r, 300));
await page.screenshot({ path: path.join(outDir, "05-page-live-panel.png") });
const liveEl = await page.$("#product-live");
if (liveEl) await liveEl.screenshot({ path: path.join(outDir, "06-live-panel.png") });
console.log("elapsed", Date.now()-t0, "wrote 05 and 06");
await browser.close();
