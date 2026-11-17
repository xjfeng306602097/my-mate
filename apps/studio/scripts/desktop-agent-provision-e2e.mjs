import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { CdpWebSocket } from "./cdp-websocket.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const portBase = Number(process.env.MY_MATE_AGENT_PROVISION_PORT_BASE || 24760);
const profile = path.join(root, "tmp/desktop-agent-provision-e2e", stamp, "profile");
const runtime = path.join(profile, "runtime");
const workspace = path.join(root, "tmp/desktop-agent-provision-e2e", stamp, "workspace");
const output = path.join(root, "output/desktop-agent-provision-e2e", stamp);
const gateway = `http://127.0.0.1:${portBase + 1}`;
const studio = `http://127.0.0.1:${portBase + 2}`;
const cdp = `http://127.0.0.1:${portBase + 3}`;
const providers = [
  { id: "agent-provision-astra", name: "Astra E2E", model: "gpt-6-astra", provider: "openai" },
  { id: "agent-provision-deepseek", name: "DeepSeek E2E", model: "deepseek-flash", provider: "deepseek" },
  { id: "agent-provision-terra", name: "Terra E2E", model: "gpt-5.6-terra", provider: "openai" },
];
const evidence = { scope: "Source Electron, isolated profile/services, local deterministic Provider; no user profile or external Provider calls", ports: { control_plane: portBase, gateway: portBase + 1, studio: portBase + 2, cdp: portBase + 3 }, providers: providers.map(({ id, model }) => ({ connection_id: id, model })), provider_calls: [], steps: [], screenshots: [] };
let desktop;
let providerServer;
let client;
let logs = "";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function json(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { "content-type": "application/json", ...options.headers }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${url}: ${response.status} ${(await response.text()).slice(0, 800)}`);
  return response.json();
}
async function wait(read, label, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try { const value = await read(); if (value) return value; } catch (error) { lastError = error; }
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}
function connect(url) {
  const socket = new CdpWebSocket(url), pending = new Map();
  let nextId = 0;
  const ready = new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id); clearTimeout(item.timer);
    message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result || {});
  });
  return { ready, close: () => socket.close(), send(method, params = {}) { return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 30_000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  }); } };
}
async function evaluate(expression) {
  const result = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
async function click(selector) {
  const point = await wait(() => evaluate(`(() => { const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>{const r=x.getBoundingClientRect();return r.width&&r.height&&!x.disabled});if(!e)return null;e.scrollIntoView({block:'center',behavior:'instant'});const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;return document.elementFromPoint(x,y)?.closest(${JSON.stringify(selector)})?{x,y}:null;})()`), `visible control ${selector}`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await client.send("Input.dispatchMouseEvent", { type, ...point, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) });
}
async function type(selector, value) {
  await click(selector);
  await wait(() => evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`), `focus ${selector}`);
  await client.send("Input.insertText", { text: value });
  await wait(() => evaluate(`document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`), `input ${selector}`);
}
async function capture(name) {
  const image = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const file = path.join(output, `${name}.png`);
  await writeFile(file, image.data, "base64"); evidence.screenshots.push(file);
}
function openAiResponse(payload, call = null, content = "") {
  if (!payload.stream) return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ choices: [{ message: { role: "assistant", content: call ? null : content, ...(call ? { tool_calls: [call] } : {}) }, finish_reason: call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 30, completion_tokens: 20 } }) };
  const chunks = call
    ? [
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.function.name, arguments: "" } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: call.function.arguments } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 30, completion_tokens: 20 } },
      ]
    : [{ choices: [{ index: 0, delta: { content }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 20 } }];
  return { status: 200, headers: { "content-type": "text/event-stream" }, body: chunks.map((chunk) => `data: ${JSON.stringify({ id: "agent-provision-e2e", object: "chat.completion.chunk", model: payload.model, ...chunk })}\n\n`).join("") + "data: [DONE]\n\n" };
}
function toolCall(name, args, id = name) { return { id, type: "function", function: { name, arguments: JSON.stringify(args) } }; }
function resultObject(value) {
  if (typeof value === "string") {
    try { return resultObject(JSON.parse(value)); } catch { return null; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.agent_id === "string" || value.ok === true) return value;
  for (const key of ["result", "output", "data", "content"]) {
    const nested = resultObject(value[key]);
    if (nested) return nested;
  }
  return null;
}
function deterministicReply(payload) {
  const model = String(payload.model || "");
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const toolResults = messages.filter((message) => message.role === "tool");
  const has = (name) => toolResults.some((message) => message.name === name);
  const isProbeContinuation = messages.some((message) => message.role === "assistant" && (message.tool_calls || []).some((call) => call.function?.name === "my_mate_connection_probe"));
  if (isProbeContinuation && toolResults.length) return openAiResponse(payload, null, "OK");
  if ((payload.tools || []).some((tool) => tool.function?.name === "my_mate_connection_probe") && !has("my_mate_connection_probe")) {
    evidence.provider_calls.push({ model, probe: true });
    return openAiResponse(payload, toolCall("my_mate_connection_probe", {}, "probe"));
  }
  if (model !== "gpt-6-astra") {
    evidence.provider_calls.push({ model, task_agent: true });
    return openAiResponse(payload, null, JSON.stringify({ status: "completed", summary: `Result from ${model}.`, findings: [`verified_route:${model}`], evidence: [] }));
  }
  const exposedTools = new Set((payload.tools || []).map((tool) => tool.function?.name).filter(Boolean));
  evidence.provider_calls.push({ model, exposed_tools: [...exposedTools], history: messages.map((message) => ({ role: message.role, name: message.name || null, tool_call_id: message.tool_call_id || null, content: String(message.content || "").slice(0, 600) })) });
  writeFileSync(path.join(output, "provider-trace.json"), JSON.stringify(evidence.provider_calls, null, 2));
  let call = null;
  const successful = toolResults.filter((message) => resultObject(message.content)?.ok === true || Boolean(resultObject(message.content)?.agent_id));
  const successfulCapabilities = successful.length > 0;
  if (!successfulCapabilities && exposedTools.has("agent_capabilities")) call = toolCall("agent_capabilities", {}, "list-capabilities");
  else {
    const provisionResults = successful.map((message) => resultObject(message.content)).filter((result) => result?.agent_id);
    const provisionIndex = provisionResults.length;
    if (provisionIndex < 2 && exposedTools.has("agent_provision")) {
    const provider = providers[provisionIndex + 1];
    call = toolCall("agent_provision", {
      name: provisionIndex === 0 ? "DeepSeek analyst" : "Terra reviewer",
      objective: provisionIndex === 0 ? "Produce a concise independent analysis." : "Review the first analysis and return a short verification note.",
      provider_connection_id: provider.id,
      model: provider.model,
      role: "specialist",
      capabilities: { tools: [], skills: [], plugins: [] },
      idempotency_key: `provider-e2e-${provisionIndex + 1}`,
    }, `provision-${provisionIndex + 1}`);
    } else if (provisionResults.length === 2 && exposedTools.has("dag_propose")) {
    const ids = provisionResults.map((result) => result.agent_id || null);
    if (ids.some((id) => !id)) throw new Error(`Provision results did not contain agent_id: ${JSON.stringify(provisionResults)}`);
    call = toolCall("dag_propose", {
      title: "Heterogeneous Provider routing E2E",
      objective: "Run two independent Agent tasks with distinct pinned Provider and model routes, then return their results.",
      idempotency_key: "heterogeneous-provider-e2e",
      nodes: [
        { node_id: "deepseek", name: "DeepSeek analysis", kind: "agent_task", objective: "Return a concise independent analysis using only the supplied task context.", agent_id: ids[0], role: "specialist", depends_on: [] },
        { node_id: "terra", name: "Terra review", kind: "agent_task", objective: "Return a short verification note for this independent task using only the supplied task context.", agent_id: ids[1], role: "specialist", depends_on: [] },
      ],
    }, "propose-dag");
    }
  }
  evidence.provider_calls.push({ model, tool: call?.function.name || null });
  return openAiResponse(payload, call, "The multi-model DAG proposal is ready for review.");
}
async function startProvider() {
  providerServer = http.createServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: providers.map((item) => ({ id: item.model, object: "model" })) }));
      return;
    }
    let body = "";
    request.on("data", (chunk) => body += String(chunk));
    request.on("end", () => {
      try {
        const result = deterministicReply(JSON.parse(body || "{}"));
        response.writeHead(result.status, result.headers); response.end(result.body);
      } catch (error) {
        evidence.provider_errors = [...(evidence.provider_errors || []), { message: error.message, model: (() => { try { return JSON.parse(body || "{}").model; } catch { return null; } })() }];
        writeFileSync(path.join(output, "provider-trace.json"), JSON.stringify({ calls: evidence.provider_calls, errors: evidence.provider_errors }, null, 2));
        response.writeHead(500, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: error.message } }));
      }
    });
  });
  await new Promise((resolve, reject) => { providerServer.once("error", reject); providerServer.listen(0, "127.0.0.1", resolve); });
  return `http://127.0.0.1:${providerServer.address().port}`;
}

try {
  await Promise.all([mkdir(output, { recursive: true }), mkdir(profile, { recursive: true }), mkdir(workspace, { recursive: true })]);
  await writeFile(path.join(profile, "workspace-projects.json"), JSON.stringify({ activeProjectId: "agent-provision-e2e", projects: [{ projectId: "agent-provision-e2e", capabilityId: "agent-provision-e2e-capability", rootPath: workspace, name: "Agent Provision E2E", outputRelativePath: "outputs", archived: false, createdAt: new Date().toISOString() }] }));
  const env = { ...process.env, MY_MATE_DATA_DIR: runtime, MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_PROVIDER_SECRET_KEY: "agent-provision-e2e-secret-key-at-least-32", MY_MATE_DESKTOP_PORT_BASE: String(portBase), MY_MATE_DESKTOP_CDP_PORT: String(portBase + 3), MY_MATE_DESKTOP_DISABLE_GPU: "1", MY_MATE_DESKTOP_E2E_AUTO_APPROVE: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = spawn(path.join(root, "apps/desktop/node_modules/electron/dist/electron.exe"), [path.join(root, "apps/desktop"), `--user-data-dir=${profile}`], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  desktop.stdout.on("data", (chunk) => logs += String(chunk)); desktop.stderr.on("data", (chunk) => logs += String(chunk));
  desktop.once("error", (error) => logs += `\nSPAWN_ERROR: ${error.message}`);
  await wait(() => fetch(`${cdp}/json/list`).then((response) => response.ok), "isolated Electron CDP", 120_000);
  const target = await wait(async () => (await json(`${cdp}/json/list`)).find((item) => item.type === "page" && item.title === "My Mate Studio"), "Electron Studio page", 60_000);
  client = connect(target.webSocketDebuggerUrl); await client.ready; await client.send("Page.enable"); await client.send("Page.bringToFront");
  const desktopInfo = await evaluate("(async()=>({electron:navigator.userAgent.includes('Electron/'),bridge:!!window.myMateDesktop,services:await window.myMateDesktop.getServiceStatus()}))()");
  assert.equal(desktopInfo.electron, true); assert.equal(desktopInfo.bridge, true);
  assert.ok(desktopInfo.services.every((service) => service.managed && service.status === "ready"), JSON.stringify(desktopInfo.services));
  evidence.desktop = desktopInfo;
  const providerUrl = await startProvider();
  const workspaceList = await json(`${gateway}/api/workspaces`);
  assert.ok((workspaceList.items || []).some((item) => item.workspace_id === "default"), "The isolated Desktop must expose its automatically provisioned default workspace.");
  for (const provider of providers) {
    await json(`${gateway}/api/registry/provider-connections`, { method: "POST", body: JSON.stringify({ connection_id: provider.id, name: provider.name, agent_runtime: "codex", provider: provider.provider, protocol: "openai-compatible", base_url: providerUrl, models: [provider.model], default_model: provider.model, max_input_tokens: 65536, max_output_tokens: 4096, max_tool_rounds: 12, api_key: "local-only-agent-provision-fixture-key", status: "active" }) });
    const verified = await json(`${gateway}/api/registry/provider-connections/${provider.id}/test`, { method: "POST" });
    assert.equal(verified.verification.status, "verified", JSON.stringify(verified.verification));
  }
  await client.send("Page.reload");
  await wait(() => evaluate(`!!document.querySelector('[data-action="select-conversation-model"][data-connection-id="${providers[0].id}"][data-model="${providers[0].model}"]')`), "Astra model picker option");
  await click(".task-chat-model-picker > summary");
  await click(`[data-action="select-conversation-model"][data-connection-id="${providers[0].id}"][data-model="${providers[0].model}"]`);
  const prompt = "Create parallel sibling tasks in a durable DAG: an independent concise analysis and an independent verification note. Use specialist Agents in sibling nodes. Create a task Agent bound to the verified deepseek-flash Provider and another task Agent bound to the verified gpt-5.6-terra Provider. Give each only the capabilities it needs and wait for me to approve the proposal.";
  await type('[aria-label="Task description"]', prompt);
  await click('[data-action="orchestrator-send-message"]');
  const sessionId = await wait(() => evaluate("new URL(location.href).searchParams.get('session')"), "Task created through Desktop");
  evidence.session_id = sessionId;
  const proposal = await wait(async () => {
    const value = await json(`${gateway}/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals`);
    const result = (value.items || []).find((item) => ["review_ready", "draft", "rejected"].includes(item.status));
    return result || null;
  }, "DAG proposal from the Desktop task", 240_000);
  const proposalDetail = await json(`${gateway}/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals/${encodeURIComponent(proposal.proposal_id)}`);
  const fullProposal = proposalDetail.proposal || proposal;
  assert.equal(fullProposal.status, "review_ready", JSON.stringify(fullProposal.warnings || []));
  const proposalNodes = fullProposal.dag_definition.nodes.filter((node) => node.agent_selector?.agent_id);
  assert.equal(proposalNodes.length, 2);
  const createdIds = proposalNodes.map((node) => node.agent_selector.agent_id);
  const provisionedAgents = await json(`${gateway}/api/agent-catalog`);
  const taskAgentRows = provisionedAgents.items.filter((item) => createdIds.includes(item.agent_id));
  assert.equal(taskAgentRows.length, 0, "Task-scoped Agents must not leak into the global catalog.");
  evidence.proposal = { proposal_id: proposal.proposal_id, status: fullProposal.status, assignments: proposalNodes.map((node) => ({ node_id: node.node_id, agent_id: node.agent_selector.agent_id, model: fullProposal.assignments.find((item) => item.node_id === node.node_id)?.model })) };
  await capture("01-review-ready");
  const reviewTrigger = '.task-execution-center-trigger[data-action="review-task-plan"]';
  if (!(await evaluate("!!document.querySelector('[data-action=\"confirm-dag-proposal\"]')"))) await click(reviewTrigger);
  await wait(() => evaluate("!!document.querySelector('[data-action=\"confirm-dag-proposal\"]')"), "proposal approval control");
  await click('[data-action="confirm-dag-proposal"]');
  const started = await wait(async () => {
    const detail = await json(`${gateway}/api/sessions/${encodeURIComponent(sessionId)}`);
    return detail.agent_dag?.dag_id ? detail : null;
  }, "confirmed DAG started from Desktop", 120_000);
  evidence.dag_id = started.agent_dag.dag_id;
  const terminal = await wait(async () => {
    const detail = await json(`${gateway}/api/agent-dags/${encodeURIComponent(evidence.dag_id)}`);
    return ["completed", "failed", "cancelled"].includes(detail.dag?.status) ? detail : null;
  }, "DAG execution terminal state", 180_000);
  assert.equal(terminal.dag.status, "completed", JSON.stringify(terminal.dag));
  const routes = terminal.dag.nodes.filter((node) => node.binding_snapshot?.agent_id && createdIds.includes(node.binding_snapshot.agent_id)).map((node) => ({ node_id: node.node_id, agent_id: node.binding_snapshot.agent_id, provider_connection_id: node.binding_snapshot.provider_connection_id, model: node.binding_snapshot.model, status: node.status }));
  assert.equal(routes.length, 2);
  assert.deepEqual(new Set(routes.map((route) => route.model)), new Set(["deepseek-flash", "gpt-5.6-terra"]));
  assert.equal(routes.every((route) => route.status === "completed"), true);
  evidence.routes = routes;
  evidence.provider_calls = evidence.provider_calls.filter((call) => call.task_agent || call.tool || call.probe);
  assert.ok(evidence.provider_calls.some((call) => call.model === "gpt-6-astra"));
  assert.ok(evidence.provider_calls.some((call) => call.model === "deepseek-flash"));
  assert.ok(evidence.provider_calls.some((call) => call.model === "gpt-5.6-terra"));
  await wait(() => evaluate("!document.querySelector('.orchestrator-message.streaming')"), "Desktop renderer stops its running state");
  const ui = await evaluate("({title:document.querySelector('.task-header-title-row')?.innerText||'',running:!!document.querySelector('.orchestrator-message.streaming,.is-running')})");
  assert.equal(ui.running, false, JSON.stringify(ui));
  evidence.desktop_final_state = ui;
  await capture("02-completed-routed-dag");
  evidence.steps.push({ name: "desktop_created_task_agent_routes_confirmed_and_completed", ok: true });
  evidence.ok = true;
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ ok: true, evidence: path.join(output, "evidence.json"), session_id: sessionId, dag_id: evidence.dag_id, routes }, null, 2));
} catch (error) {
  evidence.error = error.stack || String(error);
  evidence.desktop_log_tail = logs.slice(-12_000);
  if (evidence.session_id) {
    evidence.session_messages = await json(`${gateway}/api/sessions/${encodeURIComponent(evidence.session_id)}/messages`).catch(() => null);
    evidence.session_detail = await json(`${gateway}/api/sessions/${encodeURIComponent(evidence.session_id)}`).catch(() => null);
  }
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2)).catch(() => {});
  console.error(JSON.stringify({ ok: false, evidence: path.join(output, "evidence.json"), error: evidence.error }, null, 2));
  process.exitCode = 1;
} finally {
  client?.close();
  providerServer?.close();
  if (desktop && desktop.exitCode === null) {
    desktop.kill();
    await Promise.race([new Promise((resolve) => desktop.once("exit", resolve)), delay(5_000)]);
  }
}
