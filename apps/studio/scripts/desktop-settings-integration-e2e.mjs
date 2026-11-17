import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { CdpWebSocket } from "./cdp-websocket.mjs";
const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const output = path.join(root, "output/desktop-settings-integration", stamp);
const profile = path.join(root, "tmp/desktop-settings-integration", stamp);
const portBase = 21370;
const gateway = "http://127.0.0.1:" + (portBase + 1);
const evidence = { ok: false, profile, portBase, scope: "Source Electron; isolated local data; Settings navigation and archive only", screenshots: [], checks: [], rendererErrors: [] };
let desktop, client, desktopLog = "";
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
async function json(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { "content-type": "application/json", ...options.headers }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${url}: ${response.status} ${(await response.text()).slice(0, 500)}`);
  return response.json();
}
async function wait(read, label, timeout = 45_000) {
  const end = Date.now() + timeout;
  let error;
  while (Date.now() < end) { try { const value = await read(); if (value) return value; } catch (e) { error = e; } await delay(150); }
  throw new Error(`Timed out: ${label}${error ? ` (${error.message})` : ""}`);
}
function connect(url) {
  const socket = new CdpWebSocket(url), pending = new Map(); let sequence = 0;
  const ready = new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  socket.on("message", (raw) => { const message = JSON.parse(String(raw)), entry = pending.get(message.id); if (!entry) return; pending.delete(message.id); clearTimeout(entry.timer); message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result); });
  return { ready, close: () => socket.close(), send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 25_000); pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); }); } };
}
async function evaluate(expression) {
  const result = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
async function click(selector) {
  const point = await wait(() => evaluate(`(() => { const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>{const r=e.getBoundingClientRect();return r.width&&r.height&&!e.disabled});if(!e)return null;e.scrollIntoView({block:'center',behavior:'instant'});const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`), `visible control ${selector}`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await client.send("Input.dispatchMouseEvent", { type, ...point, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) });
}
async function capture(name) {
  const image = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const target = path.join(output, `${name}.png`);
  await writeFile(target, image.data, "base64"); evidence.screenshots.push(target);
}

try {
  await mkdir(output, { recursive: true });
  await mkdir(profile, { recursive: true });
  for (let port = portBase; port <= portBase + 3; port++) {
    await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", () => probe.close(resolve));
    });
  }
  const env = { ...process.env, MY_MATE_DATA_DIR: path.join(profile, "runtime"), MY_MATE_SQLITE_PATH: path.join(profile, "runtime/_storage/control-plane.sqlite3"), MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_PROVIDER_SECRET_KEY: "settings-e2e-local-fixture-secret-32", MY_MATE_DESKTOP_PORT_BASE: String(portBase), MY_MATE_DESKTOP_CDP_PORT: String(portBase + 3), MY_MATE_DESKTOP_DISABLE_GPU: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = spawn(path.join(root, "apps/desktop/node_modules/electron/dist/electron.exe"), [path.join(root, "apps/desktop"), `--user-data-dir=${profile}`], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  desktop.stdout.on("data", chunk => { desktopLog += String(chunk); });
  desktop.stderr.on("data", chunk => { desktopLog += String(chunk); });
  desktop.on("error", error => { evidence.spawn_error = error.message; });
  const target = await wait(async () => (await json(`http://127.0.0.1:${portBase + 3}/json/list`)).find(t => t.type === "page" && t.title === "My Mate Studio"), "Electron startup", 120_000);
  client = connect(target.webSocketDebuggerUrl); await client.ready;
  await client.send("Page.enable");
  await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await wait(() => evaluate("Boolean(window.myMateDesktop && document.querySelector('[data-nav=\"settings\"]'))"), "app rendered");
  evidence.desktop = await evaluate("(async()=>({userAgent:navigator.userAgent,services:await window.myMateDesktop.getServiceStatus()}))()");
  assert.match(evidence.desktop.userAgent, /Electron\//u);
  assert.ok(evidence.desktop.services.every(s => s.managed && s.status === "ready"));
  await client.send("Page.addScriptToEvaluateOnNewDocument", { source: "window.__settingsErrors=[];addEventListener('error',e=>window.__settingsErrors.push(e.message));addEventListener('unhandledrejection',e=>window.__settingsErrors.push(String(e.reason)))" });
  const post = (route, body) => json(gateway + route, { method: "POST", body: JSON.stringify(body) });
  for (const fixture of [false, true]) {
    await post("/api/registry/provider-connections", { connection_id: fixture ? "marked-connection" : "e2e-mock-user", name: fixture ? "Marked test connection" : "User-owned model", agent_runtime: "glm", provider: "fixture", protocol: "openai-compatible", base_url: "https://provider.example/v1", models: ["review-model"], default_model: "review-model", api_key: "local-fixture-only", credential_source: "managed", status: "active", metadata: fixture ? { test_fixture: "settings-integration" } : {} });
    await post("/api/agents", { agent_id: fixture ? "marked-agent" : "e2e-user-agent", name: fixture ? "Marked test Agent" : "E2E User-owned Agent", metadata: fixture ? { test_fixture: "settings-integration" } : {} });
  }
  await client.send("Page.reload");
  await wait(() => evaluate("Boolean(document.querySelector('[data-nav=\"settings\"]'))"), "reloaded");
  if (await evaluate("Boolean(document.querySelector('[data-action=\"dismiss-studio-setup\"]'))")) await click('[data-action="dismiss-studio-setup"]');
  await click('[data-nav="settings"]');
  await wait(() => evaluate("document.body.innerText.includes('Manage model')"), "Settings model card");
  assert.equal(await evaluate("Boolean(document.querySelector('#nav-panel-advanced'))"), false);
  await capture("01-settings");
  await click('[data-action="open-studio-setup"]');
  await wait(() => evaluate("Boolean(document.querySelector('.setup-modal'))"), "setup dialog");
  await capture("02-model-dialog");
  await click('[data-action="dismiss-studio-setup"]');
  await click('#nav-tab-advanced');
  const navs = await evaluate("[...document.querySelectorAll('#nav-panel-advanced [data-nav]')].map(e=>e.dataset.nav)");
  assert.deepEqual(navs, ["agents", "library", "memory", "registry", "operations"]);
  for (const [nav, title, name] of [["agents", "Agents", "03-agents"], ["library", "Workflows", "04-workflows"], ["memory", "Memory", "05-memory"], ["registry", "Connections", "06-providers"], ["operations", "Test data", "07-system"]]) {
    await click(`#nav-panel-advanced [data-nav="${nav}"]`);
    await wait(() => evaluate(`document.body.innerText.includes(${JSON.stringify(title)})`), nav);
    await capture(name);
    if (nav === "agents") {
      assert.equal(await evaluate("Boolean(document.querySelector('.agent-library-row[data-agent-id=\"e2e-user-agent\"]'))"), true);
      assert.equal(await evaluate("Boolean(document.querySelector('.agent-library-row[data-agent-id=\"marked-agent\"]'))"), false);
    }
    if (nav === "registry") {
      await click('[data-action="new-provider-connection"]');
      await wait(() => evaluate("Boolean(document.querySelector('[data-action=\"close-provider-connection-modal\"]'))"), "connection modal");
      await capture("06b-connection-dialog");
      await click('[data-action="close-provider-connection-modal"]');
    }
  }
  await click('.system-page-tabs [data-nav="dashboard"]');
  await capture("08-activity");
  await click('.system-page-tabs [data-nav="operations"]');
  await click('[data-action="confirm-test-data-archive"]');
  const preview = await evaluate("document.querySelector('.system-test-data-records').innerText");
  assert.match(preview, /marked-agent/u); assert.match(preview, /marked-connection/u);
  assert.doesNotMatch(preview, /e2e-user-agent|e2e-mock-user/u);
  const before = await json(gateway + "/api/agents/marked-agent");
  assert.equal(before.definition.status, "active");
  await capture("09-archive-preview");
  await click('[data-action="archive-test-data"]');
  await wait(() => evaluate("document.querySelector('.system-test-data')?.innerText.includes('Archived')"), "archive completed");
  const connectionList = await json(gateway + "/api/registry/provider-connections");
  assert.equal(connectionList.items.find(c => c.connection_id === "marked-connection").status, "disabled");
  assert.equal(connectionList.items.find(c => c.connection_id === "e2e-mock-user").status, "active");
  assert.equal((await json(gateway + "/api/agents/marked-agent")).definition.status, "disabled");
  assert.equal((await json(gateway + "/api/agents/e2e-user-agent")).definition.status, "active");
  assert.equal(await evaluate("Boolean(document.querySelector('[data-action=\"archive-test-data\"]'))"), false);
  evidence.checks.push("Native Electron navigation, five destinations, standalone Settings, model dialogs, explicit archive preview, no mutation before confirmation, marked-only archive, no repeat archive");
  await click('[data-nav="settings"]');
  for (const [width, height] of [[1024, 768], [1280, 720]]) {
    await client.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await capture(`10-settings-${width}`);
    assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), `no window overflow at ${width}`);
  }
  evidence.rendererErrors.push(...await evaluate("window.__settingsErrors || []"));
  await evaluate("localStorage.setItem('my-mate.ui-theme','classic')");
  await client.send("Page.reload");
  await wait(() => evaluate("document.documentElement.dataset.uiTheme === 'classic' && Boolean(document.querySelector('[data-nav=\"settings\"]'))"), "classic fallback");
  await capture("11-classic-settings");
  evidence.rendererErrors.push(...await evaluate("window.__settingsErrors || []"));
  assert.deepEqual(evidence.rendererErrors, []);
  evidence.ok = true;
} catch (error) {
  evidence.error = error.stack || String(error); process.exitCode = 1;
  if (client) { evidence.body = await evaluate("document.body.innerText").catch(() => ""); await capture("99-failure").catch(() => {}); }
} finally {
  client?.close();
  if (desktop?.pid && desktop.exitCode === null) await new Promise(resolve => { const stop = spawn("taskkill", ["/PID", String(desktop.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); stop.once("close", resolve); stop.once("error", resolve); });
  await writeFile(path.join(output, "desktop.log"), desktopLog);
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ ok: evidence.ok, output, error: evidence.error }, null, 2));
}
