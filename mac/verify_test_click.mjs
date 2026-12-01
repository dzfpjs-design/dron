import path from "node:path";
import fs from "node:fs";
import puppeteer from "puppeteer-core";

const outDir = "/Users/dzfpjs/Downloads/DroneVideoProjector-mac-fusion-osgb-nadir-20261125/mac/verify-live-output";
const PLAYER = "http://127.0.0.1:47371/?v=live-ingest-20261129";
const logs = [];
const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--use-angle=metal", "--enable-webgl", "--ignore-gpu-blocklist", "--mute-audio"],
});
const page = await browser.newPage();
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") logs.push([m.type(), m.text()]); });
page.on("pageerror", (e) => logs.push(["pageerror", e.message]));

function feedback() {
  return page.evaluate(() => {
    const el = document.getElementById("live-feedback");
    const st = document.getElementById("live-status");
    const box = (node) => {
      if (!node) return null;
      const b = node.getBoundingClientRect();
      return {
        inView: b.top < innerHeight && b.bottom > 0 && b.width > 0,
        top: Math.round(b.top),
        text: (node.textContent || "").trim(),
        className: node.className,
      };
    };
    const v1 = document.getElementById("live-preview-ch1");
    return {
      feedback: box(el),
      status: box(st),
      previewW: v1?.videoWidth || 0,
      live: window.__dvpLive || null,
    };
  });
}

await page.goto(PLAYER, { waitUntil: "networkidle0", timeout: 60000 });
await page.waitForFunction(() => window.__droneApp, { timeout: 30000 });
await page.evaluate(() => window.__droneApp.whenReady());
await page.click("#header-live");
await page.waitForFunction(() => document.getElementById("product-live") && !document.getElementById("product-live").hidden);

// --- empty test ---
await page.click("#live-test");
await page.waitForFunction(() => {
  const t = document.getElementById("live-feedback")?.textContent || "";
  return t.includes("测试失败") || t.includes("测试接入失败") || t.includes("测试未成功");
}, { timeout: 8000 });
const empty = await feedback();
console.log("EMPTY_TEST", JSON.stringify(empty, null, 2));
await page.screenshot({ path: path.join(outDir, "14-empty-test-visible-error.png") });
const fb = await page.$("#live-feedback");
if (fb) await fb.screenshot({ path: path.join(outDir, "14b-empty-test-feedback-crop.png") });

if (!empty.feedback?.inView || !/没有填写 RTSP/.test(empty.feedback.text)) {
  console.error("EMPTY_TEST_BAD", empty);
  await browser.close();
  process.exit(1);
}

// --- start simulator then test again for success ---
await page.click("#live-sim-start");
await page.waitForFunction(() => {
  const t = document.getElementById("live-feedback")?.textContent || "";
  return t.includes("已启动本地模拟") || t.includes("启动模拟流失败") || t.includes("接入成功");
}, { timeout: 20000 });
// wait for form RTSP to be filled and video
await page.waitForFunction(() => {
  const rtsp = document.querySelector('[data-f="rtspUrl"]')?.value || "";
  return rtsp.startsWith("rtsp://");
}, { timeout: 15000 });
// Click 测试接入 on the now-filled form
await page.click("#live-test");
await page.waitForFunction(() => {
  const t = document.getElementById("live-feedback")?.textContent || "";
  return t.includes("接入成功") || t.includes("测试未成功") || t.includes("测试接入失败");
}, { timeout: 20000 });
const success = await feedback();
console.log("SUCCESS_TEST", JSON.stringify({ text: success.feedback, previewW: success.previewW, live: success.live }, null, 2));
await page.screenshot({ path: path.join(outDir, "15-test-success-visible.png") });
if (fb) {
  const fb2 = await page.$("#live-feedback");
  if (fb2) await fb2.screenshot({ path: path.join(outDir, "15b-test-success-feedback-crop.png") });
}

fs.writeFileSync(path.join(outDir, "15-test-click-result.json"), JSON.stringify({ empty, success, logs }, null, 2));
await browser.close();

if (!success.feedback?.inView || !/接入成功/.test(success.feedback.text || "")) {
  console.error("SUCCESS_TEST_BAD", success);
  process.exit(1);
}
console.log("VERIFY_TEST_CLICK_OK");
