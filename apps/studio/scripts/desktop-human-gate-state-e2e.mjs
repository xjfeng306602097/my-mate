import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { CdpWebSocket } from "./cdp-websocket.mjs";

// This is intentionally a production-API fixture. It owns every port and the
// Electron profile, then uses renderer CDP mouse input for each gate decision.
const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const output = path.join(root, "output", "desktop-human-gate-state-e2e", stamp);
const profile = path.join(root, "tmp", "desktop-human-gate-state-e2e", stamp, "profile");
const portBase = Number(process.env.MY_MATE_HUMAN_GATE_E2E_PORT_BASE || 20460);
const packaged = process.env.MY_MATE_E2E_PACKAGED === "1";
const gateway = `http://127.0.0.1:${portBase + 1}`;
const studio = `http://127.0.0.1:${portBase + 2}`;
const cdp = portBase + 3;
const evidence = { schema_version: 1, scope: `${packaged ? "Packaged" : "Source"} Electron; isolated profile and ports; production API fixture creation; physical renderer clicks for human-gate decisions`, profile, ports: { control_plane: portBase, gateway: portBase + 1, studio: portBase + 2, cdp }, state_coverage: [], screenshots: [], ui_actions: [], ok: false };
let desktop;
let client;
let provider;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function json(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) }, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${url} returned ${response.status}: ${(await response.text()).slice(0, 1000)}`);
  return response.json();
}
async function wait(read, label, timeout = 60_000) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { const value = await read(); if (value) return value; } catch (error) { last = error; } await delay(200); }
  throw new Error(`Timed out waiting for ${label}${last ? `: ${last.message}` : ""}`);
}
function connect(url) {
  const socket = new CdpWebSocket(url); const pending = new Map(); let id = 0;
  const ready = new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  socket.on("message", (raw) => { const message = JSON.parse(String(raw)); const item = pending.get(message.id); if (!item) return; pending.delete(message.id); clearTimeout(item.timer); message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result || {}); });
  return { ready, close: () => socket.close(), send(method, params = {}) { return new Promise((resolve, reject) => { const requestId = ++id; const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`CDP timeout: ${method}`)); }, 25_000); pending.set(requestId, { resolve, reject, timer }); socket.send(JSON.stringify({ id: requestId, method, params })); }); } };
}
async function evaluate(expression) {
  const result = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || "Renderer evaluation failed");
  return result.result?.value;
}
async function click(selector) {
  const point = await wait(() => evaluate(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => { const r=x.getBoundingClientRect(); return r.width && r.height && !x.disabled; }); if (!e) return null; e.scrollIntoView({block:'center', behavior:'instant'}); const r=e.getBoundingClientRect(), x=r.left+r.width/2, y=r.top+r.height/2; return e.contains(document.elementFromPoint(x,y)) ? {x,y} : null; })()`), `visible ${selector}`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await client.send("Input.dispatchMouseEvent", { type, ...point, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) });
}
async function shot(name) {
  const image = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const target = path.join(output, `${name}.png`); await writeFile(target, image.data, "base64"); evidence.screenshots.push(target);
}
function definition(title) {
  const now = new Date().toISOString();
  return { schema_version: 1, definition_id: `human-gate-${title}-${Date.now()}`, revision: 1, source: { kind: "manual" }, title, objective: "Exercise a stored human approval gate through the real Desktop UI.", nodes: [
    { node_id: "approval", name: "Release approval", kind: "human_gate", objective: "Wait for an operator decision.", agent_selector: null, depends_on: [], join_policy: "all", join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: { gate_type: "approval", prompt: "Approve this isolated E2E release decision.", input_schema: {}, auto_resume: true }, loop: null, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, allowed_tools: [], allowed_skills: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [], autonomy_mode: "assisted", max_tool_rounds: null, max_runtime_seconds: 60, reviewer_node_id: null, metadata: {} },
    { node_id: "end", name: "Finish", kind: "end", objective: "Finish after the decision.", agent_selector: null, depends_on: ["approval"], join_policy: "all", join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null, loop: null, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, allowed_tools: [], allowed_skills: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [], autonomy_mode: "assisted", max_tool_rounds: null, max_runtime_seconds: 60, reviewer_node_id: null, metadata: {} },
  ], edges: [], state_schema: {}, initial_state: {}, policy: { max_parallel_nodes: 1, default_timeout_seconds: 60, budget_policy: {}, approval_policy: {} }, metadata: { e2e_fixture: "production_api" }, created_at: now };
}
async function ensureFixtureOrchestrator() {
  provider = http.createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.method === "GET" && request.url === "/v1/models") return response.end(JSON.stringify({ object: "list", data: [{ id: "human-gate-fixture-model", object: "model" }] }));
    let body = ""; request.on("data", (chunk) => { body += String(chunk); }); request.on("end", () => {
      const payload = JSON.parse(body || "{}");
      const probe = (payload.tools || []).some((tool) => tool.function?.name === "my_mate_connection_probe") && !(payload.messages || []).some((message) => message.role === "tool");
      const message = probe ? { role: "assistant", content: null, tool_calls: [{ id: "fixture-probe", type: "function", function: { name: "my_mate_connection_probe", arguments: "{}" } }] } : { role: "assistant", content: "OK" };
      response.end(JSON.stringify({ model: "human-gate-fixture-model", choices: [{ message, finish_reason: probe ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise((resolve, reject) => { provider.once("error", reject); provider.listen(0, "127.0.0.1", resolve); });
  const providerUrl = `http://127.0.0.1:${provider.address().port}`;
  await json(`${gateway}/api/registry/provider-connections`, { method: "POST", body: JSON.stringify({ connection_id: "human-gate-fixture-provider", name: "Human gate E2E provider", agent_runtime: "kimi", provider: "fixture", protocol: "openai-compatible", base_url: providerUrl, models: ["human-gate-fixture-model"], default_model: "human-gate-fixture-model", api_key: "fixture-key", status: "active" }) });
  const verification = await json(`${gateway}/api/registry/provider-connections/human-gate-fixture-provider/test`, { method: "POST", body: "{}" });
  if (verification.verification?.status !== "verified") throw new Error(`Fixture Provider verification failed: ${JSON.stringify(verification)}`);
  await json(`${gateway}/api/agents`, { method: "POST", body: JSON.stringify({
    agent_id: "default-agent", name: "Isolated E2E orchestrator", description: "Compiles a human-only fixture DAG.",
    version: { role: "orchestrator", model_policy: { deployment_id: null, provider_connection_id: "human-gate-fixture-provider", model: "human-gate-fixture-model", allow_runtime_override: false }, capability_policy: { capability_tags: [], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: false, write: false, allowed_project_ids: [] } },
  }) });
}
async function createGateDag(label) {
  const created = await json(`${gateway}/api/sessions`, { method: "POST", body: JSON.stringify({ title: label, initial_message: "Run the isolated human approval gate fixture.", defer_conversation_reply: true }) });
  const sessionId = created.session.session_id;
  const proposal = await json(`${gateway}/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals`, { method: "POST", body: JSON.stringify({ source_kind: "manual", dag_definition: definition(label), inputs: { goal: label } }) });
  const confirmed = await json(`${gateway}/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals/${encodeURIComponent(proposal.proposal.proposal_id)}/confirm`, { method: "POST", body: JSON.stringify({ confirmed_by: "desktop-human-gate-state-e2e", start: false }) });
  const dagId = confirmed.agent_dag.dag_id;
  await json(`${gateway}/api/agent-dags/${encodeURIComponent(dagId)}/run`, { method: "POST", body: "{}" });
  const detail = await wait(async () => { const value = await json(`${gateway}/api/agent-dags/${encodeURIComponent(dagId)}`); return value.dag?.status === "waiting_human" && value.gates?.some((gate) => gate.status === "pending") ? value : null; }, `${label} human gate`);
  return { sessionId, dagId, gateId: detail.gates.find((gate) => gate.status === "pending").gate_id, detail };
}
async function openDag(dagId) {
  await client.send("Page.navigate", { url: `${studio}/?nav=agents` });
  await wait(() => evaluate("!!document.querySelector('[data-action=\"switch-agent-tab\"][data-tab=\"runs\"]')"), "Agents tabs");
  await click('[data-action="switch-agent-tab"][data-tab="runs"]');
  const selector = `[data-action="select-agent-dag"][data-dag-id="${dagId}"]`;
  await wait(() => evaluate(`!!document.querySelector(${JSON.stringify(selector)})`), "DAG row");
  await click(selector);
  await wait(() => evaluate(`!!document.querySelector('.agent-dag-detail[data-agent-dag-id="${dagId}"]')`), "DAG detail");
}

try {
  await mkdir(output, { recursive: true }); await mkdir(profile, { recursive: true });
  assert.ok(Number.isInteger(portBase) && portBase > 0 && portBase <= 65532 && portBase !== 6372, "Human-gate E2E requires isolated valid ports");
  for (let port = portBase; port <= portBase + 3; port += 1) {
    await new Promise((resolve, reject) => {
      const probe = net.createServer(); probe.once("error", reject);
      probe.listen(port, "127.0.0.1", () => probe.close(resolve));
    });
  }
  const env = { ...process.env, MY_MATE_DATA_DIR: path.join(profile, "runtime"), MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_PROVIDER_SECRET_KEY: "human-gate-e2e-fixture-secret-key-32", MY_MATE_DESKTOP_PORT_BASE: String(portBase), MY_MATE_DESKTOP_CDP_PORT: String(cdp), MY_MATE_DESKTOP_DISABLE_GPU: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  const executable = process.env.MY_MATE_E2E_DESKTOP_EXECUTABLE || path.join(root, "apps/desktop/node_modules/electron/dist/electron.exe");
  const launchArgs = packaged ? [`--user-data-dir=${profile}`] : [path.join(root, "apps/desktop"), `--user-data-dir=${profile}`];
  desktop = spawn(executable, launchArgs, { cwd: root, env, windowsHide: true, stdio: "ignore" });
  await wait(async () => (await readFile(path.join(profile, "logs/desktop-startup.log"), "utf8").catch(() => "")).includes("studio-loaded"), "isolated Electron startup", 120_000);
  const target = await wait(async () => (await json(`http://127.0.0.1:${cdp}/json/list`)).find((item) => item.type === "page" && item.title === "My Mate Studio"), "isolated Electron CDP", 60_000);
  client = connect(target.webSocketDebuggerUrl); await client.ready; await client.send("Page.enable"); await client.send("Runtime.enable");
  evidence.desktop = await evaluate("({ userAgent: navigator.userAgent, bridge: !!window.myMateDesktop })"); assert.ok(evidence.desktop.userAgent.includes("Electron/")); assert.equal(evidence.desktop.bridge, true);
  await ensureFixtureOrchestrator();

  const approved = await createGateDag("Approve human gate"); await openDag(approved.dagId);
  await wait(() => evaluate(`!!document.querySelector('[data-action="resolve-agent-dag-gate"][data-gate-id="${approved.gateId}"][data-approved="true"]')`), "Approve button");
  await shot("01-waiting-human-gate"); evidence.state_coverage.push({ state: "waiting_human", source: "production_api_fixture", dag_id: approved.dagId, screenshot: evidence.screenshots.at(-1), observed_ui: "Human gates pending with Approve and Reject" });
  await click(`[data-action="resolve-agent-dag-gate"][data-gate-id="${approved.gateId}"][data-approved="true"]`); evidence.ui_actions.push({ action: "approve", gate_id: approved.gateId, input: "physical_cdp_mouse" });
  const approvedResult = await wait(async () => { const value = await json(`${gateway}/api/agent-dags/${approved.dagId}`); return value.dag?.status === "completed" && value.gates?.some((gate) => gate.gate_id === approved.gateId && gate.status === "approved") ? value : null; }, "approved gate completion");
  evidence.state_coverage.push({ state: "human_gate_approved", dag_id: approved.dagId, gate_status: approvedResult.gates.find((gate) => gate.gate_id === approved.gateId).status, dag_status: approvedResult.dag.status });

  const rejected = await createGateDag("Reject human gate"); await openDag(rejected.dagId);
  await wait(() => evaluate(`!!document.querySelector('[data-action="resolve-agent-dag-gate"][data-gate-id="${rejected.gateId}"][data-approved="false"]')`), "Reject button");
  await shot("02-waiting-before-reject");
  await click(`[data-action="resolve-agent-dag-gate"][data-gate-id="${rejected.gateId}"][data-approved="false"]`); evidence.ui_actions.push({ action: "reject", gate_id: rejected.gateId, input: "physical_cdp_mouse" });
  const rejectedResult = await wait(async () => { const value = await json(`${gateway}/api/agent-dags/${rejected.dagId}`); return value.gates?.some((gate) => gate.gate_id === rejected.gateId && gate.status === "rejected") ? value : null; }, "rejected gate persistence");
  await openDag(rejected.dagId); await shot("03-rejected-human-gate");
  evidence.state_coverage.push({ state: "human_gate_rejected", dag_id: rejected.dagId, gate_status: rejectedResult.gates.find((gate) => gate.gate_id === rejected.gateId).status, dag_status: rejectedResult.dag.status, screenshot: evidence.screenshots.at(-1) });
  evidence.uncovered_states = [{ state: "awaiting_acceptance", reason: "This release candidate has no isolated Electron fixture that produces a completed execution contract with outstanding acceptance; it was not simulated or inferred from DOM state." }, { state: "blocked", reason: "Human-gate rejection persisted as the product's rejected gate/DAG result. No separate backend Blocked projection was observed in this run." }];
  evidence.ok = true;
} catch (error) {
  evidence.error = error.stack || String(error); if (client) { evidence.body_text = await evaluate("document.body.innerText").catch(() => ""); await shot("99-failure").catch(() => null); } process.exitCode = 1;
} finally {
  client?.close();
  if (desktop?.pid && desktop.exitCode === null) await new Promise((resolve) => { const child = spawn("taskkill", ["/PID", String(desktop.pid), "/T", "/F"], { windowsHide: true }); child.once("close", resolve); child.once("error", resolve); });
  if (provider) await new Promise((resolve) => provider.close(resolve));
  await writeFile(path.join(output, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ ok: evidence.ok, evidence: path.join(output, "evidence.json"), error: evidence.error || null }, null, 2));
}
