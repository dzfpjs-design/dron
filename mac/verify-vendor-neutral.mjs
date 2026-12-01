import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";

const outDir = "/Users/dzfpjs/Downloads/DroneVideoProjector-mac-fusion-osgb-nadir-20261125/mac/verify-live-output";
fs.mkdirSync(outDir, { recursive: true });
const FIELD = "http://127.0.0.1:47401/?v=live-neutral-20261130";
const PLAYER = "http://127.0.0.1:47371/?v=live-ops-20261130n";
const ban = /华测|Huace|HUACE|huace|CHCNAV|SmartHub|SmartGo/;
const report = { field: FIELD, player: PLAYER, texts: {}, shots: [], banned: [], ok: true };

const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  args: ["--no-sandbox", "--mute-audio", "--autoplay-policy=no-user-gesture-required"],
});
const page = await browser.newPage();
page.setDefaultTimeout(15000);
const shot = async (name) => {
  const file = path.join(outDir, name);
  await page.screenshot({ path: file, fullPage: true });
  report.shots.push(file);
};
const visible = async () => page.evaluate(() => document.body.innerText);
const allCopy = async () => page.evaluate(() => document.body.innerText + "\n" + document.body.textContent);
const check = (label, text) => {
  report.texts[label] = text;
  const hits = text.match(new RegExp(ban, "g")) || [];
  if (hits.length) {
    report.ok = false;
    report.banned.push({ label, hits: [...new Set(hits)] });
  }
};

try {
  await page.goto(FIELD, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('button.nav-item[data-pane="aircraft"]');
  check("status-home", await allCopy());
  await shot("140-field-status-neutral.png");

  await page.click('button.nav-item[data-pane="aircraft"]');
  await page.waitForSelector("#aircraft-chooser", { visible: true, timeout: 8000 }).catch(() => null);
  // Chooser may already be visible; also read hidden wizard copy from the DOM.
  const fieldCopy = await page.evaluate(() => {
    const ids = ["hero-sub", "aircraft-chooser", "aircraft-wizard", "wiz-scan-note", "wiz-empty-note"];
    const parts = {};
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el) parts[id] = el.innerText || el.textContent || "";
    }
    parts.help = [...document.querySelectorAll("#aircraft-wizard .help, #aircraft-chooser p")].map((el) => el.textContent.trim()).filter(Boolean);
    parts.visible = document.body.innerText;
    return parts;
  });
  report.texts.fieldDom = fieldCopy;
  check("field-dom", JSON.stringify(fieldCopy, null, 2));
  await shot("141-chooser-neutral.png");

  const chooserVisible = await page.$eval("#aircraft-chooser", (el) => !el.hidden && el.offsetParent !== null).catch(() => false);
  if (chooserVisible) {
    await page.click("#choose-manual");
    await new Promise((r) => setTimeout(r, 400));
    check("after-manual", await visible());
    await shot("142-manual-neutral.png");
  }

  await page.goto(PLAYER, { waitUntil: "domcontentloaded" });
  await new Promise((r) => setTimeout(r, 800));
  check("player", await allCopy());
  await shot("144-player-neutral.png");
} catch (err) {
  report.ok = false;
  report.error = String(err);
  try { await shot("149-error-neutral.png"); } catch {}
} finally {
  await browser.close();
  fs.writeFileSync(path.join(outDir, "verify-neutral-result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, banned: report.banned, error: report.error || null, shots: report.shots }, null, 2));
  if (!report.ok) process.exit(1);
}
