import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { runProjectRepairScenarios } from "./project-repair-e2e.mjs";
import { fetchE2E } from "./e2e-fetch.mjs";

const { WebSocket } = createRequire(new URL("../services/control-plane/package.json", import.meta.url))("ws");

// Real Control Plane process, HTTP APIs, SQLite, tools and WebSocket events.
// Only the remote model is substituted with a deterministic HTTP/SSE fixture.
const root = path.resolve(import.meta.dirname, "..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const outputDir = path.join(root, "output", "standalone-multi-agent-e2e", stamp);
const dataDir = path.join(root, "tmp", "standalone-multi-agent-e2e", stamp);
const model = "collaboration-fixture";
const alternateModel = "collaboration-fixture-updated";
const connectionId = "collaboration-provider";
const trace = [];
const logs = [];
const sockets = new Set();
const report = { ok: false, started_at: new Date().toISOString(), model_mode: "deterministic-http-fixture", server_boundary: "standalone-process", dag_execution_boundary: "control-plane-in-process", output_dir: outputDir, data_dir: dataDir, server_processes: [], scenarios: [] };
let child;
let baseUrl;
let providerPort;
let isolationBarrier;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const save = (name, value) => writeFile(path.join(outputDir, name), `${JSON.stringify(value, null, 2)}\n`);

async function listen(server) {
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return server.address().port;
}

function jsonObjectAt(text, start) {
  const begin = text.indexOf("{", start);
  assert.ok(begin >= 0, "Missing dependency manifest");
  let depth = 0, quoted = false, escaped = false;
  for (let i = begin; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (escaped) escaped = false; else if (c === "\\") escaped = true; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return JSON.parse(text.slice(begin, i + 1));
  }
  throw new Error("Incomplete dependency manifest");
}

function tool(name, args, id) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

function toolResults(payload) {
  return (payload.messages || []).filter((m) => m.role === "tool").map((m) => {
    try { return JSON.parse(m.content); } catch { return m.content; }
  });
}

async function modelReply(payload, entry) {
  const prompt = (payload.messages || []).map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
  const results = toolResults(payload);
  const offered = (payload.tools || []).map((t) => t.function?.name);
  entry.offered_tools = offered;
  entry.tool_results = results;
  if (offered.includes("my_mate_connection_probe")) {
    entry.phase = "probe";
    return results.length ? { content: "Probe continuation OK." } : { tool_calls: [tool("my_mate_connection_probe", {}, "probe")] };
  }
  if (prompt.includes("MEMORY_EXTRACTION_V1")) {
    entry.phase = "memory-extraction";
    entry.provider_body = payload;
    return { content: JSON.stringify({ memories: [{ operation: "create", scope_kind: "project", kind: "decision",
      content: "REPAIR_PROJECT_PROPOSAL: This project uses the stable release channel for future deployments.",
      confidence: 0.95, importance: 0.8, sensitivity: "normal", tags: [], rationale: "Explicit project convention" }] }) };
  }
  if (prompt.includes("MEMORY_CASE=")) {
    entry.phase = "memory";
    entry.provider_body = payload;
    return { content: "Acknowledged. The requested check is complete." };
  }
  if (prompt.includes("Act as the Main Agent completing a multi-Agent task")) {
    entry.phase = "synthesis";
    return { content: "The multi-Agent workflow reached its recorded terminal state. Parallel work, dependency handoffs and the review outcome are recorded in the DAG evidence." };
  }
  if (prompt.includes("Act as the Main Agent coordinating the existing DAG at a node outcome boundary")) {
    entry.phase = "coordination";
    if (prompt.includes("isolation-slow-b") && isolationBarrier && !isolationBarrier.released) {
      entry.isolation = "blocked-coordination";
      await isolationBarrier.promise;
      entry.released_at = Date.now();
    }
    return { content: "Recorded the durable node outcome. Continue eligible unfinished nodes; preserve any pending human approval." };
  }
  // The task objective precedes upstream excerpts in the provider context.
  const marker = prompt.match(/E2E_TASK=(CLOCK_A|CLOCK_B|JOIN|REVIEW|FAN_FALSE|FAN_TRUE|RESTORE_WORK|RESTORE_FINAL|BLOCKED_B)/u)?.[1];
  entry.phase = marker || "unknown";
  if (!marker) {
    entry.unexpected_prompt = prompt;
    throw new Error("Unexpected model invocation; see provider-trace.json");
  }
  if (marker === "BLOCKED_B") {
    assert.ok(isolationBarrier, "Blocked worker requires an active isolation scenario");
    entry.isolation = "blocked-worker";
    await isolationBarrier.promise;
    entry.released_at = Date.now();
    return { content: JSON.stringify({ completed: true, barrier_released: true }) };
  }
  if (["CLOCK_A", "CLOCK_B", "RESTORE_WORK"].includes(marker)) {
    if (!results.length) {
      assert.ok(offered.includes("system_clock_read"), `${marker}: clock capability missing`);
      await delay(750);
      return { tool_calls: [tool("system_clock_read", {}, `clock-${entry.id}`)] };
    }
    const receipt = results.at(-1);
    assert.ok(!receipt.is_error && receipt.ok !== false, JSON.stringify(receipt));
    return { content: JSON.stringify({ branch: marker, clock_receipt: receipt, completed: true }) };
  }
  if (marker === "JOIN") {
    const prefix = "Direct dependency manifest (durable Control Plane pins):\n";
    assert.ok(prompt.includes(prefix), "Join did not receive durable dependency pins");
    const bundle = jsonObjectAt(prompt, prompt.indexOf(prefix) + prefix.length);
    entry.dependencies = bundle.dependencies;
    assert.equal(bundle.dependencies.length, 2);
    if (!results.length) {
      assert.ok(offered.includes("agent_dependency_result_read"));
      return { tool_calls: [tool("agent_dependency_result_read", { mode: "batch", requests: bundle.dependencies.map((dep) => ({ mode: "complete", result_id: dep.result.result_id, field: "summary", digest: dep.result.summary.content_digest })) }, `join-${entry.id}`)] };
    }
    const read = results.at(-1);
    assert.ok(!read.is_error && read.ok !== false, JSON.stringify(read));
    const text = JSON.stringify(read);
    assert.ok(text.includes("CLOCK_A") && text.includes("CLOCK_B"), "Join must read both actual upstream results");
    return { content: JSON.stringify({ joined: true, branches: ["CLOCK_A", "CLOCK_B"], evidence_read: true }) };
  }
  if (marker === "REVIEW") {
    const prefix = "Upstream execution evidence (durable Control Plane records, not model claims):\n";
    assert.ok(prompt.includes(prefix), "Reviewer needs the joined result");
    const bundle = jsonObjectAt(prompt, prompt.indexOf(prefix) + prefix.length).review_targets;
    entry.dependencies = bundle.dependencies;
    assert.equal(bundle.dependencies.length, 1);
    assert.equal(bundle.dependencies[0].result.typed_output.joined, true);
    assert.equal(bundle.dependencies[0].result.typed_output.evidence_read, true);
    assert.deepEqual(bundle.dependencies[0].result.typed_output.branches, ["CLOCK_A", "CLOCK_B"]);
    return { content: JSON.stringify({ verdict: "accepted", criteria: [{ name: "parallel workers and dependency join", passed: true, detail: "Both branches and the verified dependency read are present in the joined result." }], issues: [], required_revisions: [] }) };
  }
  if (marker.startsWith("FAN_")) { await delay(200); return { content: JSON.stringify({ processed: true, approved: marker === "FAN_TRUE" }) }; }
  return { content: JSON.stringify({ resumed_after_approval: true, completed: true }) };
}

const provider = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/v1/models") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [model, alternateModel].map(id => ({ id })) })); return; }
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
  const entry = { id: trace.length + 1, started_at: Date.now() };
  trace.push(entry);
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    const responseModel = payload.model || model;
    entry.model = payload.model;
    entry.streaming = payload.stream === true;
    const reply = await modelReply(payload, entry);
    entry.reply = reply;
    const finish = reply.tool_calls ? "tool_calls" : "stop";
    const usage = { prompt_tokens: 100, completion_tokens: 50 };
    if (payload.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const delta = reply.tool_calls ? { tool_calls: reply.tool_calls.map((t, index) => ({ index, ...t })) } : reply;
      res.write(`data: ${JSON.stringify({ model: responseModel, choices: [{ delta, finish_reason: null }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ model: responseModel, choices: [{ delta: {}, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`);
    } else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model: responseModel, choices: [{ message: { role: "assistant", ...reply }, finish_reason: finish }], usage }));
  } catch (error) {
    entry.error = error.stack;
    res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: error.message } }));
  } finally { entry.finished_at = Date.now(); }
});

async function request(route, body, expectedStatus, method = body === undefined ? "GET" : "POST", headers = {}) {
  const response = await fetchE2E(`${baseUrl}${route}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) }, code => {
    (report.transport_retries ||= []).push({ route, code, method });
  });
  const value = await response.json();
  if (expectedStatus) assert.equal(response.status, expectedStatus, JSON.stringify(value));
  else assert.ok(response.ok, `${route}: ${response.status} ${JSON.stringify(value)}`);
  return value;
}

async function poll(label, get, accept, timeout = 90_000) {
  const end = Date.now() + timeout;
  let value;
  while (Date.now() < end) {
    value = await get();
    if (accept(value)) return value;
    await delay(200);
  }
  await save(`timeout-${label}.json`, value);
  throw new Error(`Timed out: ${label}; see ${outputDir}`);
}

function serverEnvironment(port, runtimeDataDir = dataDir) {
  return { ...process.env, NODE_ENV: "development", PORT: String(port), MY_MATE_DATA_DIR: runtimeDataDir, MY_MATE_SQLITE_PATH: path.join(runtimeDataDir, "_storage", "control-plane.sqlite3"), MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_ALLOW_DEV_IDENTITY: "1", MY_MATE_INTERNAL_AUTH_SECRET: "", MY_MATE_DESKTOP_BRIDGE_TOKEN: "synthetic-local-bridge", MY_MATE_DESKTOP_RUNTIME: "1", MY_MATE_DESKTOP_STARTUP_CONVERSATION_RECOVERY: "0", MY_MATE_PROVIDER_SECRET_KEY: "standalone-e2e-synthetic-secret-32-bytes", MY_MATE_MEMORY_SECRET_KEY: "standalone-e2e-memory-synthetic-secret", MY_MATE_RUNTIME_DISPATCHER: "local", MY_MATE_EXECUTION_ADAPTER: "local", MY_MATE_ENABLE_LOCAL_EXECUTION: "true", MY_MATE_AGENT_DAG_EXECUTION_BOUNDARY: "control-plane-in-process", MY_MATE_STARTUP_RECOVERY_GRACE_MS: "1000", MY_MATE_DESKTOP_CONTROL_DIR: path.join(runtimeDataDir, "desktop-control") };
}

async function startServer(port, runtimeDataDir = dataDir) {
  child = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", "src/server.ts"], {
    cwd: path.join(root, "services", "control-plane"), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: serverEnvironment(port, runtimeDataDir),
  });
  report.server_processes.push({ pid: child.pid, started_at: new Date().toISOString() });
  child.stdout.on("data", (v) => logs.push(String(v)));
  child.stderr.on("data", (v) => logs.push(String(v)));
  child.on("error", (error) => logs.push(error.stack));
  await poll("server-health", async () => {
    if (child.exitCode !== null) throw new Error(`Server exited ${child.exitCode}: ${logs.slice(-8).join("")}`);
    try { return await request("/health"); } catch { return null; }
  }, Boolean, 45_000);
  console.log(`Control Plane listening at ${baseUrl} (PID ${child.pid})`);
}

async function stopServer() {
  for (const socket of sockets) socket.terminate();
  sockets.clear();
  if (child && child.exitCode === null && child.signalCode === null) { const exit = new Promise((resolve) => child.once("exit", resolve)); child.kill(); await exit; }
}

const agentTools = ["system_clock_read", "agent_dependency_result_read", "dag_status", "dag_propose", "agent_list"];
async function configure() {
  await request("/api/registry/provider-connections", { connection_id: connectionId, name: "Standalone collaboration fixture", agent_runtime: "codex", provider: "e2e-local", protocol: "openai-compatible", base_url: `http://127.0.0.1:${providerPort}`, models: [model, alternateModel], default_model: model, credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "synthetic-test-key", status: "active", metadata: { test_fixture: "standalone-multi-agent-e2e" } });
  const tested = await request(`/api/registry/provider-connections/${connectionId}/test`, { model });
  assert.equal(tested.verification.status, "verified", JSON.stringify(tested));
  report.provider_verification = tested.verification;
  assert.equal((await request(`/api/registry/provider-connections/${connectionId}/test`, { model: alternateModel })).verification.status, "verified");
  for (const [id, role] of [["main", "orchestrator"], ["worker-a", "worker"], ["worker-b", "worker"], ["join", "worker"], ["review", "reviewer"]]) {
    await request("/api/agents", { agent_id: `collab-${id}`, name: `E2E ${id}`, version: { role, system_prompt: "Execute only the assigned E2E task and report actual tool evidence.", model_policy: { deployment_id: null, provider_connection_id: connectionId, model, allow_runtime_override: false }, tool_policy: { allowed_tools: agentTools, denied_tools: [], max_tool_rounds: 8 }, skill_policy: { locked_skills: [], dynamic_activation: false, denied_skills: [] }, workspace_policy: { read: true, write: false, allowed_project_ids: [] }, autonomy_ceiling: "autopilot" } });
  }
  const settings = await fetch(`${baseUrl}/api/memory-settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ background_review: { enabled: false } }) });
  assert.ok(settings.ok);
}

function node(id, marker, deps = [], extra = {}) {
  return { node_id: id, name: id, kind: "agent_task", objective: `E2E_TASK=${marker}. Complete the assigned step with durable evidence.`, agent_selector: { agent_id: id === "b" ? "collab-worker-b" : id === "review" ? "collab-review" : id === "join" ? "collab-join" : "collab-worker-a", role: id === "review" ? "reviewer" : "worker" }, depends_on: deps, join_policy: "all", allowed_tools: ["system_clock_read", "agent_dependency_result_read"], autonomy_mode: "autopilot", max_tool_rounds: 6, ...extra };
}

async function createDag(name, nodes, extra = {}) {
  const created = await request("/api/sessions", { title: name, initial_message: `Use multiple Agents in a durable DAG workflow with parallel execution and dependency handoffs: ${name}.`, provider_connection_id: connectionId, model, agent_id: "collab-main", agent_binding_mode: "pinned", defer_conversation_reply: true, autonomy_mode: "autopilot" });
  const sessionId = created.session.session_id;
  const events = [];
  const socket = new WebSocket(`${baseUrl.replace("http", "ws")}/api/sessions/${sessionId}/conversation`);
  sockets.add(socket);
  socket.on("message", (data) => { try { events.push(JSON.parse(String(data))); } catch {} });
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const proposed = await request(`/api/sessions/${sessionId}/dag-proposals`, { source_kind: "manual", dag_definition: { schema_version: 1, title: name, objective: created.session.current_goal || `Execute multi-Agent DAG ${name}`, source: { kind: "manual" }, nodes, policy: { max_concurrency: 3, max_total_agent_runs: 12, max_total_tool_rounds: 40 }, ...extra } });
  await save(`${name}-proposal.json`, proposed);
  const confirmed = await request(`/api/sessions/${sessionId}/dag-proposals/${proposed.proposal.proposal_id}/confirm`, { confirmed_by: "e2e", start: false });
  const dagId = confirmed.proposal.compiled_agent_dag_id;
  assert.ok(dagId, JSON.stringify(confirmed));
  await request(`/api/agent-dags/${dagId}/run`, {});
  return { name, sessionId, dagId, events };
}

const dagNode = (body, id) => body.dag.nodes.find((n) => n.definition_node_id === id || n.metadata?.definition_node_id === id || n.node_id === id);
async function snapshot(scenario) {
  const body = await request(`/api/agent-dags/${scenario.dagId}`);
  const events = await request(`/api/agent-dags/${scenario.dagId}/events?limit=500`);
  const messages = await request(`/api/sessions/${scenario.sessionId}/messages?limit=500`);
  await save(`${scenario.name}-evidence.json`, { ...body, events, session_messages: messages, websocket_events: scenario.events });
  assert.equal(events.has_more, false, "Event evidence must be complete");
  assert.equal(messages.has_more, false, "Message evidence must be complete");
  assert.equal(new Set(events.items.map((e) => e.event_id)).size, events.items.length);
  assert.equal(new Set(events.items.map((e) => e.sequence)).size, events.items.length);
  return { body, events: events.items, messages: messages.items };
}

async function complete(scenario, expectedStatus = "completed") {
  await poll(scenario.name, () => request(`/api/agent-dags/${scenario.dagId}`), (v) => ["completed", "failed", "cancelled"].includes(v.dag.status));
  let evidence = await snapshot(scenario);
  assert.equal(evidence.body.dag.status, expectedStatus, JSON.stringify(evidence.body.dag.nodes.map((n) => ({ name: n.name, status: n.status, error: n.metadata?.error_code }))));
  await poll(`${scenario.name}-summary`, () => request(`/api/sessions/${scenario.sessionId}/messages?limit=500`), (v) => v.items.some((m) => m.content?.orchestration_summary === true));
  evidence = await snapshot(scenario);
  const summaries = evidence.messages.filter((m) => m.content?.orchestration_summary === true);
  assert.equal(summaries.length, 1, "Exactly one Main Agent final summary");
  assert.equal(summaries[0].content.agent_dag_id, scenario.dagId);
  assert.equal(summaries[0].content.agent_dag_status, expectedStatus);
  assert.equal(evidence.events.some((e) => e.type === "route.degraded"), false);
  return evidence;
}

async function memorySession(name, text) {
  const created = await request("/api/sessions", { title: name, initial_message: `MEMORY_CASE=${name}. ${text}`, provider_connection_id: connectionId, model, agent_id: "collab-main", defer_conversation_reply: true });
  return created.session;
}

async function memoryTurn(sessionId, text) {
  const socket = new WebSocket(`${baseUrl.replace("http", "ws")}/api/sessions/${sessionId}/conversation`);
  sockets.add(socket);
  const events = [];
  socket.on("message", (data) => { try { events.push(JSON.parse(String(data))); } catch {} });
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const start = trace.length;
  const requestId = `memory-${Date.now()}`;
  socket.send(JSON.stringify({ type: "conversation.send", request_id: requestId, ...(text ? { content: text } : { resume_latest_user: true }) }));
  await poll(requestId, async () => events, (all) => all.some((e) => e.request_id === requestId && ["conversation.completed", "conversation.error"].includes(e.type)));
  assert.equal(events.some((e) => e.type === "conversation.error"), false, JSON.stringify(events));
  const calls = trace.slice(start).filter((t) => t.phase === "memory");
  assert.ok(calls.length > 0, "A real Provider HTTP request must occur");
  socket.close();
  sockets.delete(socket);
  return calls;
}

async function memoryScenarios(port) {
  console.log("Starting real-server Memory scenarios");
  await request("/api/memory-settings", { enabled: true, automatic_recall: { enabled: true }, background_review: { enabled: false } }, 200, "PUT");
  const privateSession = await memorySession("private-purge", "Tell me the quasar rollout lesson.");
  const canary = "PRIVATE_RECALL_PURGE_CANARY_7429";
  const memory = await request("/api/memories", { scope_kind: "user", kind: "lesson", sensitivity: "private", content: `quasar rollout lesson ${canary}` });
  const first = await memoryTurn(privateSession.session_id);
  assert.ok(JSON.stringify(first.map((c) => c.provider_body)).includes(canary), "Private lesson must reach the current Provider turn");
  const before = await request(`/api/sessions/${privateSession.session_id}`);
  assert.ok(!JSON.stringify(before.session.metadata).includes(canary), "Private recall cannot enter the reusable turn log");
  await request(`/api/memories/${memory.memory_id}`, { expected_version: memory.version }, 200, "DELETE");
  await request(`/api/memories/${memory.memory_id}/purge`, { confirm_memory_id: memory.memory_id });
  await request("/api/memory-settings", { enabled: false }, 200, "PUT");
  const second = await memoryTurn(privateSession.session_id, "MEMORY_CASE=private-purge. What is the next quasar rollout step?");
  assert.ok(!JSON.stringify(second.map((c) => c.provider_body)).includes(canary), "Purged recall leaked into the next Provider request");
  const after = await request(`/api/sessions/${privateSession.session_id}`);
  assert.ok(!JSON.stringify(after.session.metadata).includes(canary));
  await save("memory-private-purge.json", { session_id: privateSession.session_id, memory_id: memory.memory_id, before_calls: first.map((c) => c.id), after_calls: second.map((c) => c.id), session_metadata_clean: true });
  report.scenarios.push({ name: "memory-private-purge", passed: true, recalled_before_purge: true, replayed_after_purge: false });
  console.log("PASS private recall, purge, disabled next turn without stale replay");

  await request("/api/memory-settings", { enabled: true, scope_policy: { project_memory_enabled: true } }, 200, "PUT");
  const projects = [];
  for (const label of ["A", "B"]) {
    const session = await memorySession(`project-${label}`, "Recall the nebula deployment procedure.");
    const projectPath = path.join(dataDir, `project-${label}`);
    await mkdir(projectPath, { recursive: true });
    const binding = await request("/api/internal/desktop/workspace-bindings", { session_id: session.session_id, desktop_instance_id: "memory-live", capability_id: `memory-${label}`, root_path: projectPath, display_name: `Project ${label}`, access: "snapshot-read", scope: "session" }, undefined, "POST", { authorization: "Bearer synthetic-local-bridge" });
    assert.ok(binding.project?.project_id, JSON.stringify(binding));
    const projectCanary = `PROJECT_${label}_NEBULA_CANARY`;
    await request("/api/memories", { scope_kind: "project", scope_id: binding.project.project_id, kind: "lesson", content: `nebula deployment procedure ${projectCanary}` });
    projects.push({ session, project_id: binding.project.project_id, canary: projectCanary });
  }
  assert.notEqual(projects[0].project_id, projects[1].project_id);
  for (const project of projects) {
    const calls = await memoryTurn(project.session.session_id);
    const body = JSON.stringify(calls.map((c) => c.provider_body));
    assert.ok(body.includes(project.canary), `Own project memory was missing: ${project.project_id}`);
    assert.ok(!body.includes(projects.find((p) => p !== project).canary), "Foreign project memory crossed the boundary");
  }
  await save("memory-project-isolation.json", projects.map((p) => ({ session_id: p.session.session_id, project_id: p.project_id, canary: p.canary })));
  report.scenarios.push({ name: "memory-project-isolation", passed: true, projects: 2, cross_project_leak: false });
  console.log("PASS project-specific automatic recall without cross-project leakage");

  await request("/api/memory-settings", { enabled: true, background_review: { enabled: true }, intelligence: { extraction_mode: "deterministic" } }, 200, "PUT");
  const queueSession = await memorySession("queue-restart", "I prefer all engineering reports in Chinese with supporting verification evidence.");
  await memoryTurn(queueSession.session_id);
  const query = "/api/memories?scope_kind=user&query=engineering";
  assert.equal((await request(query)).items.length, 0, "Background review must still be queued before restart");
  const restartedAt = Date.now();
  await stopServer();
  await startServer(port);
  const recovered = await poll("memory-queue-recovery", () => request(query), (v) => v.items.length > 0, 90_000);
  assert.equal(recovered.items.length, 1, "Recovery must produce exactly one memory");
  assert.equal(recovered.items[0].scope_id, memory.scope_id, "Recovery must preserve the originating principal");
  const memoryId = recovered.items[0].memory_id;
  const reviews = await request(`/api/sessions/${queueSession.session_id}/memory-reviews`);
  await save("memory-queue-recovery.json", { elapsed_ms: Date.now() - restartedAt, memories: recovered.items, reviews });
  await stopServer();
  await startServer(port);
  assert.deepEqual((await request(query)).items.map((m) => m.memory_id), [memoryId]);
  report.scenarios.push({ name: "memory-queue-restart", passed: true, memory_id: memoryId, recovered_count: 1, preserved_principal: true });
  console.log("PASS durable background review after process restart");
}

async function concurrentDagDeliveryScenario() {
  let release;
  isolationBarrier = { released: false, promise: new Promise(resolve => { release = resolve; }) };
  const releaseBlockedDag = () => { isolationBarrier.released = true; release(); };
  const slow = await createDag("isolation-slow-b", [
    node("quick", "FAN_TRUE", [], { allowed_tools: [] }),
    node("blocked", "BLOCKED_B", [], { allowed_tools: [] }),
  ]);
  let fast;
  let failure;
  let deliveryEvidence;
  try {
    await poll("isolation-barriers-active", async () => trace, entries =>
      entries.some(entry => entry.isolation === "blocked-worker" && !entry.finished_at)
      && entries.some(entry => entry.isolation === "blocked-coordination" && !entry.finished_at), 20_000);
    const slowBefore = await snapshot(slow);
    assert.equal(slowBefore.body.dag.status, "running");
    fast = await createDag("isolation-fast-a", [node("fast", "CLOCK_A")]);
    assert.notEqual(fast.sessionId, slow.sessionId, "A and B must use independent Main Sessions");
    const started = Date.now();
    await poll("independent-dag-final-delivery", async () => ({
      dag: (await request(`/api/agent-dags/${fast.dagId}`)).dag,
      messages: (await request(`/api/sessions/${fast.sessionId}/messages?limit=500`)).items,
      websocket: fast.events,
    }), state => state.dag.status === "completed"
      && state.messages.some(message => message.content?.orchestration_summary === true && message.content.agent_dag_id === fast.dagId)
      && state.websocket.some(event => event.type === "conversation.completed" && event.assistant_message?.content?.agent_dag_id === fast.dagId), 15_000);
    assert.equal(isolationBarrier.released, false);
    assert.equal(trace.some(entry => entry.isolation && entry.finished_at), false, "B must still be blocked when A is delivered");
    const slowWhileDelivered = await snapshot(slow);
    assert.equal(slowWhileDelivered.body.dag.status, "running");
    assert.equal(dagNode(slowWhileDelivered.body, "quick").status, "completed");
    assert.equal(dagNode(slowWhileDelivered.body, "blocked").status, "running");
    await complete(fast);
    deliveryEvidence = { fast_dag_id: fast.dagId, slow_dag_id: slow.dagId,
      fast_delivery_ms: Date.now() - started, slow_status_at_fast_delivery: slowWhileDelivered.body.dag.status,
      coordination_still_blocked: true, worker_still_blocked: true };
  } catch (error) {
    failure = error;
    await save("independent-dag-delivery-failure.json", { error: error.stack, barrier_released: isolationBarrier.released,
      blocked_provider_requests: trace.filter(entry => entry.isolation),
      fast: fast ? await snapshot(fast) : null, slow: await snapshot(slow) });
  } finally {
    releaseBlockedDag();
  }
  try {
    await complete(slow);
    if (failure && fast) await complete(fast);
    await save("independent-dag-after-release.json", { slow: await snapshot(slow),
      fast: fast ? await snapshot(fast) : null, provider_requests: trace.filter(entry => entry.isolation) });
  } finally {
    isolationBarrier = undefined;
  }
  report.scenarios.push({ name: "independent-dag-delivery", passed: !failure, fast_dag_id: fast?.dagId, slow_dag_id: slow.dagId,
    blocked_coordination_isolated: !failure, websocket_delivered_before_release: !failure,
    completed_after_release: true, ...(failure ? { error: failure.message } : {}) });
  if (failure) throw failure;
  await save("independent-dag-delivery.json", deliveryEvidence);
  console.log("PASS independent DAG final delivery while another worker and Main coordination remain blocked");
}

async function run() {
  await mkdir(outputDir, { recursive: true });
  console.log(`Evidence directory: ${outputDir}`);
  providerPort = await listen(provider);
  const reservation = http.createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  baseUrl = `http://127.0.0.1:${port}`;
  report.control_plane_url = baseUrl;
  try {
    await startServer(port);
    await configure();
    const repairDataDir = path.join(dataDir, "relational");
    const repairs = () => runProjectRepairScenarios({ root, dataDir: repairDataDir, request, poll, save, trace, report, model, alternateModel, connectionId,
      memorySession, memoryTurn, configure, stopServer, startServer: () => startServer(port, repairDataDir), env: serverEnvironment(port, repairDataDir) });
    if (process.argv.includes("--repair-only")) { await repairs(); report.ok = true; return; }
    if (process.argv.includes("--memory-only")) { await memoryScenarios(port); report.ok = true; return; }
    if (process.argv.includes("--isolation-only")) { await concurrentDagDeliveryScenario(); report.ok = true; return; }
    const parallel = await createDag("parallel-fanin-review", [node("a", "CLOCK_A"), node("b", "CLOCK_B"), node("join", "JOIN", ["a", "b"]), node("review", "REVIEW", ["join"], { kind: "reviewer" })]);
    const p = await complete(parallel);
    const [a, b, join] = ["a", "b", "join"].map((id) => dagNode(p.body, id));
    assert.ok(p.body.dag.nodes.every((n) => n.status === "completed"));
    const clockA = trace.find((t) => t.phase === "CLOCK_A" && t.reply?.tool_calls);
    const clockB = trace.find((t) => t.phase === "CLOCK_B" && t.reply?.tool_calls);
    assert.ok(clockA.started_at < clockB.finished_at && clockB.started_at < clockA.finished_at, "Workers must actually overlap");
    const seq = (type, id) => p.events.find((e) => e.type === type && e.node_id === id)?.sequence;
    assert.ok(seq("node.started", join.node_id) > Math.max(seq("node.completed", a.node_id), seq("node.completed", b.node_id)), "Join started before both dependencies completed");
    const runs = p.body.agent_runs;
    assert.equal(new Set(runs.map((r) => r.session_id)).size, 4, "Each node needs its own child Session");
    assert.ok(parallel.events.some((e) => e.type === "conversation.completed" && e.assistant_message?.content?.agent_dag_id === parallel.dagId), "WebSocket must deliver this DAG's final message");
    for (const n of p.body.dag.nodes) {
      assert.equal(p.events.filter((e) => e.type === "node.started" && e.node_id === n.node_id).length, 1);
      assert.equal(p.events.filter((e) => e.type === "node.completed" && e.node_id === n.node_id).length, 1);
    }
    assert.ok(seq("node.started", dagNode(p.body, "review").node_id) > seq("node.completed", join.node_id));
    report.scenarios.push({ name: parallel.name, passed: true, dag_id: parallel.dagId, child_runs: runs.length, websocket_events: parallel.events.length, overlap_ms: Math.min(clockA.finished_at, clockB.finished_at) - Math.max(clockA.started_at, clockB.started_at) });
    console.log("PASS parallel workers, real tools, dependency reader, reviewer, Main Agent summary");
    await concurrentDagDeliveryScenario();

    for (const mode of ["false", "true", "empty"]) {
      const scenario = await createDag(`fanout-${mode}`, [
        { node_id: "loop", name: "Loop", kind: "fanout", objective: "Expand bounded items", metadata: { workflow_config: { loop: { items_path: "items", item_key: "work_item", index_key: "work_index", max_iterations: 4, concurrency: 2 } } } },
        node("branch", mode === "true" ? "FAN_TRUE" : "FAN_FALSE", ["loop"], { allowed_tools: [] }),
        { node_id: "combine", name: "Combine", kind: "combine", objective: "Join matching branches", depends_on: ["branch"] },
      ], { initial_state: { items: mode === "empty" ? [] : [{ id: "a" }, { id: "b" }, { id: "c" }] }, edges: [{ edge_id: "conditional-join", from_node_id: "branch", from_port: "success", to_node_id: "combine", to_port: "input", condition: mode === "empty" ? null : { path: "handoff.content.approved", op: "eq", value: true } }] });
      const evidence = await complete(scenario, mode === "false" ? "failed" : "completed");
      const combine = dagNode(evidence.body, "combine");
      assert.equal(combine.status, mode === "false" ? "skipped" : "completed");
      const branchRuns = evidence.body.agent_runs.filter((r) => r.kind === "delegation");
      assert.equal(branchRuns.length, mode === "empty" ? 0 : 3);
      assert.ok(branchRuns.every((r) => r.status === "completed"));
      assert.equal(new Set(branchRuns.map((r) => r.node_run_id)).size, branchRuns.length);
      const edges = evidence.body.dag.edges.filter((e) => e.to_node_id === combine.node_id);
      assert.equal(edges.length, mode === "empty" ? 1 : 3);
      if (mode !== "empty") {
        for (const edge of edges) assert.deepEqual(edge.condition, { path: "handoff.content.approved", op: "eq", value: true });
        assert.deepEqual(evidence.body.dag.nodes.filter((n) => Number.isInteger(n.metadata?.dynamic_fanout?.item_index)).map((n) => n.metadata.dynamic_fanout.item_index).sort(), [0, 1, 2]);
        assert.deepEqual(evidence.body.tasks.filter((t) => t.context?.fanout_item).map((t) => t.context.fanout_item.id).sort(), ["a", "b", "c"]);
      } else {
        assert.equal(dagNode(evidence.body, "branch").status, "skipped");
        assert.equal(edges[0].from_node_id, dagNode(evidence.body, "loop").node_id);
        assert.deepEqual(combine.depends_on, [dagNode(evidence.body, "loop").node_id]);
      }
      if (mode === "false") assert.ok(evidence.events.some((e) => e.type === "run.failed" && e.payload.code === "agent_dag_route_unmatched"), "No selected terminal route must fail closed");
      report.scenarios.push({ name: scenario.name, passed: true, dag_id: scenario.dagId, dag_status: evidence.body.dag.status, child_runs: branchRuns.length, combine_status: combine.status });
      console.log(`PASS fanout-${mode}`);
    }

    const restore = await createDag("restart-human-gate", [node("work", "RESTORE_WORK"), { node_id: "approval", name: "Approval", kind: "human_gate", objective: "Approve completed work before final step", depends_on: ["work"], human_gate: { gate_type: "approval", prompt: "Continue?", auto_resume: true } }, node("final", "RESTORE_FINAL", ["approval"])]);
    const before = await poll("pending-gate", () => request(`/api/agent-dags/${restore.dagId}`), (v) => v.dag.status === "waiting_human" && v.gates.some((g) => g.status === "pending"));
    await save("restart-before.json", before);
    await request(`/api/agent-dags/${restore.dagId}/run`, {}, 409);
    const workerCalls = trace.filter((t) => t.phase === "RESTORE_WORK").length;
    const gate = before.gates.find((g) => g.status === "pending");
    const workRunIds = before.agent_runs.filter((r) => r.node_run_id === dagNode(before, "work").node_id).map((r) => r.agent_run_id);
    assert.equal(workRunIds.length, 1);
    assert.equal(before.agent_runs.some((r) => r.node_run_id === dagNode(before, "final").node_id), false);
    assert.equal(trace.some((t) => t.phase === "RESTORE_FINAL"), false);
    await stopServer();
    await startServer(port);
    const after = await request(`/api/agent-dags/${restore.dagId}`);
    assert.equal(after.dag.status, "waiting_human");
    assert.equal(after.gates.find((g) => g.gate_id === gate.gate_id)?.status, "pending");
    assert.equal(dagNode(after, "work").status, "completed");
    assert.equal(after.agent_runs.some((r) => r.node_run_id === dagNode(after, "final").node_id), false);
    assert.equal(trace.some((t) => t.phase === "RESTORE_FINAL"), false);
    const resolution = await request(`/api/agent-dags/${restore.dagId}/gates/${gate.gate_id}/resolve`, { approved: true, response: { approved: true } });
    assert.equal(resolution.auto_resume_started, true);
    const restored = await complete(restore);
    assert.deepEqual(restored.body.agent_runs.filter((r) => r.node_run_id === dagNode(after, "work").node_id).map((r) => r.agent_run_id), workRunIds);
    assert.equal(restored.body.agent_runs.filter((r) => r.node_run_id === dagNode(after, "final").node_id).length, 1);
    assert.ok(restored.events.find((e) => e.type === "node.started" && e.node_id === dagNode(after, "final").node_id).sequence > restored.events.find((e) => e.type === "node.completed" && e.node_id === dagNode(after, "approval").node_id).sequence);
    assert.equal(trace.filter((t) => t.phase === "RESTORE_WORK").length, workerCalls, "Restart replayed completed work");
    report.scenarios.push({ name: restore.name, passed: true, dag_id: restore.dagId, preserved_gate_id: gate.gate_id, repeated_worker_calls: 0 });
    console.log("PASS restart, persisted approval, resume without repeated work");
    await memoryScenarios(port);
    await repairs();
    assert.equal(trace.filter((t) => t.error).length, 0, "Provider fixture encountered unexpected calls");
    report.ok = true;
  } catch (error) { report.error = error.stack; throw error; }
  finally {
    await stopServer();
    provider.closeAllConnections();
    await new Promise((resolve) => provider.close(resolve));
    report.finished_at = new Date().toISOString();
    await save("report.json", report);
    await save("provider-trace.json", trace);
    await writeFile(path.join(outputDir, "control-plane.log"), logs.join(""));
    console.log(JSON.stringify(report, null, 2));
  }
}

run().catch((error) => { console.error(error.stack); process.exitCode = 1; });
