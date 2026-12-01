import path from "node:path";
import puppeteer from "puppeteer-core";

const outDir = "/Users/dzfpjs/Downloads/DroneVideoProjector-mac-fusion-osgb-nadir-20261125/mac/verify-live-output";
const URL = process.env.DVP_PLAYER_URL || "http://127.0.0.1:47371/?v=live-ingest-20261129";
const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--use-angle=metal", "--enable-webgl", "--ignore-gpu-blocklist", "--mute-audio"],
});
const page = await browser.newPage();
page.setDefaultTimeout(60000);
await page.goto(URL, { waitUntil: "networkidle0", timeout: 60000 });
await page.waitForFunction(() => window.__droneApp, { timeout: 30000 });
await page.evaluate(() => window.__droneApp.whenReady());
await page.waitForSelector("#product-panel", { timeout: 15000 });

const before = await page.evaluate(() => {
  const aside = document.querySelector("aside");
  const panel = document.getElementById("product-panel");
  const live = document.getElementById("product-live");
  const r = panel?.getBoundingClientRect();
  return {
    href: location.href,
    hasHeader: Boolean(document.getElementById("header-live")),
    headerText: document.getElementById("header-live")?.textContent,
    panelTop: r ? Math.round(r.top) : null,
    panelVisible: r ? r.top < window.innerHeight && r.bottom > 0 : false,
    liveHidden: live?.hidden ?? null,
    hint: document.getElementById("live-entry-hint")?.textContent || "",
    firstH2: aside?.querySelector("h2")?.textContent || "",
    ingestInput: Boolean(document.getElementById("ingest-base-url")),
    simBtn: Boolean(document.getElementById("live-sim-start")),
  };
});
console.log("BEFORE_CLICK", JSON.stringify(before, null, 2));
await page.screenshot({ path: path.join(outDir, "07-default-47371-sidebar-top.png") });

await page.click("#header-live");
await page.waitForFunction(() => {
  const live = document.getElementById("product-live");
  return live && !live.hidden;
}, { timeout: 5000 });
await new Promise((r) => setTimeout(r, 400));

const after = await page.evaluate(() => {
  const live = document.getElementById("product-live");
  const r = live?.getBoundingClientRect();
  const vis = (id) => {
    const el = document.getElementById(id);
    if (!el) return false;
    const b = el.getBoundingClientRect();
    return b.top < window.innerHeight && b.bottom > 0 && b.width > 0;
  };
  return {
    liveHidden: live?.hidden ?? null,
    liveTop: r ? Math.round(r.top) : null,
    liveVisible: r ? r.top < window.innerHeight && r.bottom > 0 : false,
    visible: {
      ingestBase: vis("ingest-base-url"),
      save: vis("live-save-config"),
      test: vis("live-test"),
      simStart: vis("live-sim-start"),
      simStop: vis("live-sim-stop"),
      channels: vis("live-channels"),
    },
    basePlaceholder: document.getElementById("ingest-base-url")?.getAttribute("placeholder"),
    modeLiveActive: document.getElementById("mode-live")?.classList.contains("active"),
  };
});
console.log("AFTER_CLICK", JSON.stringify(after, null, 2));
await page.screenshot({ path: path.join(outDir, "08-default-47371-live-config.png") });
const liveEl = await page.$("#product-live");
if (liveEl) await liveEl.screenshot({ path: path.join(outDir, "09-default-47371-live-panel.png") });
const panel = await page.$("#product-panel");
if (panel) await panel.screenshot({ path: path.join(outDir, "10-default-47371-product-panel.png") });
await browser.close();

if (!after.liveVisible || !after.visible.ingestBase || !after.visible.simStart || !after.visible.save) {
  console.error("UI_NOT_FULLY_VISIBLE", after);
  process.exit(1);
}
console.log("VERIFY_DEFAULT_UI_OK");
