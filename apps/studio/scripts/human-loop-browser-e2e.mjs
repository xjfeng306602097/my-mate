import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { pathToFileURL } from "node:url";
import { CdpWebSocket } from "./cdp-websocket.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const output = path.join(root, "output/human-loop-production-e2e", stamp);
const data = path.join(root, "tmp/human-loop-production-e2e", stamp);
await mkdir(output, { recursive: true });
await mkdir(data, { recursive: true });
const evidence = { ok: false, provider: "deterministic fixture; not real Provider validation", gate_auto_resume: !process.argv.includes("--manual-review-gate"), checks: [], screenshots: [], exceptions: [], business_requests: [] };
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function freePort() { const server = net.createServer(); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port; }
async function until(read, label) { const deadline = Date.now() + 45000; let last; while (Date.now() < deadline) { try { const result = await read(); if (result) return result; } catch (error) { last = error; } await pause(100); } throw new Error(`Timeout: ${label}. ${last?.message || ""}`); }
let browser;
let backend;
let frontend;
let client;
let logs = "";
const checked = text => evidence.checks.push(text);
async function evaluate(expression) { const reply = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text); return reply.result.value; }
async function click(selector) {
  const position = await until(() => evaluate(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element || element.disabled) return null; element.scrollIntoView({block:'center'}); const rect = element.getBoundingClientRect(); if (!rect.width || !rect.height) return null; return {x:rect.x+rect.width/2,y:rect.y+rect.height/2}; })()`), selector);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await client.send("Input.dispatchMouseEvent", { type, ...position, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) });
}
async function typeText(selector, text) { await click(selector); await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2 }); await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2 }); await client.send("Input.insertText", { text }); }
async function screenshot(name) { const png = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true }); const target = path.join(output, `${name}.png`); await writeFile(target, Buffer.from(png.data, "base64")); evidence.screenshots.push(target); }
try {
  const apiPort = await freePort();
  const studioPort = await freePort();
  const cdpPort = await freePort();
  const api = `http://127.0.0.1:${apiPort}`;
  const studio = `http://127.0.0.1:${studioPort}`;
  const startBackend = fault => {
    const child = spawn(process.execPath, ["--experimental-sqlite", "--import", pathToFileURL(path.join(root, "services/control-plane/node_modules/tsx/dist/loader.mjs")).href, path.join(root, "apps/studio/scripts/human-loop-browser-fixture.ts")], {
      cwd: root, windowsHide: true, env: { ...process.env, MY_MATE_HUMAN_LOOP_DATA_DIR: data, MY_MATE_HUMAN_LOOP_PORT: String(apiPort), MY_MATE_HUMAN_LOOP_FAULT: fault, MY_MATE_HUMAN_LOOP_AUTO_RESUME: evidence.gate_auto_resume ? "1" : "0" }, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", chunk => { logs += chunk; }); child.stderr.on("data", chunk => { logs += chunk; });
    return child;
  };
  backend = startBackend("after-reply");
  const state = () => fetch(`${api}/api/__e2e/human-state`).then(response => response.json());
  const initial = await until(async () => { const value = await state(); return value.gates.some(gate => gate.status === "pending") && value; }, "seeded production workflow");
  assert.deepEqual(initial.counts, { frontend: 1, backend: 1, review: 1 });
  frontend = spawn(process.execPath, ["server.mjs"], { cwd: path.join(root, "apps/studio"), windowsHide: true,
    env: { ...process.env, PORT: String(studioPort), MY_MATE_API_GATEWAY_BASE_URL: api }, stdio: ["ignore", "pipe", "pipe"] });
  frontend.stdout.on("data", chunk => { logs += chunk; }); frontend.stderr.on("data", chunk => { logs += chunk; });
  await until(() => fetch(studio).then(response => response.ok), "Studio");
  browser = spawn("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", ["--headless=new", "--disable-gpu", "--no-first-run", "--lang=en-US", "--accept-lang=en-US", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${path.join(data, "edge")}`, "about:blank"], { windowsHide: true, stdio: "ignore" });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find(item => item.type === "page"), "Edge page");
  const socket = new CdpWebSocket(target.webSocketDebuggerUrl);
  const pending = new Map(); let nextId = 0;
  socket.on("message", raw => {
    const packet = JSON.parse(String(raw));
    if (packet.id) { const waiting = pending.get(packet.id); if (waiting) { clearTimeout(waiting.timer); pending.delete(packet.id); packet.error ? waiting.reject(new Error(JSON.stringify(packet.error))) : waiting.resolve(packet.result); } }
    if (packet.method === "Runtime.exceptionThrown") evidence.exceptions.push(packet.params.exceptionDetails.exception?.description || packet.params.exceptionDetails.text);
    if (packet.method === "Network.requestWillBeSent" && packet.params.request.url.includes("human-interactions")) evidence.business_requests.push({ url: packet.params.request.url, method: packet.params.request.method, postData: packet.params.request.postData });
  });
  await new Promise((resolve, reject) => { socket.on("open", resolve); socket.on("error", reject); });
  client = { socket, send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++nextId; const timer = setTimeout(() => reject(new Error(`CDP timeout ${method}`)), 20000); pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); }); } };
  for (const method of ["Page.enable", "Runtime.enable", "Network.enable"]) await client.send(method);
  await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  const url = `${studio}/?nav=orchestrator&session=${initial.session_id}`;
  evidence.url = url;
  await client.send("Page.navigate", { url });
  await until(() => evaluate("!!document.querySelector('.human-loop-dock [data-human-draft]')"), "production Human Loop entry");
  await click('#conversation-workflow-tab-workflows');
  await until(() => evaluate("document.querySelectorAll('.workflow-progress-panel [data-workflow-rework-from]').length===4"), "live workflow direct human return arrows");
  evidence.rework_routes = await evaluate("(() => { const names=new Map([...document.querySelectorAll('.workflow-progress-node')].map(node=>[node.dataset.nodeId,node.querySelector('strong').textContent]));return [...document.querySelectorAll('[data-workflow-rework-from]')].map(edge=>[names.get(edge.dataset.workflowReworkFrom),names.get(edge.dataset.workflowReworkTo)]);})()");
  assert.deepEqual(evidence.rework_routes, [["Review", "Frontend"], ["Review", "Backend"], ["Human acceptance", "Frontend"], ["Human acceptance", "Backend"]]);
  const inspectMap = () => evaluate("(() => {const surface=document.querySelector('.workflow-progress-surface');surface.scrollLeft=0;const first=document.querySelector('.workflow-progress-node');return {leftmostReachable:first.getBoundingClientRect().left>=surface.getBoundingClientRect().left,documentOverflow:document.documentElement.scrollWidth>innerWidth};})()");
  evidence.map_bounds = await inspectMap();
  assert.equal(evidence.map_bounds.leftmostReachable, true);
  assert.equal(evidence.map_bounds.documentOverflow, false);
  await screenshot("00-live-workflow-return-paths");
  await client.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  evidence.narrow_map_bounds = await inspectMap();
  assert.equal(evidence.narrow_map_bounds.leftmostReachable, true);
  assert.equal(evidence.narrow_map_bounds.documentOverflow, false);
  await screenshot("00-live-workflow-narrow");
  await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await click('#conversation-workflow-tab-conversation');
  await until(() => evaluate("!!document.querySelector('.human-loop-dock [data-human-draft]')"), "return to Human Loop discussion");
  checked("Live workflow map renders human rejection directly to the permitted developers, not to Review first, without cyclic dependencies or dispatching work");
  const before = await evaluate("document.querySelector('.task-conversation-title-row').getBoundingClientRect().width");
  // The Human Loop is an always-visible inline dock; there is no overlay to open.
  await until(() => evaluate("!!document.querySelector('.human-loop-dock [data-human-draft]')"), "inline Human Loop dock");
  assert.equal(await evaluate("document.querySelector('.task-conversation-title-row').getBoundingClientRect().width"), before);
  assert.equal(await evaluate("!!document.querySelector('.human-loop-dock select')"), false);
  await typeText("[data-human-draft]", "先讨论前端布局，不要修改。后端接口保持不变。");
  await screenshot("01-human-review-discuss");
  await click('[data-human-intent="discuss"]');
  await until(async () => (await state()).jobs.some(job => job.intent === "discuss" && job.state === "queued"), "answer durably queued before crash");
  execFileSync("taskkill", ["/PID", String(backend.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  await pause(1200);
  backend = startBackend("");
  await until(async () => (await state()).jobs.some(job => job.intent === "discuss" && job.state === "waiting"), "discussion saved");
  assert.deepEqual((await state()).counts, initial.counts);
  checked("A real backend process crash after saving the reply and before consumption recovers from the durable outbox, without losing the reply or rerunning completed workers");
  checked("Inline Human Loop dock preserves conversation width; natural feedback requires no node selector; discussion dispatches no work");
  await client.send("Page.reload", { ignoreCache: true });
  await until(() => evaluate("!!document.querySelector('.human-loop-dock [data-human-draft]')"), "restored review entry");
  await until(() => evaluate("document.querySelector('.human-loop-dock')?.textContent.includes('建议只调整前端布局')"), "persisted discussion after reload");
  await screenshot("02-persisted-discussion");
  const beforeContinue = (await state()).calls.length;
  await typeText("[data-human-draft]", "按讨论的执行，只改前端布局，后端接口保持不变。");
  await click('[data-human-intent="continue"]');
  await until(async () => { const value = await state(); return value.counts.frontend === 2 && value.counts.review === 2 && value.gates.some(gate => gate.status === "pending" && !initial.gates.some(old => old.id === gate.id)); }, "frontend revision and new gate");
  assert.equal((await state()).counts.backend, 1);
  evidence.revision_order = (await state()).calls.slice(beforeContinue).filter(mode => ["frontend", "backend", "review"].includes(mode));
  assert.deepEqual(evidence.revision_order, ["frontend", "review"]);
  checked("Continue applies Agent-selected frontend-only rework through the real scheduler; backend stays at one generation; existing Review and a new Human Gate follow");
  await until(() => evaluate("document.querySelector('.human-loop-dock')?.textContent.includes('请审核前后端成果') && !!document.querySelector('[data-human-intent=continue]:not([disabled])')"), "next review rendered");
  await screenshot("03-revised-workflow-new-review");
  await typeText("[data-human-draft]", "人工审核通过，继续交付。");
  await click('[data-human-intent="continue"]');
  await until(async () => (await state()).status === "completed", "human approval and end");
  checked("Explicit human approval reaches the original End; no automatic human approval or extra review gate");
  await screenshot("04-human-approved-complete");
  assert.ok(evidence.business_requests.some(item => item.method === "POST" && item.url.includes("/respond")));
  assert.deepEqual(evidence.exceptions, []);
  evidence.final = await state();
  evidence.ok = true;
} catch (error) { evidence.error = error.stack || String(error); if (client) await screenshot("failure").catch(() => {}); process.exitCode = 1; }
finally {
  if (client) { await client.send("Browser.close").catch(() => {}); client.socket.close(); }
  for (const child of [browser, frontend, backend]) if (child?.pid && child.exitCode === null) { try { execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); } catch {} }
  await writeFile(path.join(output, "service.log"), logs);
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  process.stdout.write(JSON.stringify({ ok: evidence.ok, checks: evidence.checks, error: evidence.error, output }, null, 2));
}
