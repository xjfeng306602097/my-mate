// Tiny driver for the Electron renderer over CDP (Playwright connectOverCDP).
// Usage: node drive.mjs '<js steps>'   where steps use: page, shot(name, w?, h?), wait(ms), dom(sel)
import fs from "node:fs";
const { chromium } = await import("playwright");
const outDir = process.env.UIUX_SHOTS_DIR || "tmp/uiux-review/shots";
fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.connectOverCDP("http://127.0.0.1:9223");
const page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes("6374"));
if (!page) throw new Error("Studio page not found");
const cdp = await page.context().newCDPSession(page);
let current = { w: 1440, h: 900 };
async function size(w = 1440, h = 900) {
  current = { w, h };
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await page.waitForTimeout(400);
}
async function shot(name, w, h, opts = {}) {
  if (w) await size(w, h || current.h);
  const file = `${outDir}/${name}.png`;
  await page.screenshot({ path: file, fullPage: Boolean(opts.full), timeout: 45_000 });
  console.log("shot", file);
}
const wait = (ms) => page.waitForTimeout(ms);
const text = async (sel = "body") => (await page.locator(sel).first().innerText()).slice(0, 4000);
const steps = process.argv[2] || "await shot('initial')";
await size();
try {
  const fn = new Function("page", "shot", "wait", "text", "size", "cdp", `return (async () => { ${steps} })();`);
  const result = await fn(page, shot, wait, text, size, cdp);
  if (result !== undefined) console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
} finally {
  await browser.close().catch(() => {});
}
