import path from "node:path";
import fs from "node:fs";
import puppeteer from "puppeteer-core";

const outDir = path.resolve("mac/verify-live-output");
const STANDALONE = "http://127.0.0.1:47401/";
const PLAYER = "http://127.0.0.1:47371/?v=live-ingest-20261130";
const report = { standalone: STANDALONE, player: PLAYER, items: {}, screenshots: {}, logs: [], startedAt: new Date().toISOString() };

const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  defaultViewport: { width: 1280, height: 900, deviceScaleFactor: 1 },
  args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--use-angle=metal", "--enable-webgl", "--ignore-gpu-blocklist", "--mute-audio"],
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (page, name) => {
  const file = path.join(outDir, name);
  await page.screenshot({ path: file, fullPage: true });
  report.screenshots[name] = file;
  return file;
};

try {
  const page = await browser.newPage();
  page.setDefaultTimeout(30000);
  page.on("console", (m) => { if (m.type() === "error") report.logs.push(["standalone", m.text()]); });
  page.on("pageerror", (e) => report.logs.push(["standalone-page", e.message]));

  // 1. Open standalone URL — not the 3D player
  await page.goto(STANDALONE, { waitUntil: "networkidle0", timeout: 30000 });
  await page.waitForSelector("#add-drone");
  const s1 = await page.evaluate(() => ({
    href: location.href,
    title: document.title,
    h1: document.querySelector("h1")?.textContent || "",
    hasAdd: Boolean(document.getElementById("add-drone")),
    addText: document.getElementById("add-drone")?.textContent || "",
    hasViewCanvas: Boolean(document.getElementById("view")),
    hasProductPanel: Boolean(document.getElementById("product-panel")),
    hasSave: Boolean(document.getElementById("live-save-config")),
    hasTest: Boolean(document.getElementById("live-test")),
    hasSim: Boolean(document.getElementById("live-sim-start")),
    droneCount: document.querySelectorAll(".drone-card").length,
  }));
  await shot(page, "40-standalone-page.png");
  report.items[1] = {
    pass: s1.title === "拉流配置" && s1.h1 === "拉流配置" && s1.hasAdd && s1.addText.includes("添加无人机")
      && !s1.hasViewCanvas && !s1.hasProductPanel && s1.hasSave && s1.hasTest && s1.hasSim
      && s1.href.startsWith("http://127.0.0.1:47401"),
    visible: s1,
  };

  // 2. Add / remove / add third
  const before = await page.$$eval(".drone-card", (els) => els.map((e) => e.dataset.id));
  await page.click("#add-drone");
  await wait(200);
  await page.click("#add-drone");
  await wait(200);
  const afterAdd = await page.$$eval(".drone-card", (els) => els.map((el) => ({
    id: el.dataset.id,
    name: el.querySelector('[data-f="name"]')?.value,
  })));
  // delete the last one, then add again so we still end with 3+
  const countAfterTwoAdds = afterAdd.length;
  await page.click(".drone-card:last-of-type [data-action=remove]");
  await wait(200);
  const afterDel = await page.$$eval(".drone-card", (els) => els.map((e) => e.dataset.id));
  await page.click("#add-drone");
  await wait(200);
  const afterReadd = await page.$$eval(".drone-card", (els) => els.map((el) => ({
    id: el.dataset.id,
    name: el.querySelector('[data-f="name"]')?.value,
  })));
  await page.evaluate(() => document.getElementById("add-drone")?.scrollIntoView({ block: "start" }));
  await wait(150);
  await shot(page, "41-three-drones.png");
  const third = afterReadd[2];
  report.items[2] = {
    pass: countAfterTwoAdds >= 3 && afterDel.length === countAfterTwoAdds - 1 && afterReadd.length >= 3 && Boolean(third),
    visible: { before, afterAdd, afterDel, afterReadd, countAfterTwoAdds },
  };

  // 3. Empty RTSP test
  await page.evaluate(() => {
    document.querySelectorAll('[data-f="rtspUrl"]').forEach((el) => { el.value = ""; });
  });
  await page.evaluate(() => document.getElementById("live-test")?.scrollIntoView({ block: "center" }));
  await page.click("#live-test");
  await page.waitForFunction(() => /测试失败/.test(document.getElementById("live-feedback")?.textContent || ""), { timeout: 8000 });
  const s3 = await page.evaluate(() => {
    const el = document.getElementById("live-feedback");
    const b = el.getBoundingClientRect();
    return {
      text: el.textContent.trim(),
      className: el.className,
      inView: b.top < innerHeight && b.bottom > 0 && b.width > 0,
      top: Math.round(b.top),
    };
  });
  await shot(page, "42-empty-test-error.png");
  const fb = await page.$("#live-feedback");
  if (fb) await fb.screenshot({ path: path.join(outDir, "42b-empty-test-crop.png") });
  report.screenshots["42b-empty-test-crop.png"] = path.join(outDir, "42b-empty-test-crop.png");
  report.items[3] = {
    pass: s3.inView && s3.className.includes("is-error") && /没有填写 RTSP|启动本地模拟流/.test(s3.text),
    visible: s3,
  };

  // 4. Start simulator then test
  await page.click("#live-sim-start");
  await page.waitForFunction(() => {
    const t = document.getElementById("live-feedback")?.textContent || "";
    const rtsp = [...document.querySelectorAll('[data-f="rtspUrl"]')].map((e) => e.value);
    return rtsp.some((u) => u.includes("8554/ch1")) || /启动模拟流失败/.test(t);
  }, { timeout: 20000 });
  await wait(400);
  const s4a = await page.evaluate(() => ({
    rtsps: [...document.querySelectorAll('[data-f="rtspUrl"]')].map((e) => e.value),
    ids: [...document.querySelectorAll(".drone-card")].map((e) => e.dataset.id),
    feedback: document.getElementById("live-feedback")?.textContent.trim() || "",
    feedbackClass: document.getElementById("live-feedback")?.className || "",
  }));
  await shot(page, "43-simulator-started.png");
  await page.click("#live-test");
  await page.waitForFunction(() => /接入成功|测试未成功|测试接入失败/.test(document.getElementById("live-feedback")?.textContent || ""), { timeout: 25000 });
  await wait(600);
  const s4b = await page.evaluate(() => {
    const el = document.getElementById("live-feedback");
    const b = el.getBoundingClientRect();
    const previews = [...document.querySelectorAll("video.live-preview")].map((v) => ({ id: v.id, w: v.videoWidth, h: v.videoHeight, ready: v.readyState }));
    return {
      text: el.textContent.trim(),
      className: el.className,
      inView: b.top < innerHeight && b.bottom > 0,
      previews,
    };
  });
  const api = await page.evaluate(async () => {
    const res = await fetch("/api/ingest/status");
    return res.json();
  });
  await page.evaluate(() => document.getElementById("live-feedback")?.scrollIntoView({ block: "center" }));
  await wait(150);
  await shot(page, "44-test-success.png");
  const fb4 = await page.$("#live-feedback");
  if (fb4) await fb4.screenshot({ path: path.join(outDir, "44b-test-success-crop.png") });
  report.screenshots["44b-test-success-crop.png"] = path.join(outDir, "44b-test-success-crop.png");
  const readyCh = (api.channels || []).filter((c) => c.videoReady);
  const telemCh = (api.channels || []).filter((c) => (c.packets || 0) > 0);
  report.items[4] = {
    pass: s4a.rtsps.includes("rtsp://127.0.0.1:8554/ch1")
      && s4a.rtsps.includes("rtsp://127.0.0.1:8554/ch2")
      && s4b.inView && /接入成功/.test(s4b.text)
      && readyCh.length >= 2 && telemCh.length >= 1
      && s4a.ids.length >= 3,
    visible: { sim: s4a, test: s4b, apiChannels: (api.channels || []).map((c) => ({ id: c.id, status: c.status, videoReady: c.videoReady, packets: c.packets })) },
  };

  // 5. Save config
  await page.click("#live-save-config");
  await page.waitForFunction(() => /配置已保存|保存失败/.test(document.getElementById("live-feedback")?.textContent || ""), { timeout: 8000 });
  const s5 = await page.evaluate(() => {
    const el = document.getElementById("live-feedback");
    const b = el.getBoundingClientRect();
    return { text: el.textContent.trim(), className: el.className, inView: b.top < innerHeight && b.bottom > 0, n: document.querySelectorAll(".drone-card").length };
  });
  await shot(page, "45-save-config.png");
  report.items[5] = { pass: s5.inView && /配置已保存/.test(s5.text), visible: s5 };

  // 6. Player: no competing form, clear entry, projection works
  const playerPage = await browser.newPage();
  playerPage.setDefaultTimeout(30000);
  playerPage.on("console", (m) => { if (m.type() === "error") report.logs.push(["player", m.text()]); });
  playerPage.on("pageerror", (e) => report.logs.push(["player-page", e.message]));
  await playerPage.goto(PLAYER, { waitUntil: "networkidle0", timeout: 60000 });
  await playerPage.waitForFunction(() => window.__droneApp, { timeout: 30000 });
  await playerPage.evaluate(() => window.__droneApp.whenReady());
  await playerPage.waitForSelector("#product-panel", { timeout: 15000 });
  await wait(800);
  const s6a = await playerPage.evaluate(() => {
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
  await shot(playerPage, "46-player-first-screen.png");
  // switch to live tab to show slim status
  await playerPage.click("#mode-live");
  await playerPage.waitForFunction(() => document.getElementById("product-live") && !document.getElementById("product-live").hidden);
  await wait(300);
  await shot(playerPage, "47-player-live-entry.png");

  // wait for projection if sim already running
  try {
    await playerPage.waitForFunction(() => {
      const d = window.__droneApp?.fusionDiagnostics?.() || {};
      const live = window.__dvpLive || {};
      return live.airborne && d.projectionOn && d.finite;
    }, { timeout: 25000 });
  } catch { /* capture whatever */ }
  await wait(800);
  const s6b = await playerPage.evaluate(() => {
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
  const canvas = await playerPage.$("#view");
  if (canvas) await canvas.screenshot({ path: path.join(outDir, "48-player-canvas-projection.png") });
  report.screenshots["48-player-canvas-projection.png"] = path.join(outDir, "48-player-canvas-projection.png");
  await shot(playerPage, "48b-player-projected-page.png");
  const noCompetingForm = !s6a.hasSave && !s6a.hasTest && !s6a.hasSim && !s6a.hasBaseUrl && !s6a.hasAdd;
  const hasEntry = (s6a.headerText.includes("打开拉流配置") || s6a.openText.includes("打开拉流配置"))
    && (s6a.headerHref.includes("47401") || s6a.openHref.includes("47401") || s6a.headerHref.includes("live-ingest"));
  report.items[6] = {
    pass: noCompetingForm && hasEntry && s6a.href.includes("live-ingest-20261130")
      && s6b.sceneKind === "river-fusion" && s6b.projectionOn && s6b.airborne && s6b.finite,
    visible: { first: s6a, live: s6b },
  };

  await playerPage.close();
  await page.close();
} catch (err) {
  report.error = err.message;
  report.stack = err.stack;
  try {
    const pages = await browser.pages();
    const last = pages[pages.length - 1];
    if (last) await last.screenshot({ path: path.join(outDir, "99-standalone-error.png"), fullPage: true });
  } catch { /* ignore */ }
} finally {
  report.endedAt = new Date().toISOString();
  report.allPassed = Object.keys(report.items).length === 6 && Object.values(report.items).every((i) => i.pass) && !report.error;
  fs.writeFileSync(path.join(outDir, "40-accept-standalone.json"), JSON.stringify(report, null, 2));
  await browser.close();
}

console.log(JSON.stringify({
  allPassed: report.allPassed,
  error: report.error || null,
  items: Object.fromEntries(Object.entries(report.items).map(([k, v]) => [k, { pass: v.pass }])),
}, null, 2));
if (!report.allPassed) process.exit(1);
