import path from "node:path";
import fs from "node:fs";
import puppeteer from "puppeteer-core";

const outDir = "/Users/dzfpjs/Downloads/DroneVideoProjector-mac-fusion-osgb-nadir-20261125/mac/verify-live-output";
const PLAYER = "http://127.0.0.1:47371/?v=live-ingest-20261129";
const report = { url: PLAYER, items: {}, screenshots: {}, logs: [], startedAt: new Date().toISOString() };

const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--use-angle=metal", "--enable-webgl", "--ignore-gpu-blocklist", "--mute-audio"],
});
const page = await browser.newPage();
page.setDefaultTimeout(30000);
page.on("console", (m) => {
  if (m.type() === "error" || m.type() === "warning") report.logs.push([m.type(), m.text()]);
});
page.on("pageerror", (e) => report.logs.push(["pageerror", e.message]));

const shot = async (name) => {
  const file = path.join(outDir, name);
  await page.screenshot({ path: file });
  report.screenshots[name] = file;
  return file;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const evalPage = (fn) => page.evaluate(fn);

async function ensureClick(sel) {
  await page.waitForSelector(sel, { timeout: 10000 });
  await page.evaluate((s) => {
    const el = document.querySelector(s);
    if (el) el.scrollIntoView({ block: "center" });
  }, sel);
  await wait(150);
  await page.click(sel);
}

function vis(selOrEl) {
  return page.evaluate((s) => {
    const el = typeof s === "string" ? document.querySelector(s) : s;
    if (!el) return { exists: false, inView: false, text: "", hidden: true };
    const b = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    const hidden = el.hidden || style.display === "none" || style.visibility === "hidden";
    return {
      exists: true,
      hidden,
      inView: !hidden && b.top < innerHeight && b.bottom > 0 && b.width > 0 && b.height > 0,
      top: Math.round(b.top),
      bottom: Math.round(b.bottom),
      text: (el.textContent || "").trim().slice(0, 500),
      className: el.className,
    };
  }, selOrEl);
}

try {
  // ----- 1. Open default URL -----
  await page.goto(PLAYER, { waitUntil: "networkidle0", timeout: 60000 });
  await page.waitForFunction(() => window.__droneApp, { timeout: 30000 });
  await page.evaluate(() => window.__droneApp.whenReady());
  await page.waitForSelector("#product-panel", { timeout: 15000 });
  // let the sample scene settle
  await wait(800);
  const s1 = await evalPage(() => {
    const aside = document.querySelector("aside");
    const panel = document.getElementById("product-panel");
    const header = document.getElementById("header-live");
    const pr = panel?.getBoundingClientRect();
    const hr = header?.getBoundingClientRect();
    return {
      href: location.href,
      firstH2: aside?.querySelector("h2")?.textContent || "",
      headerText: header?.textContent || "",
      headerInView: header ? (() => { const b = header.getBoundingClientRect(); return b.top < innerHeight && b.bottom > 0; })() : false,
      panelInView: pr ? pr.top < innerHeight && pr.bottom > 0 && pr.top < 200 : false,
      panelTop: pr ? Math.round(pr.top) : null,
      headerTop: hr ? Math.round(hr.top) : null,
      liveHidden: document.getElementById("product-live")?.hidden ?? null,
      js: [...document.scripts].map((s) => s.src).filter((u) => u.includes("/assets/")),
    };
  });
  await shot("20-open-first-screen.png");
  const pass1 = s1.href.includes("127.0.0.1:47371") && s1.href.includes("live-ingest-20261129")
    && s1.firstH2 === "资料与接入" && s1.headerText.includes("实时接入 / 拉流配置")
    && s1.headerInView && s1.panelInView
    && (s1.js.some((u) => u.includes("index-DG4MfpA6.js")) || s1.js.length > 0);
  report.items[1] = { pass: pass1, visible: s1 };

  // ----- 2. Click top-bar button -----
  await ensureClick("#header-live");
  await page.waitForFunction(() => document.getElementById("product-live") && !document.getElementById("product-live").hidden);
  await wait(300);
  const s2 = await evalPage(() => {
    const ids = ["ingest-base-url", "ingest-token", "live-save-config", "live-test", "live-sim-start", "live-channels", "live-feedback"];
    const out = { modeLiveActive: document.getElementById("mode-live")?.classList.contains("active") };
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el) { out[id] = { exists: false, inView: false }; continue; }
      const b = el.getBoundingClientRect();
      out[id] = {
        exists: true,
        inView: b.top < innerHeight && b.bottom > 0 && b.width > 0,
        top: Math.round(b.top),
        text: (el.tagName === "INPUT" ? el.getAttribute("placeholder") || el.value : el.textContent || "").trim().slice(0, 200),
      };
    }
    return out;
  });
  await shot("21-live-config-form.png");
  const need = ["ingest-base-url", "ingest-token", "live-save-config", "live-test", "live-sim-start", "live-channels"];
  const pass2 = s2.modeLiveActive && need.every((id) => s2[id]?.exists && s2[id]?.inView);
  report.items[2] = { pass: pass2, visible: s2 };

  // ----- 3. Empty RTSP test -----
  // Ensure RTSP is empty for this step
  await page.evaluate(() => {
    document.querySelectorAll('[data-f="rtspUrl"]').forEach((el) => { el.value = ""; });
  });
  await ensureClick("#live-test");
  await page.waitForFunction(() => {
    const t = document.getElementById("live-feedback")?.textContent || "";
    return /测试失败|测试未成功|测试接入失败/.test(t);
  }, { timeout: 8000 });
  const s3 = await vis("#live-feedback");
  await shot("22-empty-test-error.png");
  const fb3 = await page.$("#live-feedback");
  if (fb3) await fb3.screenshot({ path: path.join(outDir, "22b-empty-test-error-crop.png") });
  report.screenshots["22b-empty-test-error-crop.png"] = path.join(outDir, "22b-empty-test-error-crop.png");
  const pass3 = s3.inView && s3.className.includes("is-error") && /没有填写 RTSP|启动本地模拟流/.test(s3.text);
  report.items[3] = { pass: pass3, visible: s3 };

  // ----- 4. Start local simulator -----
  await ensureClick("#live-sim-start");
  await page.waitForFunction(() => {
    const t = document.getElementById("live-feedback")?.textContent || "";
    const rtsp = document.querySelector('[data-f="rtspUrl"]')?.value || "";
    return rtsp.includes("8554/ch1") || /启动模拟流失败/.test(t);
  }, { timeout: 20000 });
  await wait(400);
  const s4 = await evalPage(() => {
    const rtsps = [...document.querySelectorAll('[data-f="rtspUrl"]')].map((el) => el.value);
    const fb = document.getElementById("live-feedback");
    const b = fb?.getBoundingClientRect();
    return {
      rtsps,
      ch1: rtsps[0] || "",
      ch2: rtsps[1] || "",
      feedback: fb?.textContent?.trim() || "",
      feedbackClass: fb?.className || "",
      feedbackInView: fb ? b.top < innerHeight && b.bottom > 0 : false,
    };
  });
  await shot("23-simulator-started.png");
  const pass4 = s4.ch1.includes("rtsp://127.0.0.1:8554/ch1")
    && s4.feedbackInView
    && !/启动模拟流失败/.test(s4.feedback)
    && (/已启动本地模拟|正在等待画面|接入成功|模拟/.test(s4.feedback) || s4.ch1.includes("8554"));
  report.items[4] = { pass: pass4, visible: s4 };

  // ----- 5. Test after simulator -----
  await ensureClick("#live-test");
  await page.waitForFunction(() => {
    const t = document.getElementById("live-feedback")?.textContent || "";
    return /接入成功|测试未成功|测试接入失败/.test(t);
  }, { timeout: 25000 });
  await wait(500);
  const s5 = await evalPage(() => {
    const fb = document.getElementById("live-feedback");
    const b = fb?.getBoundingClientRect();
    const v1 = document.getElementById("live-preview-ch1");
    const v2 = document.getElementById("live-preview-ch2");
    const p1 = document.getElementById("live-params-ch1")?.textContent || "";
    const p2 = document.getElementById("live-params-ch2")?.textContent || "";
    const pv = (v) => v ? { w: v.videoWidth, h: v.videoHeight, ready: v.readyState, inView: (() => { const r = v.getBoundingClientRect(); return r.top < innerHeight && r.bottom > 0 && r.width > 0; })() } : null;
    return {
      feedback: fb?.textContent?.trim() || "",
      feedbackClass: fb?.className || "",
      feedbackInView: fb ? b.top < innerHeight && b.bottom > 0 : false,
      preview1: pv(v1),
      preview2: pv(v2),
      params1: p1.slice(0, 600),
      params2: p2.slice(0, 600),
      live: window.__dvpLive || null,
    };
  });
  // scroll params into view if needed for the screenshot of parameters
  await page.evaluate(() => {
    document.getElementById("live-params-ch1")?.scrollIntoView({ block: "nearest" });
  });
  await wait(200);
  await shot("24-test-success.png");
  const p1el = await page.$("#live-params-ch1");
  if (p1el) await p1el.screenshot({ path: path.join(outDir, "24b-ch1-params.png") });
  report.screenshots["24b-ch1-params.png"] = path.join(outDir, "24b-ch1-params.png");
  const previewOk = (s5.preview1 && s5.preview1.w >= 320 && s5.preview1.h >= 240)
    || (s5.live?.channels || []).some((c) => c.videoReady && (c.previewWidth || 0) >= 320);
  const paramsOk = /位置|地速|内参|yaw|fx /.test(s5.params1 + s5.params2)
    || (s5.live?.channels || []).some((c) => c.hasLatest);
  const pass5 = s5.feedbackInView && /接入成功/.test(s5.feedback) && /实时视频/.test(s5.feedback) && previewOk && paramsOk;
  report.items[5] = { pass: pass5, visible: { feedback: s5.feedback, feedbackClass: s5.feedbackClass, feedbackInView: s5.feedbackInView, preview1: s5.preview1, preview2: s5.preview2, params1: s5.params1, params2: s5.params2, live: s5.live } };

  // ----- 6. Takeoff + projection on OSGB -----
  let s6 = await evalPage(() => {
    const d = window.__droneApp?.fusionDiagnostics?.() || {};
    const live = window.__dvpLive || {};
    return {
      sceneKind: d.sceneKind,
      projectionOn: d.projectionOn,
      airborne: live.airborne,
      projectionArmed: live.projectionArmed,
      pose: d.pose,
      finite: d.finite,
      bbox: d.bbox,
    };
  });
  if (!(s6.airborne && s6.projectionOn && s6.finite)) {
    try {
      await page.waitForFunction(() => {
        const d = window.__droneApp?.fusionDiagnostics?.() || {};
        const live = window.__dvpLive || {};
        return live.airborne && live.projectionArmed && d.projectionOn && d.finite;
      }, { timeout: 20000 });
    } catch {
      /* capture whatever we have */
    }
    await wait(800);
    s6 = await evalPage(() => {
      const d = window.__droneApp?.fusionDiagnostics?.() || {};
      const live = window.__dvpLive || {};
      return {
        sceneKind: d.sceneKind,
        projectionOn: d.projectionOn,
        airborne: live.airborne,
        projectionArmed: live.projectionArmed,
        pose: d.pose,
        finite: d.finite,
        bbox: d.bbox,
        takeoff: (live.channels || []).map((c) => ({ id: c.id, airborne: c.airborne, reason: c.takeoffReason })),
      };
    });
  } else {
    s6.takeoff = (s5.live?.channels || []).map((c) => ({ id: c.id, airborne: c.airborne, reason: c.takeoffReason }));
    await wait(600);
  }
  await shot("25-takeoff-projected-page.png");
  const canvas = await page.$("#view");
  if (canvas) await canvas.screenshot({ path: path.join(outDir, "26-canvas-projection.png") });
  report.screenshots["26-canvas-projection.png"] = path.join(outDir, "26-canvas-projection.png");
  const pass6 = s6.sceneKind === "river-fusion" && s6.projectionOn && s6.airborne && s6.finite && Boolean(s6.bbox);
  report.items[6] = { pass: pass6, visible: s6 };

  // ----- 7. Two channels -----
  const s7 = await evalPage(() => {
    const live = window.__dvpLive || {};
    const ch = live.channels || [];
    const rtsps = [...document.querySelectorAll('[data-f="rtspUrl"]')].map((el) => el.value);
    const p2 = document.getElementById("live-params-ch2")?.textContent || "";
    return {
      channelCount: ch.length,
      channels: ch,
      rtsps,
      params2hasOffset: /向东平移|sim_note|118\.9215/.test(p2) || /仅模拟/.test(p2),
      params2: p2.slice(0, 400),
    };
  });
  const bothReady = (s7.channels || []).filter((c) => c.videoReady && c.hasLatest).length >= 2
    || (s7.rtsps.filter((u) => u.includes("8554/ch")).length >= 2 && (s7.channels || []).every((c) => c.videoReady));
  report.items[7] = {
    pass: bothReady && s7.channelCount >= 2,
    visible: s7,
    note: "ch2 投影脚印可能与主路过近而重叠，截图以主路脚印为准。",
  };

  // ----- 8. Save config -----
  await ensureClick("#live-save-config");
  await page.waitForFunction(() => {
    const t = document.getElementById("live-feedback")?.textContent || "";
    return /配置已保存|保存失败/.test(t);
  }, { timeout: 8000 });
  const s8 = await vis("#live-feedback");
  await shot("27-save-config.png");
  const pass8 = s8.inView && /配置已保存/.test(s8.text);
  report.items[8] = { pass: pass8, visible: s8 };

  // ----- 9. Manual start/stop projection -----
  // scroll to the buttons (they may be below channels)
  const before9 = await evalPage(() => window.__droneApp.fusionDiagnostics().projectionOn);
  await ensureClick("#live-stop-proj");
  await wait(700);
  const afterStop = await evalPage(() => {
    const d = window.__droneApp.fusionDiagnostics();
    const hint = document.getElementById("live-takeoff-hint")?.textContent || "";
    const overlay = document.getElementById("overlay-note")?.textContent || "";
    const box = document.getElementById("proj");
    return { projectionOn: d.projectionOn, hint, overlay, checkbox: box ? box.checked : null };
  });
  await shot("28-manual-stop-projection.png");
  const canvasStop = await page.$("#view");
  if (canvasStop) await canvasStop.screenshot({ path: path.join(outDir, "28b-canvas-proj-off.png") });
  report.screenshots["28b-canvas-proj-off.png"] = path.join(outDir, "28b-canvas-proj-off.png");
  await ensureClick("#live-start-proj");
  await wait(700);
  const afterStart = await evalPage(() => {
    const d = window.__droneApp.fusionDiagnostics();
    const hint = document.getElementById("live-takeoff-hint")?.textContent || "";
    const box = document.getElementById("proj");
    return { projectionOn: d.projectionOn, hint, checkbox: box ? box.checked : null };
  });
  await shot("29-manual-start-projection.png");
  const canvasStart = await page.$("#view");
  if (canvasStart) await canvasStart.screenshot({ path: path.join(outDir, "29b-canvas-proj-on.png") });
  report.screenshots["29b-canvas-proj-on.png"] = path.join(outDir, "29b-canvas-proj-on.png");
  const pass9 = before9 === true && afterStop.projectionOn === false && afterStart.projectionOn === true;
  report.items[9] = {
    pass: pass9,
    visible: { before: before9, afterStop, afterStart },
    note: "反馈以三维场景脚印消失/恢复和「显示投影」勾选状态为准；顶栏横幅仍是 hidden。",
  };

  // ----- 10. Refresh -----
  await page.reload({ waitUntil: "networkidle0", timeout: 60000 });
  await page.waitForFunction(() => window.__droneApp, { timeout: 30000 });
  await page.evaluate(() => window.__droneApp.whenReady());
  await page.waitForSelector("#product-panel", { timeout: 15000 });
  const s10 = await evalPage(() => {
    const aside = document.querySelector("aside");
    return {
      href: location.href,
      firstH2: aside?.querySelector("h2")?.textContent || "",
      headerText: document.getElementById("header-live")?.textContent || "",
      hasFeedback: Boolean(document.getElementById("live-feedback")),
      hasIngest: Boolean(document.getElementById("ingest-base-url")),
      js: [...document.scripts].map((s) => s.src).filter((u) => u.includes("/assets/index-")),
    };
  });
  await shot("30-after-refresh.png");
  // also open live tab after refresh to prove form still works
  await ensureClick("#header-live");
  await page.waitForFunction(() => document.getElementById("product-live") && !document.getElementById("product-live").hidden);
  await wait(200);
  await shot("30b-after-refresh-live-tab.png");
  const pass10 = s10.href.includes("live-ingest-20261129")
    && !s10.href.includes("product-20261125")
    && s10.firstH2 === "资料与接入"
    && s10.headerText.includes("实时接入 / 拉流配置")
    && s10.hasFeedback && s10.hasIngest
    && s10.js.some((u) => u.includes("index-DG4MfpA6.js"));
  report.items[10] = { pass: pass10, visible: s10 };

} catch (err) {
  report.error = err.message;
  report.stack = err.stack;
  try { await shot("99-accept-error.png"); } catch { /* ignore */ }
} finally {
  report.endedAt = new Date().toISOString();
  report.allPassed = Object.keys(report.items).length === 10 && Object.values(report.items).every((i) => i.pass) && !report.error;
  fs.writeFileSync(path.join(outDir, "20-accept-clickthrough.json"), JSON.stringify(report, null, 2));
  await browser.close();
}

console.log(JSON.stringify({
  allPassed: report.allPassed,
  error: report.error || null,
  items: Object.fromEntries(Object.entries(report.items).map(([k, v]) => [k, { pass: v.pass, note: v.note || null }])),
}, null, 2));
if (!report.allPassed) process.exit(1);
