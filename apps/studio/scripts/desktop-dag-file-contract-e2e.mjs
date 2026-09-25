import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { CdpWebSocket } from "./cdp-websocket.mjs";


// Real source Electron, disposable workspace/profile, deterministic local model.
const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const output = path.join(root, "output/desktop-dag-file-contract-e2e", stamp);
const profile = path.join(root, "tmp/desktop-dag-file-contract-e2e", stamp, "profile");
const workspace = path.join(root, "tmp/desktop-dag-file-contract-e2e", stamp, "workspace");
const portBase = Number(process.env.MY_MATE_DAG_FILE_PORT_BASE || 20460);
const gateway = "http://127.0.0.1:" + (portBase + 1);
const studio = "http://127.0.0.1:" + (portBase + 2);
const model = "dag-file-contract-fixture";
const connectionId = "dag-file-contract-fixture-provider";
const markdown = "# Salary report\n\nDAG_FILE_PREVIEW_VERIFIED\n\nA: 100 units. B: 120 units.\n";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const evidence = { scope: "Real source Electron input, local deterministic Provider, isolated profile and services", profile, workspace, port_base: portBase, steps: [], screenshots: [], provider_calls: [], ok: false };
let desktop, client, provider;
let desktopLog = "";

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
async function type(selector, value) {
  await click(selector);
  await client.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
  await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
  await client.send("Input.insertText", { text: value });
  await wait(() => evaluate(`document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`), "text input accepted");
}
async function capture(name) {
  const image = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const target = path.join(output, `${name}.png`);
  await writeFile(target, image.data, "base64"); evidence.screenshots.push(target);
}
async function createProvider() {
  provider = http.createServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] })); return;
    }
    let body = ""; request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      try {
        const payload = JSON.parse(body || "{}");
        const messages = payload.messages || [];
        const tools = (payload.tools || []).map((tool) => tool.function?.name);
        const probe = tools.includes("my_mate_connection_probe");
        const user = String(messages.filter((message) => message.role === "user").at(-1)?.content || "");
        const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
        const toolResults = messages.filter((message) => message.role === "tool");
        const results = toolResults.map((message) => String(message.content)).join("\n");
        const reducer = user.includes("Act as the Main Agent completing a multi-Agent task.");
        const child = /Runtime capabilities \(authoritative|Your assigned task|Direct dependency results \(durable/u.test(user);
        const writeGoal = child && user.includes("SALARY_WRITER_NODE");
        const requestedCase = user.includes("BATCH_CAPABILITY_E2E") ? "blocked" : user.includes("BATCH_WRITER_E2E") ? "writer" : null;
        let toolCall = null;
        let content = "Hi! Ready for the isolated DAG validation.";
        const call = (name, args, id) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
        if (probe) {
          if (!toolResults.length) toolCall = call("my_mate_connection_probe", {}, "probe");
          content = "OK";
        } else if (reducer) {
          content = "The specialist notes and salary report are complete. salary_report_2025.md is ready to preview and review in Files.";
        } else if (child) {
          if (writeGoal && !results.includes("salary_report_2025.md")) {
            toolCall = call("workspace_apply_operations", { idempotency_key: "salary-write", operations: [{ kind: "write", path: "salary_report_2025.md", content: markdown }] }, "salary-write-call");
          } else content = JSON.stringify({ text: writeGoal ? "The salary report has been written to the workspace." : "Supplied note verified: salary A=100, salary B=120." });
        } else if (requestedCase) {
          if (!toolResults.some((message) => /agent_capability_gap|dag_id/.test(String(message.content)))) {
            toolCall = call("delegate_batch", {
              name: "Salary notes and report", objective: "Combine supplied salary notes into a report.", idempotency_key: `salary-${requestedCase}`,
              tasks: [
                { name: "Notes A", objective: "Return the supplied salary note A=100. Do not browse or create files.", agent_id: "salary-notes-reader" },
                { name: "Notes B", objective: "Return the supplied salary note B=120. Do not browse or create files.", agent_id: "salary-notes-reader" },
              ],
              synthesis: { name: "Salary report", objective: "SALARY_WRITER_NODE: 汇总所有上游结果，把最终报告同时写入工作区文件 salary_report_2025.md。", agent_id: requestedCase === "blocked" ? "salary-notes-reader" : "salary-report-writer" },
            }, `batch-${requestedCase}`);
          } else content = results.includes("agent_capability_gap")
            ? "无法启动这次派工：汇总 Agent 没有工作区写权限。请改用有写权限的 Agent，或先返回研究文本再交给 Writer 保存 salary_report_2025.md。"
            : "The specialist DAG is running with its authorized Writer. The result will appear when execution finishes.";
        }
        evidence.provider_calls.push({ child, reducer, requested_case: requestedCase, tools, tool: toolCall?.function.name || null, tool_results: toolResults.map((message) => message.content), user_excerpt: user.slice(0, 450), system_excerpt: system.slice(0, 120) });
        if (!payload.stream) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: toolCall ? null : content, ...(toolCall ? { tool_calls: [toolCall] } : {}) }, finish_reason: toolCall ? "tool_calls" : "stop" }], usage: { prompt_tokens: 32, completion_tokens: 24 } })); return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const chunk of [{ choices: [{ index: 0, delta: toolCall ? { tool_calls: [{ index: 0, ...toolCall }] } : { content }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: toolCall ? "tool_calls" : "stop" }], usage: { prompt_tokens: 32, completion_tokens: 24 } }]) response.write(`data: ${JSON.stringify({ id: "salary-fixture", object: "chat.completion.chunk", model, ...chunk })}\n\n`);
        response.end("data: [DONE]\n\n");
      } catch (error) { response.writeHead(500); response.end(String(error)); }
    });
  });
  await new Promise((resolve, reject) => { provider.once("error", reject); provider.listen(0, "127.0.0.1", resolve); });
  return `http://127.0.0.1:${provider.address().port}`;
}
async function createAgents() {
  for (const agent of [
    { id: "default-agent", role: "orchestrator", write: true, tools: ["delegate_task", "delegate_batch", "agent_list", "workspace_apply_operations", "workspace_read_text", "workspace_list"] },
    { id: "salary-notes-reader", role: "worker", write: false, tools: ["workspace_read_text"] },
    { id: "salary-report-writer", role: "worker", write: true, tools: ["workspace_read_text", "workspace_apply_operations"] },
  ]) await json(`${gateway}/api/agents`, { method: "POST", body: JSON.stringify({ agent_id: agent.id, name: agent.id, version: {
    role: agent.role, autonomy_ceiling: "assisted",
    model_policy: { deployment_id: null, provider_connection_id: connectionId, model, allow_runtime_override: false },
    tool_policy: { allowed_tools: agent.tools, denied_tools: [], max_tool_rounds: 6 },
    workspace_policy: { read: true, write: agent.write, allowed_project_ids: [] },
  } }) });
}
async function newSession() {
  await click('.desktop-nav-new-task[data-action="new-task"]');
  await wait(() => evaluate("!!document.querySelector('[aria-label=\"Task description\"]')"), "new task composer");
  await type('[aria-label="Task description"]', "hi"); await click('[data-action="orchestrator-send-message"]');
  const sessionId = await wait(() => evaluate("new URL(location.href).searchParams.get('session')"), "session created through UI");
  await wait(async () => (await json(`${gateway}/api/sessions/${sessionId}`)).task_checkpoint?.status === "completed", "greeting complete");
  await wait(() => evaluate("!document.querySelector('.orchestrator-message.streaming')"), "greeting UI settled");
  await evaluate(`(async()=>{const project=await window.myMateDesktop.workspace.get();return window.myMateDesktop.workspace.authorize({capabilityId:project.capabilityId,sessionId:${JSON.stringify(sessionId)},access:'sandbox-write',scope:'session',workspaceId:'default'});})()`);
  return sessionId;
}
try {
  await Promise.all([mkdir(output, { recursive: true }), mkdir(profile, { recursive: true }), mkdir(workspace, { recursive: true })]);
  await writeFile(path.join(profile, "workspace-projects.json"), JSON.stringify({ activeProjectId: "dag-file-project", projects: [{ projectId: "dag-file-project", capabilityId: "dag-file-capability", rootPath: workspace, name: "DAG Files E2E", outputRelativePath: "outputs", archived: false, createdAt: new Date().toISOString() }] }));
  const env = { ...process.env, MY_MATE_DATA_DIR: path.join(profile, "runtime"), MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_PROVIDER_SECRET_KEY: "dag-file-e2e-private-fixture-secret-32", MY_MATE_DESKTOP_PORT_BASE: String(portBase), MY_MATE_DESKTOP_CDP_PORT: String(portBase + 3), MY_MATE_DESKTOP_DISABLE_GPU: "1", MY_MATE_DESKTOP_E2E_AUTO_APPROVE: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = spawn(path.join(root, "apps/desktop/node_modules/electron/dist/electron.exe"), [path.join(root, "apps/desktop"), `--user-data-dir=${profile}`], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  desktop.stdout.on("data", (chunk) => { desktopLog += String(chunk); }); desktop.stderr.on("data", (chunk) => { desktopLog += String(chunk); });
  desktop.once("error", (error) => { evidence.spawn_error = error.message; });
  await wait(async () => (await readFile(path.join(profile, "logs/desktop-startup.log"), "utf8")).includes("studio-loaded"), "Electron startup", 100_000);
  const target = await wait(async () => (await json(`http://127.0.0.1:${portBase + 3}/json/list`)).find((item) => item.type === "page" && item.title === "My Mate Studio"), "Electron Studio");
  client = connect(target.webSocketDebuggerUrl); await client.ready; await client.send("Page.enable"); await client.send("Page.bringToFront");
  evidence.desktop = await evaluate("(async()=>({userAgent:navigator.userAgent,bridge:!!window.myMateDesktop,services:await window.myMateDesktop.getServiceStatus()}))()");
  assert.equal(evidence.desktop.bridge, true); assert.ok(evidence.desktop.userAgent.includes("Electron/"));
  assert.ok(evidence.desktop.services.every((service) => service.managed && service.status === "ready"));
  await fetch(`${gateway}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspace_id: "default", name: "Default" }) });
  const providerUrl = await createProvider();
  await json(`${gateway}/api/registry/provider-connections`, { method: "POST", body: JSON.stringify({ connection_id: connectionId, name: "DAG File Contract E2E", agent_runtime: "kimi", provider: "dag-file-local", protocol: "openai-compatible", base_url: providerUrl, models: [model], default_model: model, max_input_tokens: 65536, max_output_tokens: 4096, max_tool_rounds: 6, api_key: "local-only-fixture-key", status: "active" }) });
  const verified = await json(`${gateway}/api/registry/provider-connections/${connectionId}/test`, { method: "POST" }); assert.equal(verified.verification.status, "verified");
  await createAgents();
  await client.send("Page.reload");
  await wait(() => evaluate(`!!document.querySelector('[data-action="select-conversation-model"][data-connection-id="${connectionId}"]')`), "fixture model picker");
  await click(".task-chat-model-picker > summary"); await click(`[data-action="select-conversation-model"][data-connection-id="${connectionId}"][data-model="${model}"]`);
  evidence.authorization_scope = "Sandbox write access is fixture configuration through the Desktop bridge; native authorization dialog is outside this test.";
  const blockedSession = await newSession(); evidence.blocked_session_id = blockedSession;
  await type('[aria-label="Message My Mate"]', "Use parallel specialist help on the supplied salary notes. BATCH_CAPABILITY_E2E"); await click('[data-action="orchestrator-send-message"]');
  await wait(() => evaluate("document.body.innerText.includes('改用有写权限的 Agent')"), "actionable capability error", 60_000);
  await wait(() => evaluate("!document.querySelector('.orchestrator-message.streaming')"), "blocked UI settled");
  const blocked = await wait(async () => {
    const detail = await json(`${gateway}/api/sessions/${blockedSession}`);
    return detail.task_checkpoint?.status === "waiting_human" && detail.task_checkpoint?.provider_state?.completion_contract?.status === "blocked" ? detail : null;
  }, "capability failure settles as blocked without automatic continuation");
  assert.ok(!blocked.agent_dag, "Rejected batch must not leave a partial DAG");
  assert.equal(blocked.agent_delegations?.length || 0, 0);
  assert.ok(evidence.provider_calls.some((call) => call.tool_results.some((result) => String(result).includes("agent_capability_gap"))));
  assert.equal(evidence.provider_calls.filter((call) => call.child).length, 0, "No upstream research node may start before full batch validation");
  const blockedDispatches = evidence.provider_calls.filter((call) => call.requested_case === "blocked" && call.tool === "delegate_batch").length;
  assert.equal(blockedDispatches, 1, "A capability gap must not automatically repeat the same impossible delegation");
  await wait(() => evaluate("document.querySelector('.task-header-title-row > .badge')?.textContent === 'Waiting for you' && !!document.querySelector('[data-action=\"review-task-conversation\"]')"), "blocked status and recovery action rendered");
  assert.equal(await evaluate("document.body.innerText.includes('Model response interrupted')"), false);
  assert.equal(await evaluate("document.body.innerText.includes('The task is ready to start')"), false, "A blocked task must not be presented as ready to start");
  evidence.blocked_result = { checkpoint_status: blocked.task_checkpoint.status, completion_contract: blocked.task_checkpoint.provider_state.completion_contract, delegation_attempts: blockedDispatches };
  evidence.steps.push({ name: "readonly_synthesis_rejected_atomically_with_recovery_and_no_repeated_delegation", ok: true });
  await capture("01-readonly-batch-rejected");
  const writerSession = await newSession(); evidence.writer_session_id = writerSession;
  await type('[aria-label="Message My Mate"]', "Use parallel specialist help on the supplied salary notes. BATCH_WRITER_E2E"); await click('[data-action="orchestrator-send-message"]');
  const written = await wait(async () => { const detail = await json(`${gateway}/api/sessions/${writerSession}`); return detail.agent_dag?.status === "completed" && detail.workspace_change_set?.changes?.some((change) => change.relative_path === "salary_report_2025.md") ? detail : null; }, "writer DAG completes with real file change", 90_000);
  evidence.writer_result = { dag_id: written.agent_dag.dag_id, dag_status: written.agent_dag.status, nodes: written.agent_dag.nodes.map((node) => ({ name: node.name, status: node.status })), artifacts: written.agent_dag_artifacts, change_set: written.workspace_change_set };
  assert.ok(written.agent_dag_artifacts.some((artifact) => artifact.kind === "workspace_file" && artifact.name === "salary_report_2025.md"));
  await wait(() => evaluate("!!document.querySelector('.task-files-header-entry')"), "DAG Files entry");
  assert.equal(await evaluate("document.querySelector('.task-files-header-entry b')?.textContent"), "1", "DAG artifact receipt and Change Set represent one file");
  await click('.task-files-header-entry[data-action="open-task-rail-tab"][data-tab="outputs"]');
  await capture("02-dag-file-entry");
  await click('.task-result-preview-action[data-action="open-workspace-file-preview"]');
  await wait(() => evaluate("document.querySelector('.artifact-markdown-preview')?.textContent.includes('DAG_FILE_PREVIEW_VERIFIED')"), "DAG real markdown preview");
  await capture("03-dag-file-preview");
  evidence.steps.push({ name: "writer_dag_produces_workspace_file_and_ui_preview", ok: true });
  evidence.ok = true;
} catch (error) {
  evidence.error = error.stack || String(error); process.exitCode = 1;
  if (client) { evidence.body_text = await evaluate("document.body.innerText").catch(() => ""); await capture("99-failure").catch(() => null); }
} finally {
  client?.close();
  if (desktop?.pid && desktop.exitCode === null) await new Promise((resolve) => { const stop = spawn("taskkill", ["/PID", String(desktop.pid), "/T", "/F"], { windowsHide: true }); stop.once("close", resolve); stop.once("error", resolve); });
  if (provider) { provider.closeAllConnections(); await new Promise((resolve) => provider.close(resolve)); }
  evidence.startup_log = await readFile(path.join(profile, "logs/desktop-startup.log"), "utf8").catch(() => "");
  await writeFile(path.join(output, "desktop.log"), desktopLog);
  await writeFile(path.join(output, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ ok: evidence.ok, evidence: path.join(output, "evidence.json"), error: evidence.error }, null, 2));
}

