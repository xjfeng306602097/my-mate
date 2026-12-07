import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CdpWebSocket } from "./cdp-websocket.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const output = path.join(root, "output/stream-continuity", stamp);
const data = path.join(root, "tmp/stream-continuity", stamp);
const backendPort = 4680, studioPort = 4681, cdpPort = 4682;
const backendUrl = `http://127.0.0.1:${backendPort}`;
const studioUrl = `http://127.0.0.1:${studioPort}`;
const children = [];
const evidence = { scope: "Real browser UI, isolated Control Plane and deterministic streaming provider", cases: [], errors: [] };
const replaySession = process.argv.find(argument => argument.startsWith("--replay-session="))?.split("=")[1] || "";
const replayRequest = process.argv.find(argument => argument.startsWith("--replay-request="))?.split("=")[1] || "";
if (replaySession) evidence.replayed_session = replaySession;
if (replayRequest) evidence.replayed_request = replayRequest;
let client;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function wait(read, label) {
  const end = Date.now() + 40_000;
  let lastError;
  while (Date.now() < end) {
    try { const value = await read(); if (value) return value; } catch (error) { lastError = error; }
    await delay(50);
  }
  throw new Error(`Timeout: ${label} ${lastError?.message || ""}`);
}
function launch(command, args, options = {}) {
  const child = spawn(command, args, { cwd: root, windowsHide: true, stdio: "pipe", ...options });
  child.stdout?.on("data", () => {});
  child.stderr?.on("data", (chunk) => evidence.errors.push(String(chunk).slice(0, 1000)));
  children.push(child);
  return child;
}
function connect(url) {
  const socket = new CdpWebSocket(url);
  const pending = new Map();
  let nextId = 0;
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    message.error ? request.reject(new Error(message.error.message)) : request.resolve(message.result);
  });
  return {
    ready: new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); }),
    close: () => socket.close(),
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method} timeout`)); }, 15_000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}
async function evaluate(expression) {
  const result = await client.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
async function click(selector) {
  const point = await wait(() => evaluate(`(() => {
    const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find(item => item.getBoundingClientRect().width && !item.disabled);
    if (!element) return null;
    element.scrollIntoView({block:'center'});
    const bounds=element.getBoundingClientRect();
    return {x:bounds.left+bounds.width/2,y:bounds.top+bounds.height/2};
  })()`), selector);
  await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  for (const type of ["mousePressed", "mouseReleased"]) await client.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
}
try {
  await mkdir(output, { recursive: true });
  for (const port of [backendPort, studioPort, cdpPort]) await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => server.close(resolve));
  });
  const loader = pathToFileURL(path.join(root, "services/control-plane/node_modules/tsx/dist/loader.mjs")).href;
  launch(process.execPath, ["--experimental-sqlite", "--import", loader, "apps/studio/scripts/stream-continuity-fixture.ts"], {
    env: { ...process.env, MY_MATE_STREAM_E2E_DATA_DIR: data, MY_MATE_STREAM_E2E_PORT: String(backendPort),
      MY_MATE_STREAM_E2E_REPLAY_SESSION: replaySession, MY_MATE_STREAM_E2E_REPLAY_REQUEST: replayRequest },
  });
  await wait(async () => (await fetch(`${backendUrl}/health`)).ok, "backend");
  launch(process.execPath, ["server.mjs"], {
    cwd: path.join(root, "apps/studio"), env: { ...process.env, PORT: String(studioPort), MY_MATE_API_GATEWAY_BASE_URL: backendUrl },
  });
  await wait(async () => (await fetch(studioUrl)).ok, "Studio");
  launch("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", [
    "--lang=en-US", "--accept-lang=en-US", `--remote-debugging-port=${cdpPort}`, "--headless=new", "--disable-gpu", `--user-data-dir=${path.join(data, "edge")}`, "about:blank",
  ]);
  const target = await wait(async () => (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find(item => item.type === "page"), "browser");
  client = connect(target.webSocketDebuggerUrl);
  await client.ready;
  await client.send("Page.enable");
  // Headless Edge throttles timers of unfocused pages to ~1s, which starves the
  // 25 ms frame sampler below. Keep the page focused and in front.
  await client.send("Page.bringToFront");
  await client.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await client.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.streamSockets = [];
    window.streamEvents = [];
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket { constructor(...args) { super(...args); window.streamSockets.push(this); this.addEventListener('message', event => { try { window.streamEvents.push({time:performance.now(),payload:JSON.parse(event.data)}); } catch {} }); } };
  ` });
  const cases = [
    { label: "normal", newTask: true },
    { label: "reconnect", newTask: true, reconnect: true },
    ...Array.from({ length: 4 }, (_value, index) => ({ label: `followup-${index + 1}` })),
  ];
  for (const scenario of cases) {
    if (scenario.newTask) {
      const previousTimeOrigin = await evaluate("performance.timeOrigin");
      await client.send("Page.navigate", { url: `${studioUrl}/?nav=orchestrator` });
      await wait(() => evaluate(`performance.timeOrigin !== ${previousTimeOrigin} && document.readyState === 'complete'`), "new page loaded");
      await wait(() => evaluate("!!document.querySelector('.task-start-button') && document.body.innerText.includes('stream-model')"), "new task composer");
      await evaluate("document.fonts.ready.then(() => true)");
      await delay(200);
    }
    const previousReplies = await evaluate("[...document.querySelectorAll('.orchestrator-message.orchestrator .conversation-markdown')].map(item=>item.textContent)");
    const promptText = "将“流式回复需要持续显示直到结束”翻译成英文，直接回答，不调用工具。";
    const sendSelector = scenario.newTask ? ".task-start-button" : '[data-action="orchestrator-send-message"]';
    await click('textarea[data-field="planner.intent"]');
    await evaluate(`document.querySelector('textarea[data-field="planner.intent"]')?.focus()`);
    await client.send("Input.insertText", { text: promptText });
    await wait(async () => {
      const ready = await evaluate(`(() => {
        const input = document.querySelector('textarea[data-field="planner.intent"]');
        const send = document.querySelector(${JSON.stringify(sendSelector)});
        return !!input && input.value.trim().length > 0 && !!send && !send.disabled;
      })()`);
      if (ready) return true;
      await evaluate(`(() => {
        const input = document.querySelector('textarea[data-field="planner.intent"]');
        if (input && !input.value.trim()) {
          input.focus();
          input.value = ${JSON.stringify(promptText)};
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      })()`);
      return false;
    }, "typed prompt and enabled send button");
    await click(sendSelector);
    await wait(() => evaluate("!!document.querySelector('[data-conversation-stream-text]')?.textContent"), "first streamed text");
    await evaluate(`window.streamSamples=[]; window.sampleStream=setInterval(() => {
      const nodes=[...document.querySelectorAll('.orchestrator-message.orchestrator .conversation-markdown')];
      const texts=nodes.map(item=>item.textContent);
      const latest=nodes.at(-1);
      const bounds=latest?.getBoundingClientRect();
      const scroller=document.querySelector('.task-conversation-scroll')?.getBoundingClientRect();
      const visible=!!bounds && !!scroller && bounds.height>0 && bounds.bottom>Math.max(0,scroller.top) && bounds.top<Math.min(innerHeight,scroller.bottom) && getComputedStyle(latest).visibility!=='hidden';
      window.streamSamples.push({time:performance.now(),texts,visible,live:!!document.querySelector('[data-conversation-stream-id]')});
    },25);`);
    if (scenario.reconnect) await evaluate("window.streamSockets.filter(socket=>socket.url.includes('/conversation') && socket.readyState===1).forEach(socket=>socket.close())");
    const expected = await (await fetch(`${backendUrl}/__e2e/state`)).json();
    const expectedRenderedText = await evaluate(`(async()=>{
      const {createArtifactMarkdownRenderer}=await import('/src/artifact-markdown-renderer.js');
      const escapeHtml=value=>String(value).replace(/[&<>"']/g,character=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]));
      const node=document.createElement('div');
      node.innerHTML=createArtifactMarkdownRenderer({escapeHtml}).renderMarkdown(${JSON.stringify(expected.text)});
      return node.textContent.trim();
    })()`);
    await wait(() => evaluate(`!document.querySelector('[data-conversation-stream-id]') && [...document.querySelectorAll('.orchestrator-message.orchestrator .conversation-markdown')].at(-1)?.textContent.trim() === ${JSON.stringify(expectedRenderedText)}`), "single durable reply");
    await delay(150);
    const samples = await evaluate("clearInterval(window.sampleStream);window.streamSamples");
    const label = scenario.label;
    await writeFile(path.join(output, `${label}-frames.json`), JSON.stringify(samples, null, 2));
    await writeFile(path.join(output, `${label}-events.json`), JSON.stringify(await evaluate("window.streamEvents"), null, 2));
    assert.ok(samples.length > 20);
    assert.ok(samples.every(sample => sample.texts.length === previousReplies.length + 1), "A rendered frame lost or duplicated a reply");
    assert.ok(samples.every(sample => sample.texts.at(-1)?.trim()), "A rendered frame lost the partial response");
    assert.ok(samples.every(sample => sample.visible), "A rendered frame moved the response outside the visible conversation");
    assert.ok(samples.every(sample => previousReplies.every((text, index) => sample.texts[index] === text)), "Historical replies changed during streaming");
    const lengths = samples.map(sample => sample.texts.at(-1).length);
    assert.ok(lengths.every((length, index) => index === 0 || length >= lengths[index - 1]), "Response text shrank during ordinary streaming/reconnect");
    const fixture = await (await fetch(`${backendUrl}/__e2e/state`)).json();
    assert.equal(samples.at(-1).texts.at(-1).trim(), expectedRenderedText);
    const screenshot = await client.send("Page.captureScreenshot", { format: "png" });
    await writeFile(path.join(output, `${label}.png`), Buffer.from(screenshot.data, "base64"));
    evidence.cases.push({ label, previous_replies: previousReplies.length, samples: samples.length, initial_length: lengths[0], final_length: lengths.at(-1), blank_frames: 0, duplicate_frames: 0, provider_calls: fixture.calls });
  }
  evidence.ok = true;
} catch (error) {
  evidence.ok = false;
  evidence.failure = error.stack || String(error);
  if (client) evidence.body = await evaluate("document.body.innerText").catch(() => "");
  process.exitCode = 1;
} finally {
  client?.close();
  const cleanup = [];
  for (const child of children.reverse()) {
    if (child.exitCode !== null) continue;
    await new Promise(resolve => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, error => { cleanup.push({ pid: child.pid, ok: !error }); resolve(); }));
  }
  evidence.cleanup = cleanup;
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ output, ...evidence }, null, 2));
}
