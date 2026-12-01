import path from "node:path";
import fs from "node:fs";
import puppeteer from "puppeteer-core";

const outDir = path.resolve("mac/verify-live-output");
const LAN = "http://192.168.0.101:47401/";
const PLAYER = "http://127.0.0.1:47371/?v=live-ingest-20261130b&ingest=http://192.168.0.101:47401";
const report = { lan: LAN, player: PLAYER, items: {}, screenshots: {}, logs: [], startedAt: new Date().toISOString() };

const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--use-angle=metal", "--enable-webgl", "--ignore-gpu-blocklist", "--mute-audio"],
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (page, name, fullPage = false) => {
  const file = path.join(outDir, name);
  await page.screenshot({ path: file, fullPage });
  report.screenshots[name] = file;
  return file;
};

try {
  const page = await browser.newPage();
  page.setDefaultTimeout(30000);
  page.on("console", (m) => { if (m.type() === "error") report.logs.push(["cfg", m.text()]); });
  page.on("pageerror", (e) => report.logs.push(["cfg-page", e.message]));

  // 1. LAN standalone page shows URLs, not 3D player
  await page.goto(LAN, { waitUntil: "networkidle0", timeout: 30000 });
  await page.waitForSelector("#add-drone");
  await page.waitForFunction(() => /192\.168\.0\./.test(document.getElementById("listen-urls")?.innerText || ""), { timeout: 8000 });
  const s1 = await page.evaluate(() => ({
    href: location.href,
    title: document.title,
    hasCanvas: Boolean(document.getElementById("view")),
    listen: document.getElementById("listen-urls")?.innerText || "",
    hasAdd: Boolean(document.getElementById("add-drone")),
  }));
  await shot(page, "50-lan-config-page.png", true);
  const box = await page.$("#listen-urls");
  if (box) await box.screenshot({ path: path.join(outDir, "50b-listen-urls.png") });
  report.screenshots["50b-listen-urls.png"] = path.join(outDir, "50b-listen-urls.png");
  report.items[1] = {
    pass: s1.href.startsWith("http://192.168.0.101:47401") && s1.title === "拉流配置" && !s1.hasCanvas
      && s1.listen.includes("192.168.0.101") && s1.listen.includes("127.0.0.1") && s1.hasAdd,
    visible: s1,
  };

  // 4. Three-stream simulator + test (items 2-3 are curl)
  await page.evaluate(() => document.getElementById("live-sim-start")?.scrollIntoView({ block: "center" }));
  await page.click("#live-sim-start");
  await page.waitForFunction(() => {
    const rtsps = [...document.querySelectorAll('[data-f="rtspUrl"]')].map((e) => e.value);
    const fb = document.getElementById("live-feedback")?.textContent || "";
    return (rtsps.filter((u) => /8554\/ch[123]/.test(u)).length >= 3) || /启动模拟流失败/.test(fb);
  }, { timeout: 25000 });
  await wait(500);
  await page.click("#live-test");
  await page.waitForFunction(() => /接入成功|测试未成功|测试接入失败/.test(document.getElementById("live-feedback")?.textContent || ""), { timeout: 25000 });
  await wait(800);
  const s4 = await page.evaluate(() => {
    const fb = document.getElementById("live-feedback");
    const b = fb.getBoundingClientRect();
    const cards = [...document.querySelectorAll(".drone-card")].map((el) => ({
      id: el.dataset.id,
      rtsp: el.querySelector('[data-f="rtspUrl"]')?.value,
      name: el.querySelector('[data-f="name"]')?.value,
    }));
    const previews = [...document.querySelectorAll("video.live-preview")].map((v) => ({ id: v.id, w: v.videoWidth, h: v.videoHeight, ready: v.readyState }));
    const params = [...document.querySelectorAll(".live-params")].map((el) => el.textContent.slice(0, 400));
    return {
      feedback: fb.textContent.trim(),
      className: fb.className,
      inView: b.top < innerHeight && b.bottom > 0,
      cards,
      previews,
      params,
    };
  });
  const api = await page.evaluate(async () => (await fetch("/api/ingest/status")).json());
  await page.evaluate(() => document.getElementById("live-feedback")?.scrollIntoView({ block: "center" }));
  await wait(150);
  await shot(page, "51-three-sim-success.png", true);
  const ready = (api.channels || []).filter((c) => c.videoReady);
  const telem = (api.channels || []).filter((c) => (c.packets || 0) > 0);
  const lats = telem.map((c) => c.latest?.latitude_deg).filter((n) => Number.isFinite(n));
  const lons = telem.map((c) => c.latest?.longitude_deg).filter((n) => Number.isFinite(n));
  const distinctPos = new Set(lats.map((v, i) => `${v.toFixed(6)},${(lons[i] ?? 0).toFixed(6)}`)).size;
  report.items[4] = {
    pass: s4.inView && /接入成功/.test(s4.feedback)
      && /无人机 1|无人机 2|无人机 3/.test(s4.feedback)
      && ready.length >= 3 && telem.length >= 3
      && s4.cards.filter((c) => /8554\/ch[123]/.test(c.rtsp || "")).length >= 3
      && distinctPos >= 2,
    visible: {
      feedback: s4.feedback,
      cards: s4.cards,
      previews: s4.previews,
      api: (api.channels || []).map((c) => ({
        id: c.id, status: c.status, videoReady: c.videoReady, packets: c.packets,
        lat: c.latest?.latitude_deg, lon: c.latest?.longitude_deg, note: c.latest?.sim_note,
      })),
      distinctPos,
    },
  };

  // 5-9 player via LAN ingest URL
  const playerPage = await browser.newPage();
  playerPage.setDefaultTimeout(30000);
  playerPage.on("console", (m) => { if (m.type() === "error") report.logs.push(["player", m.text()]); });
  playerPage.on("pageerror", (e) => report.logs.push(["player-page", e.message]));
  await playerPage.goto(PLAYER, { waitUntil: "domcontentloaded", timeout: 30000 });
  await playerPage.waitForFunction(() => window.__droneApp, { timeout: 30000 });
  await playerPage.evaluate(() => window.__droneApp.whenReady());
  await playerPage.waitForSelector("#product-panel", { timeout: 15000 });
  // ensure live tab and LAN base
  await playerPage.click("#mode-live");
  await playerPage.waitForFunction(() => document.getElementById("product-live") && !document.getElementById("product-live").hidden);
  await playerPage.evaluate(() => {
    const f = document.getElementById("ingest-base-url");
    if (f) f.value = "http://192.168.0.101:47401";
  });
  const apply = await playerPage.$("#live-apply-ingest");
  if (apply) await apply.click();
  try {
    await playerPage.waitForFunction(() => {
      const live = window.__dvpLive || {};
      const ready = (live.channels || []).filter((c) => c.videoReady);
      return ready.length >= 3 && live.watched && live.watched.length >= 3;
    }, { timeout: 25000 });
  } catch { /* capture */ }
  try {
    await playerPage.waitForFunction(() => {
      const d = window.__droneApp?.fusionDiagnostics?.() || {};
      const live = window.__dvpLive || {};
      return live.airborne && d.projectionOn && d.finite;
    }, { timeout: 20000 });
  } catch { /* capture */ }
  await wait(1000);

  const dump = async () => playerPage.evaluate(() => {
    const d = window.__droneApp?.fusionDiagnostics?.() || {};
    const live = window.__dvpLive || {};
    const boxes = [...document.querySelectorAll("#live-watch-list input[data-watch]")].map((el) => ({
      id: el.dataset.watch, checked: el.checked, label: el.parentElement?.textContent?.trim(),
    }));
    const hint = document.getElementById("live-watch-hint")?.textContent || "";
    const previews = [...document.querySelectorAll("#live-channel-status .live-channel")].map((el) => {
      const v = el.querySelector("video");
      return { id: el.dataset.id, off: el.classList.contains("is-off"), w: v?.videoWidth || 0, h: v?.videoHeight || 0 };
    });
    return {
      href: location.href,
      ingestField: document.getElementById("ingest-base-url")?.value || "",
      openHref: document.getElementById("live-open-config")?.getAttribute("href") || "",
      hasSave: Boolean(document.getElementById("live-save-config")),
      sceneKind: d.sceneKind,
      projectionOn: d.projectionOn,
      finite: d.finite,
      airborne: live.airborne,
      ingestBase: live.ingestBase,
      watched: live.watched,
      connected: live.connected,
      channels: live.channels,
      boxes,
      hint,
      previews,
    };
  });

  const setWatch = async (ids) => {
    await playerPage.evaluate((want) => {
      const set = new Set(want);
      document.querySelectorAll("#live-watch-list input[data-watch]").forEach((el) => {
        const on = set.has(el.dataset.watch);
        if (el.checked !== on) {
          el.checked = on;
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
      });
    }, ids);
    await wait(800);
  };

  const s5 = await dump();
  await shot(playerPage, "52-player-three-up.png");
  const canvas = await playerPage.$("#view");
  if (canvas) await canvas.screenshot({ path: path.join(outDir, "53-canvas-three-up.png") });
  report.screenshots["53-canvas-three-up.png"] = path.join(outDir, "53-canvas-three-up.png");
  const threeReady = (s5.channels || []).filter((c) => c.videoReady).length >= 3;
  const threeWatched = (s5.watched || []).length >= 3;
  report.items[5] = {
    pass: threeReady && threeWatched && s5.projectionOn && s5.sceneKind === "river-fusion" && s5.finite
      && s5.ingestBase.includes("192.168.0.101") && !s5.hasSave,
    visible: s5,
  };

  // 6. only ch1
  await setWatch(["ch1"]);
  const s6 = await dump();
  await shot(playerPage, "54-player-one-only.png");
  if (canvas) await canvas.screenshot({ path: path.join(outDir, "55-canvas-one-only.png") });
  report.screenshots["55-canvas-one-only.png"] = path.join(outDir, "55-canvas-one-only.png");
  report.items[6] = {
    pass: JSON.stringify(s6.watched) === JSON.stringify(["ch1"])
      && (s6.channels || []).filter((c) => c.watched).every((c) => c.id === "ch1")
      && s6.previews.filter((p) => !p.off).map((p) => p.id).join() === "ch1"
      && s6.previews.filter((p) => p.off).length >= 2
      && s6.projectionOn,
    visible: { watched: s6.watched, boxes: s6.boxes, previews: s6.previews, projectionOn: s6.projectionOn },
  };

  // 7. ch1 + ch2
  await setWatch(["ch1", "ch2"]);
  const s7 = await dump();
  await shot(playerPage, "56-player-two-only.png");
  if (canvas) await canvas.screenshot({ path: path.join(outDir, "57-canvas-two-only.png") });
  report.screenshots["57-canvas-two-only.png"] = path.join(outDir, "57-canvas-two-only.png");
  const w7 = new Set(s7.watched || []);
  report.items[7] = {
    pass: w7.has("ch1") && w7.has("ch2") && !w7.has("ch3") && w7.size === 2
      && s7.previews.find((p) => p.id === "ch3")?.off === true
      && s7.previews.find((p) => p.id === "ch1")?.off === false
      && s7.previews.find((p) => p.id === "ch2")?.off === false
      && s7.projectionOn,
    visible: { watched: s7.watched, boxes: s7.boxes, previews: s7.previews, projectionOn: s7.projectionOn },
  };

  // 8. all 3 again
  await setWatch(["ch1", "ch2", "ch3"]);
  const s8 = await dump();
  await shot(playerPage, "58-player-all-three.png");
  if (canvas) await canvas.screenshot({ path: path.join(outDir, "59-canvas-all-three.png") });
  report.screenshots["59-canvas-all-three.png"] = path.join(outDir, "59-canvas-all-three.png");
  report.items[8] = {
    pass: (s8.watched || []).length === 3 && ["ch1", "ch2", "ch3"].every((id) => (s8.watched || []).includes(id))
      && s8.previews.every((p) => !p.off) && s8.projectionOn,
    visible: { watched: s8.watched, boxes: s8.boxes, previews: s8.previews, projectionOn: s8.projectionOn },
  };

  // 9. list matches ingest connected, not a fixed-3 UI
  const s9 = s8;
  report.items[9] = {
    pass: (s9.connected || []).length === 3
      && s9.boxes.length === 3
      && /已接入 3 路/.test(s9.hint)
      && /不是固定三路/.test(s9.hint)
      && !s9.hasSave,
    visible: { connected: s9.connected, boxCount: s9.boxes.length, hint: s9.hint },
  };

  await playerPage.close();
  await page.close();
} catch (err) {
  report.error = err.message;
  report.stack = err.stack;
  try {
    const pages = await browser.pages();
    const last = pages[pages.length - 1];
    if (last) await last.screenshot({ path: path.join(outDir, "99-field-three-error.png") });
  } catch { /* ignore */ }
} finally {
  report.endedAt = new Date().toISOString();
  report.allPassed = Object.keys(report.items).length >= 6 && Object.values(report.items).every((i) => i.pass) && !report.error;
  fs.writeFileSync(path.join(outDir, "50-accept-field-three.json"), JSON.stringify(report, null, 2));
  await browser.close();
}

console.log(JSON.stringify({
  allPassed: report.allPassed,
  error: report.error || null,
  items: Object.fromEntries(Object.entries(report.items).map(([k, v]) => [k, { pass: v.pass }])),
}, null, 2));
if (!report.allPassed) process.exit(1);
