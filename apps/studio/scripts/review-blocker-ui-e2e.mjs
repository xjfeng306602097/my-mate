// Usage: node scripts/review-blocker-ui-e2e.mjs <sessionId> [studioUrl] [cdpPort]
// Launches headless Edge (or attaches to cdpPort), opens the
// session, clicks "Review blocker" and asserts the failed step group is
// expanded, in the viewport, and holds keyboard focus.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { CdpWebSocket } from "./cdp-websocket.mjs";

const sessionId = process.argv[2];
const studio = (process.argv[3] || "http://127.0.0.1:6374").replace(/\/$/u, "");
const attachPort = process.argv[4] || "";
const cdpPort = attachPort || String(9400 + Math.floor(Math.random() * 400));
let edge = null;
if (!attachPort) {
  const edgePath = process.env.EDGE_PATH || ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((candidate) => existsSync(candidate));
  assert.ok(edgePath, "Edge not found; set EDGE_PATH or pass a CDP port to attach");
  const profile = await mkdtemp(path.join(tmpdir(), "review-blocker-e2e-"));
  edge = spawn(edgePath, ["--headless=new", "--lang=en-US", "--accept-lang=en-US", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--window-size=1440,900", "--no-first-run", "about:blank"], { stdio: "ignore" });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { await fetch(`http://127.0.0.1:${cdpPort}/json/version`); break; } catch { await new Promise((resolve) => setTimeout(resolve, 250)); }
  }
}
assert.match(sessionId || "", /^sess_[A-Za-z0-9_]+$/u);
const output = path.resolve("output/review-blocker-ui-e2e", new Date().toISOString().replaceAll(":", "-"));
await mkdir(output, { recursive: true });
const pages = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
const page = pages.find((item) => item.type === "page" && /Studio/u.test(item.title)) || pages.find((item) => item.type === "page");
assert.ok(page, "A Studio page must be open for CDP");
const socket = new CdpWebSocket(page.webSocketDebuggerUrl);
const pending = new Map();
let sequence = 0;
socket.on("message", (raw) => {
  const message = JSON.parse(String(raw));
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  clearTimeout(entry.timer);
  if (message.error) entry.reject(new Error(message.error.message));
  else entry.resolve(message.result);
});
await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 30_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  await send("Page.navigate", { url: `${studio}/?nav=orchestrator&session=${sessionId}` });
  const buttonExpr = "[...document.querySelectorAll('[data-action=\"review-task-conversation\"]')].find(b=>b.checkVisibility({checkVisibilityCSS:true}))";
  let found = false;
  for (let attempt = 0; attempt < 120 && !found; attempt += 1) {
    await sleep(500);
    found = await evaluate(`!!(${buttonExpr})`);
  }
  assert.ok(found, "Review blocker button must appear");
  await evaluate("window.scrollTo(0,0)");
  await send("Page.bringToFront");
  const point = await evaluate(`(() => { const b=${buttonExpr}; const r=b.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
  await send("Input.synthesizeTapGesture", { ...point, gestureSourceType: "mouse" });
  await sleep(300);
  const probe = `(() => {
    const active = document.activeElement;
    const turn = active?.closest?.('details[data-conversation-turn-key]');
    const stepDetail = active?.closest?.('details[data-conversation-step-key]');
    const article = active?.closest?.('article.conversation-turn-step') || turn;
    const rect = article?.getBoundingClientRect();
    return {
      focusTag: active?.tagName || null,
      turnHeadline: turn?.querySelector('summary')?.textContent?.trim() || null,
      turnOpen: !!turn?.open, stepOpen: !!stepDetail?.open,
      failedHeadline: /失败|failed/i.test(turn?.querySelector('summary')?.textContent || ''),
      inViewport: !!rect && rect.height > 0 && rect.top >= -1 && rect.top < innerHeight * 0.6 && (rect.bottom <= innerHeight + 1 || rect.height > innerHeight * 0.8),
      rect: rect && { top: rect.top, bottom: rect.bottom, vh: innerHeight },
    };
  })()`;
  let result;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    result = await evaluate(probe);
    if (result.turnOpen && result.inViewport && result.focusTag === "SUMMARY") break;
    await sleep(150);
  }
  const capture = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(path.join(output, "review-blocker.png"), Buffer.from(capture.data, "base64"));
  console.log(JSON.stringify({ sessionId, output, ...result }, null, 2));
  assert.equal(result.focusTag, "SUMMARY", "Keyboard focus must land on a step group summary");
  assert.ok(result.failedHeadline, "Focused group must be the one with failed steps");
  assert.ok(result.turnOpen, "Failed step group must be expanded");
  assert.ok(result.inViewport, "Failed step must be inside the viewport");
  console.log("review-blocker-ui-e2e PASS");
} finally {
  socket.close();
  edge?.kill();
}
