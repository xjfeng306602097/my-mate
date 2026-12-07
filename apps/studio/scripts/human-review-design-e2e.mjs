import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { CdpWebSocket } from "./cdp-websocket.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replaceAll(/[:.]/gu, "-");
const output = path.join(root, "output/human-review-design-e2e", stamp);
const base = process.env.MY_MATE_STUDIO_BASE_URL || "http://127.0.0.1:6374";
const url = `${base}/docs/human-review-rework-preview.html`;
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const evidence = { scope: "Agent-led Human Loop interactive prototype only; no production DAG or Provider invoked", url, ok: false, checks: [], screenshots: [], exceptions: [], http_errors: [], business_requests: [] };
await mkdir(output, { recursive: true });
const port = await new Promise((resolve, reject) => {
  const server = net.createServer();
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => { const assigned = server.address().port; server.close(() => resolve(assigned)); });
});
let browser;
let client;
async function until(read, label) {
  const deadline = Date.now() + 15_000;
  let last;
  while (Date.now() < deadline) {
    try { const value = await read(); if (value) return value; } catch (error) { last = error; }
    await pause(100);
  }
  throw new Error(`Timeout: ${label}. ${last?.message || ""}`);
}
async function connect(address) {
  const socket = new CdpWebSocket(address);
  const pending = new Map();
  let nextId = 0;
  socket.on("message", raw => {
    const packet = JSON.parse(String(raw));
    if (packet.id) {
      const waiting = pending.get(packet.id);
      if (!waiting) return;
      clearTimeout(waiting.timeout);
      pending.delete(packet.id);
      if (packet.error) waiting.reject(new Error(JSON.stringify(packet.error)));
      else waiting.resolve(packet.result);
    }
    if (packet.method === "Runtime.exceptionThrown") evidence.exceptions.push(packet.params.exceptionDetails.text);
    if (packet.method === "Network.responseReceived" && packet.params.response.status >= 400) evidence.http_errors.push({ url: packet.params.response.url, status: packet.params.response.status });
    if (packet.method === "Network.requestWillBeSent" && (new URL(packet.params.request.url).pathname.startsWith("/api/") || !packet.params.request.url.startsWith(base))) evidence.business_requests.push(packet.params.request.url);
  });
  await new Promise((resolve, reject) => { socket.on("open", resolve); socket.on("error", reject); });
  return { socket, send(method, params = {}) { return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15_000);
    pending.set(id, { resolve, reject, timeout });
    socket.send(JSON.stringify({ id, method, params }));
  }); } };
}
async function evaluate(expression) {
  const response = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
  return response.result.value;
}
async function click(selector) {
  const bounds = await evaluate(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element || element.disabled) return null; element.scrollIntoView({block: 'center'}); const rect = element.getBoundingClientRect(); return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2}; })()`);
  assert.ok(bounds, `Clickable element: ${selector}`);
  await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...bounds });
  await client.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...bounds });
  await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...bounds });
}
async function typeFeedback(content) {
  await typeText("#feedback", content);
}
async function typeText(selector, content) {
  await click(selector);
  await client.send("Input.insertText", { text: content });
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(selector)}).value`), content);
}
async function press(key, code, virtualKey) {
  await client.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: virtualKey });
  await client.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: virtualKey });
}
async function selectOption(selector, value) {
  const index = await evaluate(`Array.from(document.querySelector(${JSON.stringify(selector)}).options).findIndex(option => option.value === ${JSON.stringify(value)})`);
  assert.ok(index >= 0, `Select option exists: ${value}`);
  await click(selector);
  await press("Home", "Home", 36);
  for (let offset = 0; offset < index; offset += 1) await press("ArrowDown", "ArrowDown", 40);
  await press("Enter", "Enter", 13);
  await until(() => evaluate(`document.querySelector(${JSON.stringify(selector)}).value === ${JSON.stringify(value)}`), `Select ${value}`);
}
async function snapshot() {
  return evaluate("__humanLoopPreview()");
}
async function screenshot(name) {
  const result = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const target = path.join(output, `${name}.png`);
  await writeFile(target, Buffer.from(result.data, "base64"));
  evidence.screenshots.push(target);
}
function checked(label) { evidence.checks.push(label); }
try {
  browser = spawn("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", ["--headless=new", "--disable-gpu", "--no-first-run", "--lang=en-US", "--accept-lang=en-US", `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(root, "tmp/human-review-design-e2e", stamp, "edge")}`, "about:blank"], { windowsHide: true, stdio: "ignore" });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item => item.type === "page"), "Edge target");
  client = await connect(target.webSocketDebuggerUrl);
  await client.send("Page.enable");
  await client.send("Runtime.enable");
  await client.send("Network.enable");
  await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await client.send("Page.navigate", { url });
  await until(() => evaluate("document.readyState === 'complete' && !!document.querySelector('#feedback')"), "prototype ready");
  assert.equal(await evaluate("typeof __humanLoopPreview"), "function");
  assert.equal(await evaluate("document.querySelector('[name=routing], [id^=target-]') === null"), true);
  assert.equal(await evaluate("document.querySelector('#submit').disabled"), true);
  const before = await evaluate("JSON.stringify(document.querySelector('.conversation').getBoundingClientRect().toJSON())");
  const feedback = "卡片留白太大，移动端拖拽不好用。请优化布局，保留后端逻辑。<script>不执行</script>";
  await typeFeedback(feedback);
  await click("#close");
  assert.equal(await evaluate("document.querySelector('#panel').hidden"), true);
  assert.equal(await evaluate("JSON.stringify(document.querySelector('.conversation').getBoundingClientRect().toJSON())"), before);
  await click('[data-action="open"]');
  assert.equal(await evaluate("document.querySelector('#feedback').value"), feedback);
  await screenshot("01-agent-led-review");
  checked("Natural-language feedback replaces node selection; overlay preserves conversation width and feedback draft");

  await click("#submit");
  assert.equal((await snapshot()).phase, "routing");
  assert.deepEqual((await snapshot()).targets, []);
  assert.equal((await snapshot()).submissions.length, 1);
  assert.equal(await evaluate("document.querySelector('#submit').disabled"), true);
  await click("#advance");
  assert.equal((await snapshot()).phase, "working");
  assert.deepEqual((await snapshot()).targets, ["frontend"]);
  assert.equal((await snapshot()).request, null);
  assert.ok((await evaluate("document.querySelector('#panel-body').textContent")).includes("成果保留 · 不重跑"));
  await screenshot("02-clear-feedback-direct-dispatch");
  checked("Clear feedback dispatches directly without a human routing choice, extra question, or duplicate submission");

  await click("#context-box summary");
  const supplement = "手机按钮保留可点击尺寸，参考 https://example.com/design；不要改动接口。";
  await typeText("#context-update", supplement);
  await click("#send-context");
  assert.deepEqual((await snapshot()).supplements.map(item => [item.text, item.consumed]), [[supplement, false]]);
  assert.equal((await snapshot()).submissions.length, 1);
  await click("#advance");
  assert.equal((await snapshot()).phase, "reviewing");
  assert.equal((await snapshot()).supplements[0].consumed, true);
  await click("#advance");
  assert.equal((await snapshot()).phase, "awaiting");
  assert.equal((await snapshot()).round, 2);
  assert.equal(await evaluate("document.querySelector('#feedback').value"), "");
  await click('[data-tab="history"]');
  const history = await evaluate("document.querySelector('#panel-body').textContent");
  assert.ok(history.includes(feedback));
  assert.ok(history.includes(supplement));
  assert.equal(await evaluate("document.querySelector('#panel-body script') !== null"), false);
  await screenshot("03-context-and-audit");
  checked("Supplement is queued then consumed at a simulated safe boundary; Review returns to a fresh human round and escapes original text");

  await selectOption("#demo-path", "clarify");
  await typeFeedback("界面需要调整，但信息密度还需要讨论。");
  await click("#submit");
  await click("#advance");
  assert.equal((await snapshot()).phase, "question");
  assert.equal((await snapshot()).request.selected, null);
  assert.equal(await evaluate("document.querySelector('input[name=business-answer]:checked')"), null);
  assert.equal(await evaluate("document.querySelector('#submit').disabled"), true);
  assert.equal(await evaluate("document.querySelector('#advance').disabled"), true);
  const requestId = (await snapshot()).request.id;
  await click('input[name="business-answer"][value="compact"]');
  await typeText("#human-answer", "重点展示任务标题，按钮不要小于44px。");
  await screenshot("04-business-question");
  await click("#submit");
  assert.equal((await snapshot()).phase, "routing");
  assert.equal((await snapshot()).request.pending, false);
  assert.equal((await snapshot()).inputs[0].request_id, requestId);
  assert.equal((await snapshot()).inputs[0].option_id, "compact");
  assert.equal((await snapshot()).submissions.length, 1);
  await click("#advance");
  assert.equal((await snapshot()).phase, "working");
  assert.equal((await snapshot()).inputs.length, 1);
  assert.deepEqual((await snapshot()).targets, ["frontend"]);
  checked("Agent asks a business preference only when needed; recommendation is not consent and one answer resumes its exact request");

  await click("#reset");
  await typeFeedback("请重新考虑界面的信息密度。");
  await click("#submit");
  await click("#advance");
  await typeText("#human-answer", "保持可读性，优先改善触屏操作，不必照搬两个预设方向。");
  await click("#submit");
  await click("#advance");
  assert.equal((await snapshot()).phase, "working");
  assert.equal((await snapshot()).inputs[0].option_id, null);
  checked("A free-text business answer works without forcing a preset choice or internal node ID");

  await selectOption("#demo-path", "worker-question");
  await typeFeedback("改善移动端体验，保留后端接口。");
  await click("#submit");
  await click("#advance");
  assert.equal((await snapshot()).phase, "working");
  await click("#advance");
  assert.equal((await snapshot()).phase, "question");
  assert.equal((await snapshot()).request.owner, "前端开发");
  assert.equal((await snapshot()).request.returnPhase, "working");
  const workerRequestId = (await snapshot()).request.id;
  await typeText("#human-answer", "手机优先，平板横屏也要能用，先不要改变交互方式。");
  await click("#close");
  await click('[data-action="open"]');
  assert.ok((await evaluate("document.querySelector('#human-answer').value")).includes("手机优先"));
  await screenshot("05-worker-context-question");
  await click("#submit");
  assert.equal((await snapshot()).phase, "working");
  assert.equal((await snapshot()).inputs[0].request_id, workerRequestId);
  assert.equal((await snapshot()).round, 1);
  assert.equal((await snapshot()).submissions.length, 1);
  await click("#advance");
  assert.equal((await snapshot()).phase, "reviewing");
  assert.equal((await snapshot()).inputs.length, 1);
  checked("Worker asks and receives context in the same task; answer draft survives closing and no task or review round is duplicated");

  await selectOption("#demo-path", "approval");
  await typeFeedback("修复拖拽，并验证数据持久化。");
  await click("#submit");
  await click("#advance");
  assert.equal((await snapshot()).request.kind, "approval");
  await typeText("#human-answer", "先不要删除任何数据。");
  assert.equal(await evaluate("document.querySelector('#submit').disabled"), true);
  await click('input[name="business-answer"][value="keep_data"]');
  await click("#submit");
  await click("#advance");
  assert.equal((await snapshot()).phase, "working");
  assert.equal((await snapshot()).inputs[0].option_id, "keep_data");
  assert.ok((await snapshot()).dispatchReason.includes("无破坏"));
  checked("Ordinary feedback cannot grant permission; declining a destructive action continues a safe alternative");

  await click("#reset");
  await typeFeedback("可以验证当前隔离测试库。");
  await click("#submit");
  await click("#advance");
  await click('input[name="business-answer"][value="allow_test_reset"]');
  await click("#submit");
  await click("#advance");
  assert.ok((await snapshot()).dispatchReason.includes("不扩大"));
  checked("Explicit authorization remains scoped to the exact proposed operation");

  await selectOption("#scenario", "research");
  await selectOption("#demo-path", "clarify");
  await typeFeedback("这份报告需要调整，先讨论调整方向。");
  await click("#submit");
  await click("#advance");
  assert.ok((await snapshot()).request.options.some(option => option.id === "argument"));
  assert.equal(await evaluate("document.querySelector('[value=compact]') !== null"), false);
  await click('input[name="business-answer"][value="argument"]');
  await click("#submit");
  await click("#advance");
  assert.deepEqual((await snapshot()).targets, ["writer"]);
  await click("#advance");
  await click("#advance");
  await click('[data-decision="approve"]');
  await click("#submit");
  assert.equal((await snapshot()).phase, "handoff");
  assert.ok((await evaluate("document.querySelector('#panel-body').textContent")).includes("不假装后续任务已经完成"));
  checked("Questions follow the workflow domain; the simulated business answer routes to writing, then approval only hands off");

  await client.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await client.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await click("#reset");
  assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
  assert.equal(await evaluate("getComputedStyle(document.querySelector('#panel-body')).scrollbarWidth"), "none");
  await screenshot("06-mobile-feedback");
  await typeFeedback("补充广州数据的年份和出处。");
  await click("#submit");
  await click("#advance");
  await screenshot("07-mobile-question");
  await click('input[name="business-answer"][value="sources"]');
  await click("#submit");
  await click("#advance");
  assert.deepEqual((await snapshot()).targets, ["fact_check"]);
  await click('[data-tab="workflow"]');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.node.active')).animationName"), "none");
  await press("ArrowRight", "ArrowRight", 39);
  assert.equal((await snapshot()).tab, "history");
  checked("390px viewport has usable feedback and question controls, no horizontal overflow, hidden scrollbar, reduced motion, and keyboard tabs");

  assert.deepEqual(evidence.exceptions, []);
  assert.deepEqual(evidence.http_errors, []);
  assert.deepEqual(evidence.business_requests, []);
  checked("No JavaScript exception, failed resource, business API request, external network request, or Provider invocation");
  evidence.ok = true;
} catch (error) {
  evidence.error = error.stack || String(error);
  if (client) await screenshot("failure").catch(() => {});
  process.exitCode = 1;
} finally {
  if (client) { await client.send("Browser.close").catch(() => {}); client.socket.close(); }
  if (browser && browser.exitCode === null) {
    await pause(500);
    if (browser.exitCode === null) { try { execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); } catch {} }
  }
  const target = path.join(output, "evidence.json");
  await writeFile(target, `${JSON.stringify(evidence, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ ok: evidence.ok, checks: evidence.checks, error: evidence.error, evidence: target, screenshots: evidence.screenshots }, null, 2)}\n`);
}
