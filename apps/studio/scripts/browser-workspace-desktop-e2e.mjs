import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { mkdir, writeFile, open } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const output = path.join(root, "output/browser-workspace", stamp);
const profile = path.join(root, "tmp/browser-workspace", stamp);
const workspace = path.join(profile, "workspace");
const port = Number(process.env.MY_MATE_BROWSER_WORKSPACE_TEST_PORT || 4790);
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65532);
const origin = `http://127.0.0.1:${port + 2}`;
const evidence = { scope: "Production Electron main, preload, Studio renderer and native Chromium; isolated data; no model calls", output, profile, ok: false };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let desktop, log, socket, nativeSocket, nextId = 0;
const pending = new Map();
function send(method, params = {}, transport = socket) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 20000);
    pending.set(id, { resolve, reject, timer });
    transport.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression, transport = socket) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, transport);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
async function connect(target) {
  const connection = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { connection.addEventListener("open", resolve, { once: true }); connection.addEventListener("error", reject, { once: true }); });
  connection.addEventListener("message", event => {
    const message = JSON.parse(event.data), entry = pending.get(message.id);
    if (message.method === "Runtime.exceptionThrown") (evidence.renderer_errors ||= []).push(message.params.exceptionDetails);
    if (message.method === "Log.entryAdded" && message.params.entry.level === "error") (evidence.renderer_logs ||= []).push(message.params.entry);
    if (!entry) return;
    pending.delete(message.id); clearTimeout(entry.timer);
    message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result);
  });
  return connection;
}
async function wait(read, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    if (desktop?.exitCode !== null && desktop?.exitCode !== undefined) throw new Error(`Desktop exited: ${desktop.exitCode}`);
    try { const value = await read(); if (value) return value; } catch (error) { last = error; }
    await delay(150);
  }
  throw new Error(`Timeout: ${label}. ${last?.message || ""}`);
}
async function click(selector) {
  await send("Page.bringToFront");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const point = await wait(() => evaluate(`(() => {
    const element=[...document.querySelectorAll(${JSON.stringify(selector)})].find(item=>item.checkVisibility()&&!item.disabled);
    if(!element)return null;
    element.scrollIntoView({block:'nearest',inline:'nearest'});
    const r=element.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
    return element.contains(document.elementFromPoint(x,y))?{x,y}:null;
  })()`), selector);
  await evaluate(`globalThis.__lastBrowserTestClick=null;globalThis.__browserTestEvents=[];if(!globalThis.__browserTestListening){globalThis.__browserTestListening=true;for(const type of ['mousedown','mouseup','click'])document.addEventListener(type,event=>{const action=event.target.closest('[data-action]')?.dataset.action||event.target.tagName;globalThis.__browserTestEvents.push({type,action,downConnected:globalThis.__browserTestDown?.isConnected,sameTarget:event.target===globalThis.__browserTestDown});if(type==='mousedown')globalThis.__browserTestDown=event.target;if(type==='click')globalThis.__lastBrowserTestClick=action},{capture:true})}`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  const action = await wait(() => evaluate("globalThis.__lastBrowserTestClick"), `click event for ${selector}`, 2000).catch(() => null);
  (evidence.clicks ||= []).push({ selector, action, events: await evaluate("globalThis.__browserTestEvents") });
  assert.ok(action, `No click was delivered to ${selector}`);
}
async function screenshot(name) {
  await delay(250);
  const png = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(path.join(output, `${name}.png`), Buffer.from(png.data, "base64"));
}
async function surface() {
  return evaluate(`myMateDesktop.preview.state(globalThis.__browserTest.identity)`);
}
try {
  await mkdir(output, { recursive: true });
  await mkdir(workspace, { recursive: true });
  for (let candidate = port; candidate <= port + 3; candidate++) await new Promise((resolve, reject) => {
    const probe = net.createServer(); probe.once("error", reject); probe.listen(candidate, "127.0.0.1", () => probe.close(resolve));
  });
  await writeFile(path.join(workspace, "index.html"), `<!doctype html><meta charset="utf-8"><title>Taskspace</title>
    <style>body{font:15px system-ui;color:#263244;margin:0;background:#fff}header{padding:22px 28px;border-bottom:1px solid #e5e7eb}main{padding:32px}h1{font-size:26px}article{padding:20px 0;border-bottom:1px solid #e5e7eb}textarea{margin-top:24px;padding:12px;width:80%;height:80px;border:1px solid #d9dee6;border-radius:8px}</style>
    <header><b>Taskspace</b> / 产品工作空间</header><main><h1>任务看板</h1><p>在真实 Chromium 页面中验证工作区浏览体验。</p>
    <article>优化浏览器工作区 <small>进行中</small></article><article>完善页面导航 <small>进行中</small></article><article>检查任务切换 <small>已完成</small></article>
    <textarea aria-label="Page note" placeholder="输入后切换标签，内容应保留"></textarea><p><a href="guide.html">工作区指南</a></p></main>`);
  await writeFile(path.join(workspace, "guide.html"), '<!doctype html><meta charset="utf-8"><title>Workspace guide</title><h1>工作区指南</h1><p>同一任务内保留页面和输入。</p>');
  const capabilityId = "browser-workspace-test-capability";
  await writeFile(path.join(profile, "workspace-projects.json"), JSON.stringify({ activeProjectId: "browser-workspace-test", projects: [{ projectId: "browser-workspace-test", capabilityId, rootPath: workspace, name: "Browser workspace", outputRelativePath: "outputs", archived: false, createdAt: new Date().toISOString() }] }));
  const env = { ...process.env, MY_MATE_DATA_DIR: path.join(profile, "runtime"), MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_STORAGE_AUTO_MIGRATE: "true", MY_MATE_DESKTOP_USER_DATA_DIR: profile, MY_MATE_DESKTOP_PORT_BASE: String(port), MY_MATE_DESKTOP_CDP_PORT: String(port + 3), MY_MATE_DESKTOP_DISABLE_GPU: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.MY_MATE_SQLITE_PATH;
  log = await open(path.join(output, "electron.log"), "w");
  desktop = spawn(path.join(root, "apps/desktop/node_modules/electron/dist/electron.exe"), [path.join(root, "apps/desktop")], { cwd: root, env, stdio: ["ignore", log.fd, log.fd] });
  evidence.pid = desktop.pid;
  const target = await wait(async () => (await (await fetch(`http://127.0.0.1:${port + 3}/json/list`)).json()).find(item => item.type === "page" && item.url.startsWith(origin)), "Studio startup", 150000);
  socket = await connect(target);
  await send("Runtime.enable");
  await send("Log.enable");
  await wait(() => evaluate("document.readyState==='complete'&&!!window.myMateDesktop&&!!document.querySelector('.app-shell')&&performance.getEntriesByType('paint').length>0"), "Studio hydration and first paint");
  await delay(500);
  if (await evaluate("!!document.querySelector('[data-action=\"dismiss-studio-setup\"]')")) await click('[data-action="dismiss-studio-setup"]');
  await evaluate("localStorage.setItem('my-mate.studio.setup-dismissed','1')");
  const created = await evaluate(`fetch('/api/sessions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:'浏览器工作区验收'})}).then(async r=>{if(!r.ok)throw new Error(await r.text());return r.json()})`);
  const taskId = created.session.session_id;
  evidence.task_id = taskId;
  const initialDocument = await evaluate("performance.timeOrigin");
  await send("Page.navigate", { url: `${origin}/?nav=orchestrator&session=${taskId}` });
  await wait(() => evaluate(`performance.timeOrigin!==${initialDocument}&&!!document.querySelector('.task-conversation-workflows')`), "Conversation");
  assert.equal(await evaluate("!!document.querySelector('[data-browser-panel]')"), false, "A new chat must not open an empty browser");
  await evaluate(`myMateDesktop.workspace.authorize({capabilityId:${JSON.stringify(capabilityId)},sessionId:${JSON.stringify(taskId)},access:'snapshot-read',scope:'session'})`);
  const preview = await evaluate(`myMateDesktop.workspace.preview({capabilityId:${JSON.stringify(capabilityId)},taskId:${JSON.stringify(taskId)},relativePath:'index.html'})`);
  evidence.preview_session_id = preview.preview_session_id;
  await evaluate(`globalThis.__browserTest={identity:{workspaceCapabilityId:${JSON.stringify(capabilityId)},taskId:${JSON.stringify(taskId)},previewSessionId:${JSON.stringify(preview.preview_session_id)}}}`);
  const previousDocument = await evaluate("performance.timeOrigin");
  await send("Page.reload");
  await wait(() => evaluate(`performance.timeOrigin!==${previousDocument}&&!!document.querySelector('[data-action="browser-tab-switch"]')`), "Registered browser tab");
  if (await evaluate("!!document.querySelector('[data-action=\"dismiss-studio-setup\"]')")) await click('[data-action="dismiss-studio-setup"]');
  await evaluate(`globalThis.__browserTest={identity:{workspaceCapabilityId:${JSON.stringify(capabilityId)},taskId:${JSON.stringify(taskId)},previewSessionId:${JSON.stringify(preview.preview_session_id)}}}`);
  await click('[data-action="browser-tab-switch"]');
  await wait(async () => (await surface()).mounted, "Native surface mounted");
  const page = await wait(async () => (await (await fetch(`http://127.0.0.1:${port + 3}/json/list`)).json()).find(item => item.url === preview.url), "Native Chromium page target");
  nativeSocket = await connect(page);
  const pageTimeOrigin = await evaluate("performance.timeOrigin", nativeSocket);
  await click('[data-action="browser-session-toggle"][data-next="pause"]');
  await wait(() => evaluate(`myMateDesktop.browser.sessions({taskId:${JSON.stringify(taskId)},workspaceCapabilityId:${JSON.stringify(capabilityId)}}).then(result=>result.sessions.find(item=>item.browser_session_id===${JSON.stringify(preview.preview_session_id)})?.paused)`), "User takeover pauses model");
  await evaluate("document.querySelector('textarea').focus()", nativeSocket);
  await send("Input.insertText", { text: "Shared page input survives task switches" }, nativeSocket);
  await click('[data-action="browser-session-toggle"][data-next="resume"]');
  await wait(() => evaluate("!!document.querySelector('[data-action=\"browser-session-toggle\"][data-next=\"pause\"]')"), "Resume model");
  evidence.takeover_and_resume = true;
  const divider = await evaluate("document.querySelector('[data-browser-panel-resize]').getBoundingClientRect().toJSON()");
  const beforeDrag = await evaluate("document.querySelector('[data-browser-panel]').getBoundingClientRect().width");
  const dragPoint = { x: divider.x + divider.width / 2, y: divider.y + divider.height / 2 };
  await send("Input.dispatchMouseEvent", { type: "mousePressed", ...dragPoint, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: dragPoint.x + 80, y: dragPoint.y, button: "left", buttons: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: dragPoint.x + 80, y: dragPoint.y, button: "left", clickCount: 1 });
  await wait(async () => (await surface()).mounted && await evaluate(`document.querySelector('[data-browser-panel]').getBoundingClientRect().width<${beforeDrag - 30}`), "Resizable conversation/page divider");
  evidence.divider_resized = true;
  evidence.split = await evaluate(`(() => {const page=document.querySelector('[data-browser-panel]').getBoundingClientRect(),chat=document.querySelector('.task-center-conversation').getBoundingClientRect();return {page:page.toJSON(),chat:chat.toJSON(),overflow:document.documentElement.scrollWidth>innerWidth,selected:document.querySelectorAll('.task-conversation-view-tabs [aria-selected="true"]').length}})()`);
  assert.equal(evidence.split.overflow, false);
  assert.equal(evidence.split.selected, 1);
  assert.ok(evidence.split.page.x >= evidence.split.chat.right - 1);
  await screenshot("split");
  await click('[data-action="browser-menu-toggle"]');
  await wait(async () => !(await surface()).mounted, "Native surface hidden below menu");
  await wait(() => evaluate("document.querySelector('.browser-menu-poster')?.naturalWidth>0"), "Page remains visible behind menu");
  await screenshot("menu");
  await click('[data-action="task-preview-devtools"]');
  evidence.devtools = await wait(async () => (await (await fetch(`http://127.0.0.1:${port + 3}/json/list`)).json()).find(item => item.url.startsWith("devtools://")), "DevTools for active page");
  await screenshot("devtools");
  const originalTab = (await surface()).active_tab_id;
  await click('[data-action="browser-tab-new"]');
  await wait(async () => { const state = await surface(); return state.tabs.length === 2 && state.active_tab_id !== originalTab && state.status === 'ready'; }, "Second tab");
  await wait(() => evaluate("document.querySelectorAll('[data-action=\"browser-tab-switch\"]').length===2&&document.querySelector('.workspace-resource-tab.is-active [role=tab]')?.textContent.includes('Taskspace')"), "Second tab rendered");
  const two = await surface();
  await click(`[data-action="browser-tab-close"][data-tab-id="${two.active_tab_id}"]`);
  await wait(async () => (await surface()).tabs.length === 1, "Close tab");
  await click('[data-action="browser-menu-toggle"]');
  await click('[data-action="browser-tab-reopen"]');
  await wait(async () => { const state = await surface(); return state.tabs.length === 2 && state.status === 'ready' && evaluate(`document.querySelector('.workspace-resource-tab.is-active [role=tab]')?.dataset.tabId===${JSON.stringify(state.active_tab_id)}`); }, "Reopen tab");
  evidence.tabs_reopened = true;
  await click('[data-action="browser-menu-toggle"]');
  await click('[data-action="browser-zoom-in"]');
  await wait(async () => (await surface()).zoom_factor > 1, "Page zoom");
  evidence.zoom = (await surface()).zoom_factor;
  await click('[data-action="browser-panel-focus"]');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.task-center-conversation')).display"), "none");
  await screenshot("focus");
  await click('[data-action="return-from-workflow-preview"]');
  assert.notEqual(await evaluate("getComputedStyle(document.querySelector('.task-center-conversation')).display"), "none", "Conversation remains visible after leaving focus mode");
  await click(`[data-action="browser-tab-switch"][data-tab-id="${originalTab}"]`);
  await click('[data-action="browser-menu-toggle"]');
  await click('[data-action="browser-panel-focus"]');
  await send("Emulation.setDeviceMetricsOverride", { width: 980, height: 850, deviceScaleFactor: 1, mobile: false });
  evidence.narrow = await evaluate("({overflow:document.documentElement.scrollWidth>innerWidth,pane:document.querySelector('[data-browser-panel]').getBoundingClientRect().toJSON()})");
  assert.equal(evidence.narrow.overflow, false);
  await screenshot("narrow");
  await send("Emulation.clearDeviceMetricsOverride");
  await wait(async () => (await surface()).mounted && await evaluate("getComputedStyle(document.querySelector('.task-center-conversation')).visibility==='visible'"), "Desktop split layout restored");
  await click('textarea[data-field="planner.intent"]');
  await send("Input.insertText", { text: "Draft stays with this conversation" });
  await click('[data-action="new-task"]');
  await wait(() => evaluate("!document.querySelector('[data-browser-panel]')&&!!document.querySelector('.task-start-surface')"), "New chat does not inherit browser");
  await click(`[data-action="select-session"][data-id="${taskId}"]`);
  await wait(async () => (await surface()).mounted && await evaluate("document.querySelector('textarea[data-field=\"planner.intent\"]')?.value==='Draft stays with this conversation'"), "Chat restores browser and composer draft");
  assert.equal(await evaluate("document.querySelector('textarea').value", nativeSocket), "Shared page input survives task switches");
  assert.equal(await evaluate("performance.timeOrigin", nativeSocket), pageTimeOrigin, "Restoring the task must reuse the exact page, without reloading");
  evidence.page_and_draft_restored = true;
  await click('[data-action="browser-menu-toggle"]');
  await click('[data-action="browser-panel-fullscreen"]');
  await wait(() => evaluate("document.querySelector('[data-browser-panel]')?.classList.contains('is-fullscreen')"), "Browser fullscreen");
  await screenshot("fullscreen");
  await click('[data-action="browser-panel-fullscreen"]');
  await wait(async () => (await surface()).mounted, "Return to conversation/page split");
  await screenshot("restored-split");
  evidence.ok = true;
} catch (error) {
  evidence.error = error.stack || String(error);
  if (socket?.readyState === 1) evidence.failure_state = await surface().catch(() => null);
  process.exitCode = 1;
  if (socket?.readyState === 1) await screenshot("failure").catch(() => {});
} finally {
  if (process.env.MY_MATE_BROWSER_WORKSPACE_TEST_HOLD === "1" && socket?.readyState === 1) {
    await writeFile(path.join(output, "ready.json"), JSON.stringify(evidence, null, 2));
    console.log(`Window available for screenshot: ${output}`);
    await delay(180000);
  }
  socket?.close();
  nativeSocket?.close();
  if (desktop && desktop.exitCode === null) await new Promise(resolve => execFile("taskkill", ["/PID", String(desktop.pid), "/T", "/F"], { windowsHide: true }, resolve));
  await log?.close();
  await writeFile(path.join(output, "result.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
}
