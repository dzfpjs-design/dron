import path from "node:path";
import fs from "node:fs";
import puppeteer from "puppeteer-core";

const outDir = path.resolve("mac/verify-live-output");
const PLAYER = "http://127.0.0.1:47371/?v=live-ingest-20261130";
const report = { player: PLAYER, logs: [] };
const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--use-angle=metal", "--enable-webgl", "--ignore-gpu-blocklist", "--mute-audio"],
});
const page = await browser.newPage();
page.setDefaultTimeout(30000);
page.on("console", (m) => { if (m.type() === "error") report.logs.push(m.text()); });
page.on("pageerror", (e) => report.logs.push(e.message));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  await page.goto(PLAYER, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => window.__droneApp, { timeout: 30000 });
  await page.evaluate(() => window.__droneApp.whenReady());
  await page.waitForSelector("#product-panel", { timeout: 15000 });
  await wait(1000);
  const s6a = await page.evaluate(() => {
    const aside = document.querySelector("aside");
    return {
      href: location.href,
      firstH2: aside?.querySelector("h2")?.textContent || "",
      headerText: document.getElementById("header-live")?.textContent || "",
      headerHref: document.getElementById("header-live")?.getAttribute("href") || "",
      openConfig: Boolean(document.getElementById("live-open-config")),
      openText: document.getElementById("live-open-config")?.textContent || "",
      openHref: document.getElementById("live-open-config")?.getAttribute("href") || "",
      hasSave: Boolean(document.getElementById("live-save-config")),
      hasTest: Boolean(document.getElementById("live-test")),
      hasSim: Boolean(document.getElementById("live-sim-start")),
      hasBaseUrl: Boolean(document.getElementById("ingest-base-url")),
      hasAdd: Boolean(document.getElementById("add-drone")),
      hasStartProj: Boolean(document.getElementById("live-start-proj")),
      js: [...document.scripts].map((s) => s.src).filter((u) => u.includes("/assets/index-")),
    };
  });
  await page.screenshot({ path: path.join(outDir, "46-player-first-screen.png") });
  await page.click("#mode-live");
  await page.waitForFunction(() => document.getElementById("product-live") && !document.getElementById("product-live").hidden);
  await wait(400);
  await page.screenshot({ path: path.join(outDir, "47-player-live-entry.png") });
  try {
    await page.waitForFunction(() => {
      const d = window.__droneApp?.fusionDiagnostics?.() || {};
      const live = window.__dvpLive || {};
      return live.airborne && d.projectionOn && d.finite;
    }, { timeout: 25000 });
  } catch { /* capture */ }
  await wait(800);
  const s6b = await page.evaluate(() => {
    const d = window.__droneApp?.fusionDiagnostics?.() || {};
    const live = window.__dvpLive || {};
    return {
      sceneKind: d.sceneKind,
      projectionOn: d.projectionOn,
      airborne: live.airborne,
      projectionArmed: live.projectionArmed,
      finite: d.finite,
      ingestBase: live.ingestBase,
      channels: live.channels,
      pose: d.pose,
    };
  });
  const canvas = await page.$("#view");
  if (canvas) await canvas.screenshot({ path: path.join(outDir, "48-player-canvas-projection.png") });
  await page.screenshot({ path: path.join(outDir, "48b-player-projected-page.png") });
  const noCompetingForm = !s6a.hasSave && !s6a.hasTest && !s6a.hasSim && !s6a.hasBaseUrl && !s6a.hasAdd;
  const hasEntry = (s6a.headerText.includes("打开拉流配置") || s6a.openText.includes("打开拉流配置"))
    && (s6a.headerHref.includes("47401") || s6a.openHref.includes("47401") || s6a.headerHref.includes("live-ingest"));
  report.item6 = {
    pass: noCompetingForm && hasEntry && s6a.href.includes("live-ingest-20261130")
      && s6b.sceneKind === "river-fusion" && s6b.projectionOn && s6b.airborne && s6b.finite,
    visible: { first: s6a, live: s6b },
  };
} catch (err) {
  report.error = err.message;
  report.stack = err.stack;
  try { await page.screenshot({ path: path.join(outDir, "99-player-entry-error.png") }); } catch { /* ignore */ }
} finally {
  fs.writeFileSync(path.join(outDir, "46-player-entry.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
console.log(JSON.stringify({ pass: report.item6?.pass, error: report.error || null, item6: report.item6, logs: report.logs.slice(0, 12) }, null, 2));
if (!report.item6?.pass) process.exit(1);
