import path from "node:path";
import fs from "node:fs";
import puppeteer from "puppeteer-core";

const outDir = path.join(path.dirname(new URL(import.meta.url).pathname), "verify-live-output");
const PLAYER = "http://127.0.0.1:47371/?v=live-ingest-20261129";
const logs = [];
const net = [];
const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--use-angle=metal", "--enable-webgl", "--ignore-gpu-blocklist", "--mute-audio"],
});
const page = await browser.newPage();
page.on("console", (m) => logs.push(["console", m.type(), m.text()]));
page.on("pageerror", (e) => logs.push(["pageerror", e.message]));
page.on("requestfailed", (r) => net.push({ failed: true, url: r.url(), err: r.failure()?.errorText }));
page.on("response", (r) => {
  if (r.url().includes("/api/") || r.status() >= 400) net.push({ status: r.status(), url: r.url() });
});
await page.goto(PLAYER, { waitUntil: "networkidle0", timeout: 60000 });
await page.waitForFunction(() => window.__droneApp, { timeout: 30000 });
await page.evaluate(() => window.__droneApp.whenReady());
await page.click("#header-live");
await page.waitForFunction(() => document.getElementById("product-live") && !document.getElementById("product-live").hidden);
await new Promise((r) => setTimeout(r, 300));
const before = await page.evaluate(() => {
  const st = document.getElementById("live-status");
  const btn = document.getElementById("live-test");
  const vis = (el) => {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { top: Math.round(b.top), bottom: Math.round(b.bottom), inView: b.top < innerHeight && b.bottom > 0 && b.width > 0, text: (el.textContent || "").slice(0, 300) };
  };
  return {
    href: location.href,
    btn: vis(btn),
    status: vis(st),
    rtsp: document.querySelector('[data-f="rtspUrl"]')?.value ?? null,
    base: document.getElementById("ingest-base-url")?.value ?? null,
  };
});
console.log("BEFORE", JSON.stringify(before, null, 2));
await page.screenshot({ path: path.join(outDir, "11-before-test-click.png") });
await page.click("#live-test");
await new Promise((r) => setTimeout(r, 1500));
const after = await page.evaluate(() => {
  const st = document.getElementById("live-status");
  const vis = (el) => {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { top: Math.round(b.top), bottom: Math.round(b.bottom), inView: b.top < innerHeight && b.bottom > 0 && b.width > 0, text: (el.textContent || "").slice(0, 800) };
  };
  return {
    status: vis(st),
    overlay: document.getElementById("overlay-note")?.textContent || "",
    overlayHidden: document.getElementById("overlay-note")?.hidden,
  };
});
console.log("AFTER", JSON.stringify(after, null, 2));
await page.screenshot({ path: path.join(outDir, "12-after-test-click-no-scroll.png") });
// scroll to status
await page.evaluate(() => document.getElementById("live-status")?.scrollIntoView({ block: "center" }));
await new Promise((r) => setTimeout(r, 200));
await page.screenshot({ path: path.join(outDir, "13-after-test-click-scrolled-status.png") });
fs.writeFileSync(path.join(outDir, "11-test-click-repro.json"), JSON.stringify({ before, after, logs, net }, null, 2));
console.log("LOGS", JSON.stringify(logs, null, 2));
console.log("NET", JSON.stringify(net, null, 2));
await browser.close();
