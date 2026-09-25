import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CdpWebSocket as WebSocket } from "./cdp-websocket.mjs";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const output = path.join(root, "output", "studio-browser-real-e2e", stamp);
const data = path.join(root, "tmp", "studio-browser-real-e2e", stamp);
const fixturePort = 4630, studioPort = 4610, cdpPort = 4673;
const fixture = `http://127.0.0.1:${fixturePort}`, studio = `http://127.0.0.1:${studioPort}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function json(url, options = {}) { const r = await fetch(url, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) }, signal: AbortSignal.timeout(15_000) }); if (!r.ok) throw new Error(`${url}: ${r.status} ${await r.text()}`); return r.json(); }
async function wait(read, label) { const end = Date.now() + 30_000; let last; while (Date.now() < end) { try { const value = await read(); if (value) return value; } catch (e) { last = e; } await delay(150); } throw new Error(`Timeout ${label}: ${last?.message || ""}`); }
function cdp(url) { const ws = new WebSocket(url), pending = new Map(); let n = 0; const ready = new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error("CDP connect timeout")), 10_000); ws.once("open", () => { clearTimeout(timer); resolve(); }); ws.once("error", reject); }); ws.on("message", (raw) => { const m = JSON.parse(String(raw)), entry = pending.get(m.id); if (!entry) return; pending.delete(m.id); clearTimeout(entry.timer); m.error ? entry.reject(new Error(m.error.message)) : entry.resolve(m.result || {}); }); return { ready, close: () => ws.close(), send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++n, timer = setTimeout(() => reject(new Error(`CDP ${method} timeout`)), 30_000); pending.set(id, { resolve, reject, timer }); ws.send(JSON.stringify({ id, method, params })); }); } }; }
async function evalPage(client, expression) { const r = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text); return r.result?.value; }
async function click(client, selector) { const p = await wait(() => evalPage(client, `(() => { const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>{const r=x.getBoundingClientRect(),s=getComputedStyle(x);return r.width&&r.height&&s.display!=='none'&&s.visibility!=='hidden'});if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return {x,y,disabled:e.matches(':disabled'),hit:!!h&&e.contains(h)};})()`), selector); assert.equal(p.disabled, false); assert.equal(p.hit, true, `${selector} obstructed`); for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await client.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, ...(type === "mousePressed" || type === "mouseReleased" ? { button: "left", clickCount: 1 } : {}) }); }
async function type(client, selector, value) { await click(client, selector); await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2 }); await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2 }); await client.send("Input.insertText", { text: value }); await wait(() => evalPage(client, `document.querySelector(${JSON.stringify(selector)})?.value===${JSON.stringify(value)}`), "typed task"); }
async function shot(client, name, evidence) { const png = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true }); await writeFile(path.join(output, `${name}.png`), Buffer.from(png.data, "base64")); evidence.screenshots.push(path.join(output, `${name}.png`)); }
async function taskkill(pid) {
  return new Promise((resolve, reject) => execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 }, (error, stdout, stderr) => error ? reject(new Error(`${error.message}: ${stderr || stdout}`)) : resolve()));
}
async function stop(child, name) {
  if (!child) return { name, pid: null, ok: true, skipped: true };
  if (child.exitCode !== null) return { name, pid: child.pid, ok: true, already_exited: true };
  try {
    await taskkill(child.pid);
    const exited = await Promise.race([new Promise((resolve) => child.once("exit", () => resolve(true))), delay(2_000).then(() => false)]);
    if (!exited && child.exitCode === null) throw new Error("process did not exit after taskkill");
    return { name, pid: child.pid, ok: true };
  } catch (error) {
    return { name, pid: child.pid, ok: false, error: error.message || String(error) };
  }
}
async function assertPortsAvailable(ports) { for (const port of ports) await new Promise((resolve, reject) => { const server = net.createServer(); server.once("error", () => reject(new Error(`Port ${port} is already in use.`))); server.listen(port, "127.0.0.1", () => server.close(resolve)); }); }
async function openDag(client, dagId) { await evalPage(client, `location.href='${studio}/?nav=agents'`); await wait(() => evalPage(client, `!!document.querySelector('[data-action="switch-agent-tab"][data-tab="runs"]')`), "Agent Activity tab"); await click(client, '[data-action="switch-agent-tab"][data-tab="runs"]'); await wait(() => evalPage(client, `!!document.querySelector('[data-action="select-agent-dag"][data-dag-id="${dagId}"]')`), "DAG row"); await click(client, `[data-action="select-agent-dag"][data-dag-id="${dagId}"]`); }
async function assertNavigationFits(client, label, evidence) { const result = await evalPage(client, `(() => { const failures=[]; for (const button of document.querySelectorAll('button')) { const label=(button.innerText||'').trim(); if (!label) continue; const range=document.createRange(); range.selectNodeContents(button); const r=range.getBoundingClientRect(), b=button.getBoundingClientRect(); if (r.width && r.height && (r.left < b.left-.5 || r.right > b.right+.5 || r.top < b.top-.5 || r.bottom > b.bottom+.5)) failures.push({label, text:[r.left,r.top,r.right,r.bottom], button:[b.left,b.top,b.right,b.bottom]}); } return {button_count:document.querySelectorAll('button').length, failures}; })()`); assert.equal(result.failures.length, 0, `${label} navigation labels or badges overflow their buttons`); evidence.navigation_bounds ??= {}; evidence.navigation_bounds[label] = result; }

async function assertNarrowTaskStart(client, evidence) {
  await wait(() => evalPage(client, `document.querySelector('.task-start-context')?.textContent.includes('fixture-model')`), "verified model in new task composer");
  await client.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  const controls = await wait(() => evalPage(client, `(() => {
    const input = document.querySelector('textarea[data-field="planner.intent"]');
    const send = document.querySelector('.task-start-button');
    const toggle = document.querySelector('[data-action="toggle-workspace-navigation"]');
    if (!input || !send) return null;
    const bounds = element => { const r = element.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { top: r.top, bottom: r.bottom, width: r.width, height: r.height, hit: !!hit && element.contains(hit) }; };
    const starterOverlaps = [...document.querySelectorAll('.task-start-suggestion')].filter(card => {
      const icon = card.querySelector('.task-start-suggestion-icon').getBoundingClientRect();
      const text = card.querySelector('span:last-child').getBoundingClientRect();
      return icon.width && icon.height && icon.left < text.right && icon.right > text.left && icon.top < text.bottom && icon.bottom > text.top;
    }).map(card => card.innerText);
    return { input: bounds(input), send: bounds(send), navigation: toggle?.getAttribute('aria-expanded') ?? null, viewport: { width: innerWidth, height: innerHeight }, horizontal_overflow: document.documentElement.scrollWidth > innerWidth + 1, starter_overlaps: starterOverlaps };
  })()`), "narrow new task controls");
  for (const name of ["input", "send"]) {
    assert.ok(controls[name].height && controls[name].top >= 0 && controls[name].bottom <= controls.viewport.height && controls[name].hit, `${name} is not reachable in the first narrow viewport: ${JSON.stringify(controls)}`);
  }
  assert.equal(controls.horizontal_overflow, false);
  assert.deepEqual(controls.starter_overlaps, [], "Starter icons overlap their text");
  // The workspace tree belongs to the Electron host. Browser-only fixtures
  // must not claim to have exercised its toggle or keyboard focus handling.
  evidence.narrow_new_task_controls = { ...controls, desktop_navigation_verified: false };
  await shot(client, "00-narrow-new-task", evidence);
  await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
}

await mkdir(output, { recursive: true }); await mkdir(data, { recursive: true });
await assertPortsAvailable([fixturePort, 4631, studioPort, cdpPort]);
const evidence = { scope: "Studio browser with real createApp/store routes", data_dir: data, fixture_setup: ["seed provider/agents", "seed gate DAG", "seed failed DAG"], ui_actions: [], attempted_ui_actions: [], screenshots: [], diagnostics: {} };
let backend, frontend, edge, client;
let backendLog = "", frontendLog = "";
const startBackend = async () => { const tsx = pathToFileURL(path.join(root, "services", "control-plane", "node_modules", "tsx", "dist", "loader.mjs")).href; backend = spawn(process.execPath, ["--experimental-sqlite", "--import", tsx, path.join(root, "apps/studio/scripts/studio-browser-real-fixture.ts")], { cwd: root, windowsHide: true, env: { ...process.env, MY_MATE_STUDIO_BROWSER_E2E_DATA_DIR: data, MY_MATE_STUDIO_BROWSER_E2E_FIXTURE_PORT: String(fixturePort), MY_MATE_STUDIO_BROWSER_E2E_PROVIDER_PORT: "4631" }, stdio: ["ignore", "pipe", "pipe"] }); backend.stdout.on("data", (x) => { backendLog += x; }); backend.stderr.on("data", (x) => { backendLog += x; }); await wait(async () => (await fetch(`${fixture}/health`, { signal: AbortSignal.timeout(1_000) })).ok, "real createApp"); };
try {
  await startBackend(); const initialFixture = await json(`${fixture}/__e2e/identity`); assert.equal(initialFixture.pid, backend.pid, "Fixture identity PID does not match its child process"); assert.equal(initialFixture.data_dir, data, "Fixture identity data directory is not isolated"); evidence.fixture_identity = { initial: initialFixture };
  frontend = spawn(process.execPath, ["server.mjs"], { cwd: path.join(root, "apps/studio"), windowsHide: true, env: { ...process.env, PORT: String(studioPort), MY_MATE_API_GATEWAY_BASE_URL: fixture }, stdio: ["ignore", "pipe", "pipe"] }); frontend.stdout.on("data", (x) => { frontendLog += x; }); frontend.stderr.on("data", (x) => { frontendLog += x; });
  await wait(async () => (await fetch(studio, { signal: AbortSignal.timeout(1_000) })).ok, "Studio");
  edge = spawn("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", [`--remote-debugging-port=${cdpPort}`, "--headless=new", "--disable-gpu", `--user-data-dir=${path.join(data, "edge")}`, studio], { windowsHide: true, stdio: "ignore" });
  const target = await wait(async () => (await json(`http://127.0.0.1:${cdpPort}/json/list`)).find((x) => x.type === "page" && x.url.startsWith(studio)), "Edge"); client = cdp(target.webSocketDebuggerUrl); await client.ready; await client.send("Page.enable"); await client.send("Runtime.enable"); await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
  await wait(() => evalPage(client, `!!document.querySelector('textarea[data-field="planner.intent"]')`), "composer"); await assertNarrowTaskStart(client, evidence); await type(client, 'textarea[data-field="planner.intent"]', "Create a mission through the real Studio UI."); await delay(500); evidence.attempted_ui_actions.push("create_session"); await click(client, '[data-action="orchestrator-send-message"]');
  const session = await wait(async () => { const r = await json(`${fixture}/api/sessions?projection=compact`); return r.items?.[0]; }, "UI-created session"); evidence.ui_actions.push("create_session"); const sessionId = session.session_id;
  const gate = await json(`${fixture}/__e2e/seed-gate`, { method: "POST", body: JSON.stringify({ session_id: sessionId }) }); await openDag(client, gate.dag_id);
  await wait(() => evalPage(client, `!!document.querySelector('[data-action="resolve-agent-dag-gate"][data-gate-id="${gate.gate_id}"]')`), "gate UI"); const before = await json(`${fixture}/__e2e/state/${gate.dag_id}`); assert.equal(before.dag.nodes.find((n) => n.name === "Reviewer").status, "queued"); await shot(client, "01-gate-blocks-reviewer", evidence);
  const callsBeforeGate = (await json(`${fixture}/__e2e/provider-calls`)).items.length;
  evidence.attempted_ui_actions.push("approve_gate"); await click(client, `[data-action="resolve-agent-dag-gate"][data-gate-id="${gate.gate_id}"][data-approved="true"]`); const approvedGate = await wait(async () => { const state = await json(`${fixture}/__e2e/state/${gate.dag_id}`); return state.gates.find((item) => item.gate_id === gate.gate_id)?.status === "approved" && state.dag.nodes.find((n) => n.name === "Reviewer")?.status === "completed" ? state : null; }, "approved Human Gate and completed Reviewer"); assert.equal(approvedGate.dag.status, "completed"); evidence.ui_actions.push("approve_gate");
  const callsAfterGate = (await json(`${fixture}/__e2e/provider-calls`)).items; assert.equal(callsBeforeGate, 0, "Reviewer provider turn started before Human Gate approval"); assert.ok(callsAfterGate.length > callsBeforeGate, "Reviewer provider turn did not run after Human Gate approval"); evidence.provider_calls = { before_gate: callsBeforeGate, after_gate: callsAfterGate };
  const failed = await json(`${fixture}/__e2e/seed-failed`, { method: "POST", body: JSON.stringify({ session_id: sessionId }) }); await wait(async () => (await json(`${fixture}/__e2e/state/${failed.dag_id}`)).dag.status === "failed", "real terminal failure"); await openDag(client, failed.dag_id); await wait(() => evalPage(client, `!!document.querySelector('[data-action="retry-agent-dag"]')`), "retry control"); await shot(client, "02-failed-recovery", evidence);
  const retryBefore = { state: await json(`${fixture}/__e2e/state/${failed.dag_id}`), provider_calls: await json(`${fixture}/__e2e/provider-calls`) }; await json(`${fixture}/__e2e/allow-recovery`, { method: "POST", body: "{}" }); evidence.attempted_ui_actions.push("retry_failed_dag"); await click(client, '[data-action="retry-agent-dag"]'); const retryAfter = await wait(async () => { const state = await json(`${fixture}/__e2e/state/${failed.dag_id}`); return state.dag.status === "completed" ? { state, provider_calls: await json(`${fixture}/__e2e/provider-calls`) } : null; }, "real retry completion"); assert.ok(retryAfter.provider_calls.items.length > retryBefore.provider_calls.items.length, "Retry did not call the local provider"); assert.equal(retryAfter.state.dag.nodes[0].metadata.execution_generation, retryBefore.state.dag.nodes[0].metadata.execution_generation + 1, "Retry did not advance the worker attempt"); evidence.retry = { before: { status: retryBefore.state.dag.status, node: retryBefore.state.dag.nodes[0], provider_call_count: retryBefore.provider_calls.items.length }, after: { status: retryAfter.state.dag.status, node: retryAfter.state.dag.nodes[0], provider_call_count: retryAfter.provider_calls.items.length } }; evidence.ui_actions.push("retry_failed_dag");
  const cancellable = await json(`${fixture}/__e2e/seed-cancellable`, { method: "POST", body: JSON.stringify({ session_id: sessionId }) });
  await openDag(client, cancellable.dag_id); await click(client, 'details.execution-control-more > summary'); evidence.attempted_ui_actions.push("cancel_dag"); await click(client, '[data-action="cancel-agent-dag"]'); await wait(async () => (await json(`${fixture}/__e2e/state/${cancellable.dag_id}`)).dag.status === "cancelled", "real cancellation"); evidence.ui_actions.push("cancel_dag"); await shot(client, "03-cancelled", evidence);
  await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false }); await assertNavigationFits(client, "desktop_1440x960", evidence); await shot(client, "04-navigation-desktop", evidence);
  await client.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }); await delay(250); await assertNavigationFits(client, "mobile_390x844", evidence); await shot(client, "05-navigation-mobile", evidence);
  const timeOrigin = await evalPage(client, "performance.timeOrigin"); const restartStop = await stop(backend, "fixture-restart"); assert.equal(restartStop.ok, true, restartStop.error || "Fixture did not stop before restart"); await startBackend(); const restartedFixture = await json(`${fixture}/__e2e/identity`); assert.equal(restartedFixture.pid, backend.pid, "Restarted fixture identity PID does not match its child process"); assert.equal(restartedFixture.data_dir, data, "Restarted fixture data directory is not isolated"); assert.notEqual(restartedFixture.pid, initialFixture.pid, "Fixture restart reused the original process"); await client.send("Page.reload"); await wait(() => evalPage(client, `document.readyState === 'complete' && performance.timeOrigin !== ${JSON.stringify(timeOrigin)}`), "Studio reload after backend restart");
  const restarted = await Promise.all([json(`${fixture}/__e2e/state/${gate.dag_id}`), json(`${fixture}/__e2e/state/${failed.dag_id}`), json(`${fixture}/__e2e/state/${cancellable.dag_id}`)]); assert.deepEqual(restarted.map((state) => state.dag.status), ["completed", "completed", "cancelled"], "terminal DAG state did not persist across createApp restart"); assert.equal(restarted[0].gates.find((item) => item.gate_id === gate.gate_id)?.status, "approved"); assert.deepEqual(restarted.map((state) => state.dag.nodes.map((node) => node.status)), [["completed", "completed"], ["completed", "completed"], ["cancelled", "cancelled"]]); assert.equal(restarted[1].dag.nodes[0].metadata.execution_generation, retryAfter.state.dag.nodes[0].metadata.execution_generation, "Restart changed the completed retry attempt"); for (const [dagId, status] of [[gate.dag_id, "completed"], [failed.dag_id, "completed"], [cancellable.dag_id, "cancelled"]]) { await openDag(client, dagId); await wait(() => evalPage(client, `document.querySelector('[data-agent-dag-id="${dagId}"] .agent-dag-detail-header .panel-actions > .badge')?.textContent.trim() === ${JSON.stringify(status)}`), `persisted ${status} DAG badge in Studio`); } evidence.restart_persistence = { verified: true, initial_pid: initialFixture.pid, restarted_pid: restartedFixture.pid, statuses: restarted.map((state) => state.dag.status), dag_nodes: restarted.map((state) => state.dag.nodes.map((node) => ({ name: node.name, status: node.status, attempts: node.metadata.execution_generation || 0 }))) };
  evidence.ok = true;
} catch (error) { evidence.ok = false; evidence.error = error.stack || String(error); if (client) { await shot(client, "99-failure", evidence).catch(() => null); evidence.diagnostics.body_text = String(await evalPage(client, "document.body.innerText").catch(() => "")).slice(0, 12000); evidence.diagnostics.resources = await evalPage(client, "performance.getEntriesByType('resource').map(x=>x.name).filter(x=>x.includes('/api/')).slice(-100)").catch(() => []); } await writeFile(path.join(output, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`); throw error; }
finally {
  client?.close();
  evidence.cleanup = await Promise.all([
    stop(edge, "edge"),
    stop(frontend, "studio"),
    stop(backend, "fixture"),
  ]);
  const failedCleanup = evidence.cleanup.filter((item) => !item.ok);
  if (failedCleanup.length) {
    evidence.ok = false;
    evidence.error ||= `Cleanup failed: ${failedCleanup.map((item) => item.name).join(", ")}`;
    process.exitCode = 1;
  }
  await writeFile(path.join(output, "backend.log"), backendLog);
  await writeFile(path.join(output, "studio.log"), frontendLog);
  await writeFile(path.join(output, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify(evidence, null, 2));
}
