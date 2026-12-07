import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, writeFile, open } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { buildConversationUsageModel } from "../src/conversation-usage-model.js";
// Prefer a real Playwright install when one is configured; otherwise fall back
// to the repository's dependency-free CDP adapter (same API subset).
const { chromium } = await (async () => {
  if (process.env.MY_MATE_PLAYWRIGHT_MODULE) return import(process.env.MY_MATE_PLAYWRIGHT_MODULE);
  try { return await import("playwright"); } catch { return import("./cdp-playwright-lite.mjs"); }
})();

const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const batch23 = true;
const output = path.join(root, batch23 ? "output/harness-batch23-ui-e2e" : "output/harness-loop-optimization-ui-e2e", stamp);
const profile = path.join(root, "tmp/harness-batch23-ui-e2e", stamp);
const ports = { control: 28580, gateway: 28581, studio: 28582 };
const gateway = `http://127.0.0.1:${ports.gateway}`;
const studio = `http://127.0.0.1:${ports.studio}`;
const model = "reliability-fixture-model";
const connectionId = "reliability-fixture-provider";
const processes = [];
const handles = [];
const evidence = { scope: "Real Edge Web UI and source services; isolated SQLite profile; deterministic local Provider, not paid model quality testing", output, ports, calls: [], screenshots: [], stages: [], ok: false };
let browser;
let page;
let provider;
let permitBackendFile = false;
let permitLongworkContinue = false;
let longworkWrites = 0;
const sleep = (duration) => new Promise((resolve) => setTimeout(resolve, duration));
async function json(url, body) {
  const response = await fetch(url, { ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15000) });
  const data = await response.json();
  if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(data).slice(0, 600)}`);
  return data;
}
async function waitFor(read, name, timeout = 90000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try { const result = await read(); if (result) return result; } catch (error) { lastError = error; }
    await sleep(300);
  }
  throw new Error(`Timeout: ${name}; ${lastError?.message || "no matching state"}`);
}
async function screenshot(name) {
  const target = path.join(output, `${name}.png`);
  await page.screenshot({ path: target, fullPage: true });
  evidence.screenshots.push(target);
}
function call(name, args, id) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}
function proposal() {
  const base = { kind: "agent_task", role: "worker", agent_id: "reliability-worker" };
  return {
    title: "并行交付与故障恢复验证", objective: "前后端并行；后端交付真实 Markdown 文件；完成后仅汇总一次。", idempotency_key: "reliability-flow",
    nodes: [
      { ...base, node_id: "frontend", name: "前端", objective: "FRONTEND_NODE: Return the completed frontend design from the supplied requirements without browsing.", depends_on: [], allowed_tools: [] },
      { ...base, node_id: "backend", name: "后端", objective: "BACKEND_NODE: Create the downloadable backend-report.md containing the API design.", depends_on: [], allowed_tools: ["text_file_create"], output_contract: { expected_artifacts: ["backend-report.md"] } },
      { ...base, node_id: "longwork", name: "长任务", objective: "LONGWORK_NODE: Use text_file_create to create nine numbered intermediate downloadable Markdown files, then create downloadable long-report.md. Preserve all work across scheduling slices. " + "Complete source material; ".repeat(300), depends_on: [], allowed_tools: ["text_file_create"], output_contract: { expected_artifacts: ["long-report.md"] } },
      { ...base, node_id: "join", name: "整合", objective: "JOIN_NODE: Integrate the two completed deliverables with their artifact references.", depends_on: ["frontend", "backend", "longwork"], allowed_tools: [] },
    ],
  };
}
async function startProvider() {
  provider = http.createServer((request, response) => {
    if (request.method === "GET") return response.end(JSON.stringify({ data: [{ id: model, object: "model" }] }));
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", async () => {
      try {
        const body = JSON.parse(raw);
        const messages = body.messages || [];
        const tools = (body.tools || []).map((tool) => tool.function.name);
        const text = messages.filter((message) => message.role !== "tool").map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
        const results = messages.filter((message) => message.role === "tool");
        const isChild = text.includes("completing one delegated task") || text.includes("Your assigned task");
        let phase = "direct";
        let action;
        let content = "连接已准备好。";
        if (tools.includes("my_mate_connection_probe") && !results.length) {
          phase = "probe"; action = call("my_mate_connection_probe", {}, "connection-probe");
        } else if (text.includes("Act as the Main Agent completing a multi-Agent task")) {
          phase = "aggregation"; content = "交付完成：前端设计与后端 API 报告已整合。后端文件 backend-report.md 已生成。";
        } else if (isChild && text.includes("LONGWORK_NODE")) {
          phase = "longwork";
          if (longworkWrites === 8 && tools.includes("text_file_create")) await waitFor(() => permitLongworkContinue, "UI observation of automatic slice continuation");
          if (tools.includes("text_file_create") && longworkWrites < 10) {
            longworkWrites += 1;
            const name = longworkWrites === 10 ? "long-report.md" : `intermediate-${longworkWrites}.md`;
            action = call("text_file_create", { output_name: name, content: `# Long task\nPart ${longworkWrites} preserved.\n`, idempotency_key: `longwork-${longworkWrites}` }, `longwork-${longworkWrites}`);
          } else content = longworkWrites < 10 ? "Work saved; the final long-report.md is not created yet." : "The full long task is complete; long-report.md is ready.";
        } else if (isChild && text.includes("BACKEND_NODE")) {
          phase = "backend";
          if (permitBackendFile && tools.includes("text_file_create") && !results.some((message) => message.content.includes("download_url"))) action = call("text_file_create", { output_name: "backend-report.md", content: "# Backend API\nGET /tasks lists tasks. POST /tasks creates a task.\n", idempotency_key: "backend-report-v1" }, "backend-file");
          else content = "后端 API 设计完成。";
        } else if (isChild && text.includes("FRONTEND_NODE")) {
          phase = "frontend"; content = "前端设计完成：三列任务看板、清晰的创建入口和可访问的键盘操作。";
        } else if (isChild && text.includes("JOIN_NODE")) {
          phase = "join"; content = "前后端成果已整合，API 设计文件 backend-report.md 随交付保留。";
        } else if (tools.includes("subagent_followup") || tools.includes("subagent_interrupt")) {
          phase = "coordination"; content = "已收到子任务进度更新，继续按计划推进。";
        } else if (text.includes("RELIABILITY_UI_TASK")) {
          phase = "planning";
          if (!results.some((message) => message.content.includes("proposal_id"))) action = call("dag_propose", proposal(), "reliability-proposal");
          else content = "方案已生成，请确认后开始前后端并行任务。";
        }
        evidence.calls.push({ phase, tool: action?.function.name || null, toolNames: tools, results: results.map((message) => String(message.content).slice(0, 1000)), at: new Date().toISOString() });
        await sleep(75);
        const usage = { prompt_tokens: 90, completion_tokens: 24, prompt_tokens_details: { cached_tokens: 30 } };
        const finish = action ? "tool_calls" : "stop";
        if (body.stream) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          const delta = action ? { tool_calls: [{ index: 0, ...action }] } : { content };
          response.write(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
          response.end(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`);
        } else response.end(JSON.stringify({ model, choices: [{ message: { role: "assistant", content: action ? null : content, ...(action ? { tool_calls: [action] } : {}) }, finish_reason: finish }], usage }));
      } catch (error) { response.statusCode = 500; response.end(JSON.stringify({ error: { message: error.message } })); }
    });
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${provider.address().port}`;
}
async function startService(name, directory, args, env) {
  const handle = await open(path.join(output, `${name}.log`), "w");
  handles.push(handle);
  const child = spawn(process.execPath, args, { cwd: path.join(root, directory), env, windowsHide: true, stdio: ["ignore", handle.fd, handle.fd] });
  processes.push(child);
}
try {
  await mkdir(output, { recursive: true });
  await mkdir(profile, { recursive: true });
  for (const port of Object.values(ports)) await new Promise((resolve, reject) => { const probe = net.createServer(); probe.once("error", reject); probe.listen(port, "127.0.0.1", () => probe.close(resolve)); });
  const env = { ...process.env, MY_MATE_DATA_DIR: path.join(profile, "data"), MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_PROVIDER_SECRET_KEY: "isolated-ui-provider-secret-32-characters", MY_MATE_INTERNAL_AUTH_SECRET: "isolated-ui-internal-secret-32-characters", MY_MATE_ALLOW_DEV_IDENTITY: "1", MY_MATE_DESKTOP_RUNTIME: "1", MY_MATE_AGENT_DAG_EXECUTION_BOUNDARY: "control-plane-in-process", MY_MATE_RUNTIME_DISPATCHER: "inline", MY_MATE_CONVERSATION_RESUME_BACKOFF_MS: "0" };
  await startService("control-plane", "services/control-plane", ["--experimental-sqlite", "--import", "tsx", "src/server.ts"], { ...env, PORT: String(ports.control) });
  await startService("gateway", "services/api-gateway", ["--import", "tsx", "src/server.ts"], { ...env, PORT: String(ports.gateway), MY_MATE_CONTROL_PLANE_BASE_URL: `http://127.0.0.1:${ports.control}` });
  await startService("studio", "apps/studio", ["server.mjs"], { ...env, PORT: String(ports.studio), MY_MATE_API_GATEWAY_BASE_URL: gateway });
  await waitFor(() => json(`${gateway}/health`), "source services");
  await waitFor(() => json(`${gateway}/api/agents`), "Control Plane through gateway");
  const providerUrl = await startProvider();
  await json(`${gateway}/api/registry/provider-connections`, { connection_id: connectionId, name: "Isolated reliability fixture", agent_runtime: "kimi", provider: "local-fixture", protocol: "openai-compatible", base_url: providerUrl, models: [model], default_model: model, api_key: "local-fixture-only", status: "active", max_tool_rounds: 24 });
  const verification = await json(`${gateway}/api/registry/provider-connections/${connectionId}/test`, {});
  assert.equal(verification.verification.status, "verified");
  for (const agent of [{ id: "default-agent", role: "orchestrator", tools: ["dag_propose", "dag_status", "agent_list", "text_file_create"] }, { id: "reliability-worker", role: "worker", tools: ["text_file_create"] }]) await json(`${gateway}/api/agents`, { agent_id: agent.id, name: agent.id, version: { role: agent.role, model_policy: { deployment_id: null, provider_connection_id: connectionId, model, allow_runtime_override: false }, tool_policy: { allowed_tools: agent.tools, denied_tools: [], max_tool_rounds: 24 }, workspace_policy: { read: true, write: true, allowed_project_ids: [] } } });
  browser = await chromium.launch({ executablePath: process.env.MY_MATE_BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  page = await browser.newPage({ viewport: { width: 1512, height: 982 } });
  await page.goto(studio);
  await page.locator(".task-chat-model-picker > summary").click();
  await page.locator(`[data-action="select-conversation-model"][data-connection-id="${connectionId}"]`).click();
  await page.getByRole("textbox", { name: "Task description" }).fill("RELIABILITY_UI_TASK 请创建 DAG：前端和后端并行，完成后整合；后端必须生成 backend-report.md。不要检索网页。");
  await page.locator('[data-action="orchestrator-send-message"]').click();
  const sessionId = await waitFor(() => new URL(page.url()).searchParams.get("session"), "session creation");
  evidence.session_id = sessionId;
  await waitFor(async () => (await json(`${gateway}/api/sessions/${sessionId}/dag-proposals`)).items?.find((item) => item.status === "review_ready"), "review-ready proposal");
  await page.locator('[data-action="review-task-plan"]').filter({ visible: true }).first().click();
  await page.locator('[data-action="confirm-dag-proposal"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 20000 });
  await screenshot("01-proposal");
  await page.locator('[data-action="confirm-dag-proposal"]').filter({ visible: true }).first().click();
  const sliced = await waitFor(async () => {
    const data = await json(`${gateway}/api/agent-dags?session_id=${sessionId}`);
    const dag = data.items?.[0];
    if (!dag) return null;
    const detail = await json(`${gateway}/api/agent-dags/${dag.dag_id}`);
    const worker = detail.dag.nodes.find(node => node.name === "长任务");
    const runs = detail.agent_runs.filter(run => run.node_run_id === worker?.node_id);
    return runs.some(run => run.metadata?.assignment_reused === true) ? { detail, worker, runs } : null;
  }, "automatic same-session scheduling slice");
  assert.equal(new Set(sliced.runs.map(run => run.session_id)).size, 1);
  assert.equal(sliced.detail.gates.some(gate => gate.node_id === sliced.worker.node_id), false);
  evidence.stages.push({ stage: "automatic_slice_continuation", sessions: sliced.runs.map(run => run.session_id),
    inputs: sliced.runs.map(run => ({ reused: run.metadata.assignment_reused, bytes: run.metadata.dispatch_input_bytes })) });
  await screenshot("02-automatic-slice-continuation");
  permitLongworkContinue = true;
  const waiting = await waitFor(async () => {
    const data = await json(`${gateway}/api/agent-dags?session_id=${sessionId}`);
    const dag = data.items?.[0];
    return dag && ["waiting_human", "paused"].includes(dag.status) ? json(`${gateway}/api/agent-dags/${dag.dag_id}`) : null;
  }, "missing-file recovery gate");
  evidence.dag_id = waiting.dag.dag_id;
  evidence.stages.push({ stage: "missing_file_pause", nodes: waiting.dag.nodes.map(({ name, status }) => ({ name, status })) });
  await screenshot("02-missing-file-pause");
  if (batch23) {
    await waitFor(async () => {
      const detail = await json(`${gateway}/api/agent-dags/${evidence.dag_id}`);
      return detail.dag.nodes.find(node => node.name === "长任务")?.status === "completed" &&
        detail.dag.nodes.every(node => node.status !== "running");
    }, "settled parallel branches before the gate-boundary restart");
    const beforeRestart = { calls: evidence.calls.length, gateIds: waiting.gates.filter(gate => gate.status === "pending").map(gate => gate.gate_id) };
    const control = processes[0];
    control.kill();
    await new Promise(resolve => control.once("exit", resolve));
    await startService("control-plane-restarted", "services/control-plane", ["--experimental-sqlite", "--import", "tsx", "src/server.ts"], { ...env, PORT: String(ports.control) });
    await waitFor(() => json(`${gateway}/api/agent-dags/${evidence.dag_id}`), "persistent DAG after Control Plane restart");
    await page.reload();
    const recovered = await json(`${gateway}/api/agent-dags/${evidence.dag_id}`);
    assert.deepEqual(recovered.gates.filter(gate => gate.status === "pending").map(gate => gate.gate_id), beforeRestart.gateIds);
    assert.equal(evidence.calls.length, beforeRestart.calls);
    evidence.stages.push({ stage: "control_plane_restart_at_gate", retained_gate_ids: beforeRestart.gateIds, no_provider_redispatch: true });
    await screenshot("02b-restarted-with-persisted-gate");
  }
  await page.locator('[data-action="review-task-gate"], [data-action="resolve-task-agent-dag-gate"][data-decision="continue"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 20000 });
  const review = page.locator('[data-action="review-task-gate"]').filter({ visible: true }).first();
  if (await review.count()) await review.click();
  const continueButton = page.locator('[data-action="resolve-task-agent-dag-gate"][data-decision="continue"]').filter({ visible: true }).first();
  await continueButton.waitFor({ state: "visible", timeout: 20000 });
  permitBackendFile = true;
  await continueButton.click();
  const completed = await waitFor(async () => {
    const detail = await json(`${gateway}/api/agent-dags/${evidence.dag_id}`);
    const session = await json(`${gateway}/api/sessions/${sessionId}`);
    const messages = await json(`${gateway}/api/sessions/${sessionId}/messages?limit=100`);
    const settledSummary = messages.items.some(message => message.content?.orchestration_summary === true)
      && detail.dag.budget_usage.aggregation_tokens > 0;
    return detail.dag.status === "completed" && session.task_checkpoint?.status === "completed" && settledSummary ? { detail, session } : null;
  }, "completion after UI continue");
  assert.ok(completed.detail.dag.nodes.every((node) => node.status === "completed"));
  assert.equal(evidence.calls.filter((item) => item.phase === "frontend").length, 1);
  assert.equal(evidence.calls.filter((item) => item.phase === "join").length, 1);
  assert.equal(evidence.calls.filter((item) => item.phase === "aggregation").length, 1);
  assert.equal(evidence.calls.filter((item) => item.tool === "dag_propose").length, 1);
  assert.equal(longworkWrites, 10);
  assert.equal(completed.detail.dag.budget_usage.tool_rounds, 11);
  assert.equal(completed.detail.dag.budget_usage.aggregation_tokens, 114);
  assert.equal(completed.detail.dag.budget_usage.node_tokens + completed.detail.dag.budget_usage.aggregation_tokens, 2166);
  assert.equal(
    completed.detail.dag.budget_usage.tokens,
    completed.detail.dag.budget_usage.node_tokens + completed.detail.dag.budget_usage.coordination_tokens + completed.detail.dag.budget_usage.aggregation_tokens,
  );
  evidence.budget_usage = completed.detail.dag.budget_usage;
  evidence.longwork_writes = longworkWrites;
  evidence.provider_kind = "local deterministic fixture; real Edge UI and Control Plane";
  evidence.runs = completed.detail.agent_runs.map((run) => ({ id: run.agent_run_id, node_id: run.node_run_id, status: run.status,
    model: run.binding_snapshot.model, connection: run.binding_snapshot.provider_connection_id, session_id: run.session_id }));
  assert.equal(evidence.runs.some((run) => run.status === "running"), false);
  assert.ok(evidence.runs.every((run) => run.model === model && run.connection === connectionId));
  assert.equal(completed.detail.gates.filter((gate) => gate.status === "pending").length, 0);
  if (batch23) {
    const diagnostic = completed.detail.timing;
    evidence.timing = diagnostic;
    assert.equal(diagnostic.measurement, "agent_run_and_gate_spans_not_provider_latency");
    assert.equal(diagnostic.active_runs, 0);
    assert.equal(diagnostic.pending_gates, 0);
    assert.equal(diagnostic.incomplete_records, 0);
    assert.equal(diagnostic.coverage, "complete");
    assert.ok(diagnostic.phases.aggregation_ms > 0);
    assert.ok(diagnostic.gate_wait_ms > 0);
    assert.equal(diagnostic.execution_span_ms + diagnostic.gate_wait_ms - diagnostic.execution_gate_overlap_ms + diagnostic.unattributed_ms, diagnostic.elapsed_ms);
    evidence.timing = diagnostic;
    const messages = await json(`${gateway}/api/sessions/${sessionId}/messages?limit=100`);
    evidence.usage_display = buildConversationUsageModel({ ...completed.session, messages: messages.items, agent_dag: completed.detail.dag });
    evidence.expected_task_receipt_tokens = evidence.calls.filter(item => ["planning", "frontend", "backend", "longwork", "join", "coordination", "aggregation"].includes(item.phase)).length * 114;
    assert.equal(evidence.usage_display.combinedTotalTokens, evidence.expected_task_receipt_tokens);
    const { historicalExecutionUsageSamples, estimateDagCost } = await import("../../../services/control-plane/dist/src/agent-execution-cost.js")
      .catch(() => import("../../../services/control-plane/src/agent-execution-cost.ts"));
    assert.ok(completed.detail.agent_runs.every(run => run.metadata.cost_calibration?.task_type && Number.isFinite(run.metadata.cost_calibration.input_tokens)));
    const allRuns = await json(`${gateway}/api/agent-runs?limit=100`);
    const aggregation = allRuns.items.find(run => run.agent_run_id === completed.detail.aggregation.latest_run_id);
    assert.equal(aggregation.metadata.cost_calibration.task_type, "synthesis");
    assert.equal(aggregation.metadata.usage_summary.output_token_accounting, "reported");
    assert.equal(aggregation.metadata.usage_summary.total_tokens, 114);
    const samples = historicalExecutionUsageSamples(allRuns.items, completed.detail.dag);
    const calibrated = estimateDagCost(completed.detail.dag, undefined, { historical_usage_samples: samples });
    assert.ok(samples.length > 0);
    assert.ok(calibrated.calibration.sample_count > 0);
    assert.equal(calibrated.calibration.method, "route_phase_median");
    assert.equal(calibrated.calibration.fallback_reason, null);
    evidence.calibration = { samples, estimate: calibrated };
  }
  await page.reload();
  await waitFor(() => page.getByText("交付完成：", { exact: false }).count(), "final response UI");
  const usage = page.locator(".sidebar-conversation-usage");
  if (await usage.count()) {
    await usage.locator("summary").click();
    await waitFor(() => page.getByText("Latest turn timing", { exact: true }).isVisible(), "timing panel");
  }
  await screenshot("03-complete-and-timing");
  if (batch23) {
    const contextDiagnostics = page.locator("[data-context-diagnostics]").filter({ visible: true }).first();
    await contextDiagnostics.waitFor({ state: "visible" });
    await contextDiagnostics.scrollIntoViewIfNeeded();
    assert.match(await contextDiagnostics.innerText(), /not wire size or a bill/);
    await screenshot("03a-context-replay-diagnostics");
    evidence.context_diagnostics_visible = true;
    await page.locator("#conversation-workflow-tab-workflows").click();
    const diagnostics = page.locator("[data-workflow-timing]").filter({ visible: true }).first();
    await diagnostics.waitFor({ state: "visible" });
    await diagnostics.locator("summary").click();
    await screenshot("03b-workflow-span-diagnostics");
    evidence.workflow_timing_visible = true;
    await page.locator("#conversation-workflow-tab-conversation").click();
  }
  await page.locator('.task-files-header-entry[data-action="open-task-rail-tab"]').click();
  await page.locator('[data-action="open-artifact-preview"]').filter({ visible: true }).first().click();
  await page.getByRole("heading", { name: "Backend API", exact: true }).waitFor();
  await screenshot("04-markdown-preview");
  evidence.markdown_preview = true;
  evidence.completion = { nodes: completed.detail.dag.nodes.map(({ name, status }) => ({ name, status })), checkpoint: completed.session.task_checkpoint.status };
  evidence.ok = true;
} catch (error) {
  evidence.error = error.stack;
  process.exitCode = 1;
  if (page) { evidence.visible_text = (await page.locator("body").innerText()).slice(-12000); await screenshot("99-failure").catch(() => {}); }
} finally {
  await browser?.close();
  for (const child of processes.reverse()) if (child.exitCode === null && child.signalCode === null) child.kill();
  await Promise.all(processes.map((child) => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((resolve) => child.once("exit", resolve))));
  for (const handle of handles) await handle.close();
  if (provider) await new Promise((resolve) => provider.close(resolve));
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ ok: evidence.ok, output, error: evidence.error || null }));
}


