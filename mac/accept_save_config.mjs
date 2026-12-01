import path from "node:path";
import fs from "node:fs";
import puppeteer from "puppeteer-core";

const outDir = "/Users/dzfpjs/Downloads/DroneVideoProjector-mac-fusion-osgb-nadir-20261125/mac/verify-live-output";
const PLAYER = "http://127.0.0.1:47371/?v=live-ingest-20261129";
const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--use-angle=metal", "--enable-webgl", "--ignore-gpu-blocklist", "--mute-audio"],
});
const page = await browser.newPage();
const logs = [];
page.on("console", (m) => { if (m.type() === "error") logs.push(m.text()); });
page.on("pageerror", (e) => logs.push(e.message));
page.on("response", (r) => {
  if (r.url().includes("/api/ingest/config")) logs.push(`RESP ${r.request().method()} ${r.url()} ${r.status()}`);
});
await page.goto(PLAYER, { waitUntil: "networkidle0", timeout: 60000 });
await page.waitForFunction(() => window.__droneApp);
await page.evaluate(() => window.__droneApp.whenReady());
await page.click("#header-live");
await page.waitForFunction(() => document.getElementById("product-live") && !document.getElementById("product-live").hidden);
// Ensure we save the working simulator channels if the form is empty
const rtsp = await page.$eval('[data-f="rtspUrl"]', (el) => el.value);
if (!rtsp.includes("8554")) {
  await page.click("#live-sim-start");
  await page.waitForFunction(() => (document.querySelector('[data-f="rtspUrl"]')?.value || "").includes("8554/ch1"), { timeout: 20000 });
}
await page.evaluate((s) => document.querySelector(s)?.scrollIntoView({ block: "center" }), "#live-save-config");
await page.click("#live-save-config");
await page.waitForFunction(() => {
  const t = document.getElementById("live-feedback")?.textContent || "";
  return /配置已保存|保存失败/.test(t);
}, { timeout: 8000 });
const s = await page.evaluate(() => {
  const el = document.getElementById("live-feedback");
  const b = el.getBoundingClientRect();
  return {
    text: el.textContent.trim(),
    className: el.className,
    inView: b.top < innerHeight && b.bottom > 0,
    rtsps: [...document.querySelectorAll('[data-f="rtspUrl"]')].map((e) => e.value),
  };
});
await page.screenshot({ path: path.join(outDir, "31-save-config-ok.png") });
const fb = await page.$("#live-feedback");
if (fb) await fb.screenshot({ path: path.join(outDir, "31b-save-config-feedback-crop.png") });
fs.writeFileSync(path.join(outDir, "31-save-config.json"), JSON.stringify({ s, logs }, null, 2));
console.log(JSON.stringify({ s, logs }, null, 2));
await browser.close();
if (!(s.inView && /配置已保存/.test(s.text))) process.exit(1);
console.log("SAVE_OK");
