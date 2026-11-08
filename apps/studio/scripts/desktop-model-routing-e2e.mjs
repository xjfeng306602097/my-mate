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
const profile = path.join(root, "tmp/desktop-model-routing-e2e", stamp, "profile");
const runtime = path.join(profile, "runtime");
const workspace = path.join(root, "tmp/desktop-model-routing-e2e", stamp, "workspace");
const output = path.join(root, "output/desktop-model-routing-e2e", stamp);
const gateway = `http://127.0.0.1:${portBase + 1}`;
const studio = `http://127.0.0.1:${portBase + 2}`;
const cdp = `http://127.0.0.1:${portBase + 3}`;
const mainModel = process.env.MY_MATE_E2E_MAIN_MODEL || "gpt-6-astra";
const mainProvider = process.env.MY_MATE_E2E_MAIN_PROVIDER || "openai";
const keepOpenMs = Math.max(0, Number(process.env.MY_MATE_DESKTOP_E2E_KEEP_OPEN_MS || 0));
const providers = [
  { id: "model-routing-astra", name: "Main E2E", model: mainModel, provider: mainProvider },
  { id: "model-routing-deepseek", name: "DeepSeek E2E", model: "deepseek-flash", provider: "deepseek" },
  { id: "model-routing-terra", name: "Terra E2E", model: "gpt-5.6-terra", provider: "openai" },
];
const evidence = { scope: "Source Electron, isolated profile/services, local deterministic Provider; no user profile or external Provider calls", ports: { control_plane: portBase, gateway: portBase + 1, studio: portBase + 2, cdp: portBase + 3 }, providers: providers.map(({ id, model }) => ({ connection_id: id, model })), provider_calls: [], steps: [], screenshots: [] };
let desktop;
let providerServer;
let client;
let logs = "";
let reusableAgentId = null;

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
async function installBrowserDiagnostics() {
  await evaluate(`(() => {
    if (window.__myMateE2eDiagnostics) return true;
    const diagnostics = { clicks: [], fetches: [], errors: [], rejections: [] };
    window.__myMateE2eDiagnostics = diagnostics;
    document.addEventListener("click", (event) => {
      const target = event.target?.closest?.("[data-action]");
      if (target) diagnostics.clicks.push({ action: target.dataset.action || null, proposalId: target.dataset.proposalId || null, disabled: target.disabled === true, at: Date.now() });
    }, true);
    window.addEventListener("error", (event) => diagnostics.errors.push({ message: event.message || String(event.error || "error"), at: Date.now() }));
    window.addEventListener("unhandledrejection", (event) => diagnostics.rejections.push({ message: String(event.reason?.message || event.reason || "rejection"), at: Date.now() }));
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const input = args[0];
      const url = typeof input === "string" ? input : input?.url || String(input);
      const init = args[1] || {};
      const entry = { method: init.method || "GET", url, at: Date.now() };
      diagnostics.fetches.push(entry);
      try {
        const response = await originalFetch(...args);
        entry.status = response.status;
        entry.ok = response.ok;
        return response;
      } catch (error) {
        entry.error = String(error?.message || error);
        throw error;
      }
    };
    return true;
  })()`);
}
async function readBrowserDiagnostics() {
  return evaluate(`(() => {
    const diagnostics = window.__myMateE2eDiagnostics || {};
    return {
      clicks: diagnostics.clicks || [],
      fetches: diagnostics.fetches || [],
      errors: diagnostics.errors || [],
      rejections: diagnostics.rejections || [],
      confirmationErrors: [...document.querySelectorAll(".proposal-confirmation-error")].map((element) => element.innerText),
      button: [...document.querySelectorAll('[data-action="confirm-dag-proposal"]')].map((element) => ({ proposalId: element.dataset.proposalId || null, disabled: element.disabled === true, text: element.innerText }))
    };
  })()`);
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
  return { status: 200, headers: { "content-type": "text/event-stream" }, body: chunks.map((chunk) => `data: ${JSON.stringify({ id: "model-routing-e2e", object: "chat.completion.chunk", model: payload.model, ...chunk })}\n\n`).join("") + "data: [DONE]\n\n" };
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
  const called = (name) => messages.some((message) => message.role === "assistant" && (message.tool_calls || []).some((call) => call.function?.name === name));
  const isProbeContinuation = messages.some((message) => message.role === "assistant" && (message.tool_calls || []).some((call) => call.function?.name === "my_mate_connection_probe"));
  if (isProbeContinuation && toolResults.length) return openAiResponse(payload, null, "OK");
  if ((payload.tools || []).some((tool) => tool.function?.name === "my_mate_connection_probe") && !has("my_mate_connection_probe")) {
    evidence.provider_calls.push({ model, probe: true });
    return openAiResponse(payload, toolCall("my_mate_connection_probe", {}, "probe"));
  }
  if (model !== mainModel) {
    evidence.provider_calls.push({ model, task_agent: true });
    return openAiResponse(payload, null, JSON.stringify({ status: "completed", summary: `Result from ${model}.`, findings: [`verified_route:${model}`], evidence: [] }));
  }
  const exposedTools = new Set((payload.tools || []).map((tool) => tool.function?.name).filter(Boolean));
  evidence.provider_calls.push({ model, exposed_tools: [...exposedTools], history: messages.map((message) => ({ role: message.role, name: message.name || null, tool_call_id: message.tool_call_id || null, content: String(message.content || "").slice(0, 600) })) });
  writeFileSync(path.join(output, "provider-trace.json"), JSON.stringify(evidence.provider_calls, null, 2));
  let call = null;
  const successful = toolResults.filter((message) => resultObject(message.content)?.ok === true || Boolean(resultObject(message.content)?.agent_id));
  const successfulCapabilities = successful.length > 0;
  if (!successfulCapabilities && exposedTools.has("agent_list") && !reusableAgentId) call = toolCall("agent_list", {}, "list-agents");
  else if (!reusableAgentId && exposedTools.has("agent_capabilities") && !called("agent_capabilities")) {
    call = toolCall("agent_capabilities", { query: "research", limit: 10 }, "discover-capabilities");
  } else if (!reusableAgentId && exposedTools.has("agent_provision") && !called("agent_provision")) {
    // The orchestration projection intentionally exposes provisioning before
    // the catalog is populated. Create one logical role, then exercise the
    // per-node exact model requirements against that same Agent.
    call = toolCall("agent_provision", {
      name: "Model routing E2E specialist",
      objective: "Return concise independent task results.",
      role: "specialist",
      provider_connection_id: providers[1].id,
      model: "deepseek-flash",
      capabilities: { tools: [], skills: [], plugins: [] },
      idempotency_key: "reusable-agent-provider-e2e-provision",
    }, "provision-agent");
  }
  else {
    const provisionResult = successful.map((message) => resultObject(message.content)).find((result) => result?.agent_id);
    if (provisionResult?.agent_id) reusableAgentId = provisionResult.agent_id;
    const listResults = toolResults.map((message) => {
      try { return typeof message.content === "string" ? JSON.parse(message.content) : message.content; } catch { return null; }
    }).filter((result) => result?.agents);
    const listed = listResults.at(-1)?.agents?.find((agent) => agent.agent_id === reusableAgentId) || listResults.at(-1)?.agents?.find((agent) => agent.role === "worker");
    if (!reusableAgentId && listed?.agent_id) reusableAgentId = listed.agent_id;
    if (reusableAgentId && exposedTools.has("provider_model_search") && !called("provider_model_search")) {
      call = toolCall("provider_model_search", { query: "deepseek-flash", match_mode: "exact", limit: 20 }, "search-models");
    } else if (reusableAgentId && exposedTools.has("dag_propose")) {
      const cityNodes = ["广州", "深圳", "上海", "北京"].map((city, index) => ({
        node_id: `city-${index + 1}`,
        name: `${city}人口调研`,
        kind: "agent_task",
        objective: `分别调研${city}的人口年龄分布和男女性比例，并返回简洁的结构化结论。`,
        agent_id: reusableAgentId,
        role: "worker",
        model_requirement: { mode: "exact", model: "deepseek-flash", provider_connection_id: providers[1].id, required_capabilities: ["generation"], minimum_context_window: null, minimum_output_tokens: null, fallback: "forbid" },
        depends_on: [],
      }));
      call = toolCall("dag_propose", {
        title: "四城市人口年龄与性别比例调研",
        objective: "分别调研广州、深圳、上海、北京的人口年龄分布和男女性比例，然后统筹汇总并生成一份报告。",
        idempotency_key: "reusable-agent-provider-e2e",
        nodes: [
          ...cityNodes,
          {
            node_id: "synthesis",
            name: "汇总报告",
            kind: "agent_task",
            objective: "汇总四个城市的调研结果，比较差异并生成最终报告。",
            agent_id: reusableAgentId,
            role: "specialist",
            model_requirement: { mode: "exact", model: "deepseek-flash", provider_connection_id: providers[1].id, required_capabilities: ["generation"], minimum_context_window: null, minimum_output_tokens: null, fallback: "forbid" },
            depends_on: cityNodes.map((node) => node.node_id),
            requires_upstream_evidence: true,
          },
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
  await writeFile(path.join(profile, "workspace-projects.json"), JSON.stringify({ activeProjectId: "model-routing-e2e", projects: [{ projectId: "model-routing-e2e", capabilityId: "model-routing-e2e-capability", rootPath: workspace, name: "Model Routing E2E", outputRelativePath: "outputs", archived: false, createdAt: new Date().toISOString() }] }));
  const env = { ...process.env, MY_MATE_DATA_DIR: runtime, MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_PROVIDER_SECRET_KEY: "model-routing-e2e-secret-key-at-least-32", MY_MATE_DESKTOP_PORT_BASE: String(portBase), MY_MATE_DESKTOP_CDP_PORT: String(portBase + 3), MY_MATE_DESKTOP_DISABLE_GPU: "1", MY_MATE_DESKTOP_E2E_AUTO_APPROVE: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  const executable = process.env.MY_MATE_DESKTOP_EXECUTABLE || path.join(root, "apps/desktop/node_modules/electron/dist/electron.exe");
  const appPath = process.env.MY_MATE_DESKTOP_APP_PATH || path.join(root, "apps/desktop");
  const packaged = Boolean(process.env.MY_MATE_DESKTOP_EXECUTABLE);
  desktop = spawn(executable, [...(packaged ? [] : [appPath]), `--user-data-dir=${profile}`], { cwd: root, env, windowsHide: keepOpenMs === 0, stdio: ["ignore", "pipe", "pipe"] });
  desktop.stdout.on("data", (chunk) => logs += String(chunk)); desktop.stderr.on("data", (chunk) => logs += String(chunk));
  desktop.once("error", (error) => logs += `\nSPAWN_ERROR: ${error.message}`);
  await wait(() => fetch(`${cdp}/json/list`).then((response) => response.ok), "isolated Electron CDP", 120_000);
  const target = await wait(async () => (await json(`${cdp}/json/list`)).find((item) => item.type === "page" && item.title === "My Mate Studio"), "Electron Studio page", 60_000);
  client = connect(target.webSocketDebuggerUrl); await client.ready; await client.send("Page.enable"); await client.send("Page.bringToFront");
  await installBrowserDiagnostics();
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
  // The provider setup reload resets the renderer, so install diagnostics on
  // the final page that will receive the real task and approval click.
  await wait(() => evaluate("document.readyState === 'complete'"), "Studio reload before task setup");
  await installBrowserDiagnostics();
  await wait(() => evaluate(`!!document.querySelector('[data-action="select-conversation-model"][data-connection-id="${providers[0].id}"][data-model="${providers[0].model}"]')`), "Main model picker option");
  await click(".task-chat-model-picker > summary");
  await click(`[data-action="select-conversation-model"][data-connection-id="${providers[0].id}"][data-model="${providers[0].model}"]`);
  const prompt = "我需要你做个调研，你安排多个deepseek flash的agent,帮我分别调研广州、深圳、上海、北京的人口年龄分布情况和男女性比例，然后统筹整个汇总情况，生成一个报告给到我";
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
  const sessionDetail = await json(`${gateway}/api/sessions/${encodeURIComponent(sessionId)}`);
  assert.equal(sessionDetail.session.metadata.orchestration_decision.requires_dag, true);
  assert.equal(sessionDetail.session.metadata.orchestration_decision.turn_execution_shape, "durable_dag");
  for (const tool of ["agent_list", "agent_capabilities", "agent_provision", "provider_model_search", "dag_propose"]) {
    assert.ok(evidence.provider_calls.some((call) => call.tool === tool), `Main Agent did not call ${tool}`);
  }
  const proposalNodes = fullProposal.dag_definition.nodes.filter((node) => node.agent_selector?.agent_id);
  assert.equal(proposalNodes.length, 5);
  const createdIds = proposalNodes.map((node) => node.agent_selector.agent_id);
  const branchNodes = proposalNodes.filter((node) => node.node_id !== "synthesis");
  assert.equal(branchNodes.length, 4);
  assert.equal(branchNodes.every((node) => !node.depends_on.length), true);
  assert.deepEqual(new Set(proposalNodes.find((node) => node.node_id === "synthesis").depends_on), new Set(branchNodes.map((node) => node.node_id)));
  const provisionedAgents = await json(`${gateway}/api/agent-catalog`);
  const taskAgentRows = provisionedAgents.items.filter((item) => createdIds.includes(item.agent_id));
  assert.equal(taskAgentRows.length, 0, "Task-scoped logical Agents must not leak into the global catalog.");
  evidence.proposal = { proposal_id: proposal.proposal_id, status: fullProposal.status, assignments: proposalNodes.map((node) => ({ node_id: node.node_id, agent_id: node.agent_selector.agent_id, model: fullProposal.assignments.find((item) => item.node_id === node.node_id)?.model })) };
  await capture("01-review-ready");
  const reviewTrigger = '.task-execution-center-trigger[data-action="review-task-plan"]';
  const hasVisibleApprovalControl = () => evaluate(`!![...document.querySelectorAll('[data-action="confirm-dag-proposal"]')].find((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  })`);
  if (!(await hasVisibleApprovalControl())) await click(reviewTrigger);
  await wait(hasVisibleApprovalControl, "proposal approval control");
  await wait(() => evaluate(`(() => {
    const element = [...document.querySelectorAll('[data-action="confirm-dag-proposal"]')].find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      const style = getComputedStyle(candidate);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    });
    return !!element && !element.disabled;
  })()`), "enabled proposal approval control");
  const reviewedRoutes = await evaluate("document.body.innerText");
  evidence.approval_surface = await evaluate(`(() => ({
    rail: !!document.querySelector('aside[aria-label="Task activity"]'),
    railVisible: !![...document.querySelectorAll('aside[aria-label="Task activity"]')].find((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }),
    approvalCount: document.querySelectorAll('[data-action="confirm-dag-proposal"]').length,
    visibleApprovalCount: [...document.querySelectorAll('[data-action="confirm-dag-proposal"]')].filter((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    }).length,
    activeTurn: !!document.querySelector('.orchestrator-message.streaming'),
    taskTrigger: document.querySelector('.task-execution-center-trigger')?.outerHTML || null,
    bodyTail: document.body.innerText.slice(-2500),
  }))()`);
  await capture("01-review-open");
  assert.ok(reviewedRoutes.includes('deepseek-flash'), reviewedRoutes.slice(-3000));
  assert.equal(proposalNodes.every((node) => fullProposal.assignments.find((item) => item.node_id === node.node_id)?.model === "deepseek-flash"), true);
  await click('[data-action="confirm-dag-proposal"]');
  await delay(2_000);
  evidence.confirmation_diagnostics = await readBrowserDiagnostics();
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
  assert.equal(routes.length, 5);
  assert.deepEqual(new Set(routes.map((route) => route.model)), new Set(["deepseek-flash"]));
  assert.equal(routes.every((route) => route.status === "completed"), true);
  evidence.routes = routes;
  evidence.provider_calls = evidence.provider_calls.filter((call) => call.task_agent || call.tool || call.probe);
  assert.ok(evidence.provider_calls.some((call) => call.model === mainModel));
  assert.ok(evidence.provider_calls.some((call) => call.model === "deepseek-flash"));
  await wait(() => evaluate("!document.querySelector('.orchestrator-message.streaming')"), "Desktop renderer stops its running state");
  // Force the same durable reload a user can perform after switching Tasks;
  // this also proves the terminal projection is persisted rather than only a
  // transient renderer state.
  await client.send("Page.reload", { ignoreCache: true });
  await wait(() => evaluate("document.readyState === 'complete' && !!document.querySelector('.task-header-title-row')"), "Desktop reloads the completed Task");
  const ui = await evaluate("({title:document.querySelector('.task-header-title-row')?.innerText||'',running:!!document.querySelector('.orchestrator-message.streaming,.is-running'),completed:/Completed/u.test(document.body.innerText) && !/Needs your decision/u.test(document.querySelector('.task-header-title-row')?.innerText||'')})");
  assert.equal(ui.running, false, JSON.stringify(ui));
  assert.equal(ui.completed, true, JSON.stringify(ui));
  evidence.desktop_final_state = ui;
  await capture("02-completed-routed-dag");
  evidence.steps.push({ name: "desktop_created_task_agent_routes_confirmed_and_completed", ok: true });
  evidence.ok = true;
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ ok: true, evidence: path.join(output, "evidence.json"), session_id: sessionId, dag_id: evidence.dag_id, routes }, null, 2));
} catch (error) {
  evidence.error = error.stack || String(error);
  evidence.confirmation_diagnostics = await readBrowserDiagnostics().catch(() => null);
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
    if (keepOpenMs > 0) await delay(keepOpenMs);
    desktop.kill();
    await Promise.race([new Promise((resolve) => desktop.once("exit", resolve)), delay(5_000)]);
  }
}
