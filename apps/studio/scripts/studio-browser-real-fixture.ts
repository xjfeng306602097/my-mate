import http from "node:http";
import fs from "node:fs";
import path from "node:path";

type FixtureRequest = { body?: Record<string, unknown>; params: Record<string, string> };

const port = Number(process.env.MY_MATE_STUDIO_BROWSER_E2E_FIXTURE_PORT || 4630);
const providerPort = Number(process.env.MY_MATE_STUDIO_BROWSER_E2E_PROVIDER_PORT || 4631);
const businessDelayMs = Math.max(0, Number(process.env.MY_MATE_STUDIO_BROWSER_E2E_BUSINESS_DELAY_MS || 0));
const configuredDataDir = process.env.MY_MATE_STUDIO_BROWSER_E2E_DATA_DIR;
if (!configuredDataDir) throw new Error("MY_MATE_STUDIO_BROWSER_E2E_DATA_DIR is required for the Studio browser fixture.");
const dataDir = path.resolve(configuredDataDir);
process.env.MY_MATE_DATA_DIR = dataDir;
process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
process.env.MY_MATE_PROVIDER_SECRET_KEY ||= "studio-browser-real-fixture-secret-key-32";

const { overrideDataDir } = await import("../../../services/control-plane/src/config.js");
const { createJsonStorageBackend, setJsonStorageBackend } = await import("../../../services/control-plane/src/storage-backend.js");
const { createApp } = await import("../../../services/control-plane/src/app.js");
const { ConversationWebSocketHub } = await import("../../../services/control-plane/src/conversation-websocket.js");
const { createSession, getSession, saveSession } = await import("../../../services/control-plane/src/session-store.js");
const { createSessionMessage, listSessionMessages } = await import("../../../services/control-plane/src/session-message-store.js");
const { getLatestTaskCheckpoint } = await import("../../../services/control-plane/src/task-checkpoint-store.js");
const { upsertProviderConnection, recordProviderConnectionVerification } = await import("../../../services/control-plane/src/provider-connection-store.js");
const { getAgentDag, getAgentTask, listAgentDagGates, listAgentDags, saveAgentDag, saveAgentResult, saveAgentTask } = await import("../../../services/control-plane/src/agent-orchestration-store.js");
const { createAgentRun, upsertAgentDefinition, listAgentRuns, saveAgentRun } = await import("../../../services/control-plane/src/agent-runtime-store.js");
const { registerWorkspaceBinding } = await import("../../../services/control-plane/src/workspace-binding-store.js");
const { listAgentDagEvents } = await import("../../../services/control-plane/src/agent-dag-event-store.js");
const { listAgentResults } = await import("../../../services/control-plane/src/agent-orchestration-store.js");

overrideDataDir(dataDir);
setJsonStorageBackend(createJsonStorageBackend("file-json"), "legacy_file_json");
const workspaceId = "default";
const gateReviewerModel = "fixture-gate-reviewer";

const connection = upsertProviderConnection({
  connection_id: "studio-browser-provider", name: "Studio browser deterministic provider", agent_runtime: "codex", provider: "fixture", protocol: "openai-compatible",
  base_url: `http://127.0.0.1:${providerPort}/v1`, models: ["fixture-model", gateReviewerModel], default_model: "fixture-model", api_key: "fixture-key", credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: { e2e: true },
});
recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "deterministic local E2E fixture", duration_ms: 1, model: "fixture-model" });
recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "deterministic Reviewer fixture", duration_ms: 1, model: gateReviewerModel });
for (const [agentId, role] of [["default-agent", "orchestrator"], ["studio-browser-main", "orchestrator"], ["studio-browser-worker", "worker"], ["studio-browser-reviewer", "reviewer"]] as const) {
  upsertAgentDefinition({ agentId, name: agentId, createdBy: "studio-browser-real-fixture", version: { role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: role === "reviewer" ? gateReviewerModel : "fixture-model", allow_runtime_override: false }, capability_policy: { capability_tags: role === "reviewer" ? ["review"] : [], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] }, tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 2 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
}

function requireSessionId(req: FixtureRequest): string {
  const value = String(req.body?.session_id || "").trim();
  if (!value) throw new Error("session_id is required");
  return value;
}

async function seedGate(sessionId: string) {
  const objective = "A workflow that holds its Reviewer until the user approves.";
  const dag = await confirmFixtureDag(sessionId, {
    schema_version: 1, title: "Human Gate browser journey", objective,
    nodes: [
      { node_id: "human", name: "Human Gate", kind: "human_gate", objective: "Wait for browser approval.",
        human_gate: { gate_type: "approval", prompt: "Approve this mission before the Reviewer can start.", input_schema: {}, auto_resume: true, editable_paths: [] } },
      { node_id: "review", name: "Reviewer", kind: "reviewer", objective: "Stay queued until Human Gate approval.",
        agent_selector: { agent_id: "studio-browser-reviewer", agent_version: 1, role: "reviewer", capability_tags: ["review"] },
        depends_on: ["human"], allowed_tools: ["workspace_read_text"] },
    ],
    edges: [], state_schema: {}, initial_state: {}, policy: { max_concurrency: 1, max_total_agent_runs: 8 }, metadata: {},
  }, objective);
  await app.locals.runAgentDag(workspaceId, dag.dag_id);
  const gate = listAgentDagGates(workspaceId, dag.dag_id).find((item) => item.status === "pending");
  if (!gate) throw new Error("AgentDagRunner did not create the Human Gate.");
  return { dag_id: dag.dag_id, gate_id: gate.gate_id, reviewer_model: gateReviewerModel };
}

let providerMode: "success" | "fail" | "followup" = "success";
async function createConfirmedFixtureDag(sessionId: string, title: string, objective: string) {
  const dagDefinition = {
    schema_version: 1, definition_id: `fixture-${title}-${sessionId}`, revision: 1, source: { kind: "manual" }, title, objective,
    nodes: [
      { node_id: "worker", name: "Recoverable worker", kind: "agent_task", objective: "Complete a recoverable browser task.", agent_selector: { agent_id: "studio-browser-worker", agent_version: 1, role: "worker", capability_tags: [] }, depends_on: [], join_policy: "all", join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null, loop: null, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, allowed_tools: ["workspace_read_text"], allowed_skills: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [], autonomy_mode: "assisted", max_tool_rounds: 2, max_runtime_seconds: 60, reviewer_node_id: null, metadata: {} },
      { node_id: "end", name: "End", kind: "end", objective: "Close the fixture workflow.", agent_selector: null, depends_on: ["worker"], join_policy: "all", join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null, loop: null, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, allowed_tools: [], allowed_skills: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [], autonomy_mode: "assisted", max_tool_rounds: null, max_runtime_seconds: 60, reviewer_node_id: null, metadata: {} },
    ], edges: [], state_schema: {}, initial_state: {}, policy: { max_parallel_nodes: 1, default_timeout_seconds: 60, budget_policy: {}, approval_policy: {} }, metadata: {}, created_at: new Date().toISOString(),
  };
  return confirmFixtureDag(sessionId, dagDefinition, objective);
}

async function confirmFixtureDag(sessionId: string, dagDefinition: Record<string, unknown>, objective: string) {
  const proposalResponse = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source_kind: "manual", dag_definition: dagDefinition, inputs: { goal: objective } }) });
  if (!proposalResponse.ok) throw new Error(`Could not create fixture DagProposal: ${await proposalResponse.text()}`);
  const proposal = (await proposalResponse.json()).proposal;
  const confirmResponse = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals/${encodeURIComponent(proposal.proposal_id)}/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmed_by: "studio-browser-real-fixture", start: false }) });
  if (!confirmResponse.ok) throw new Error(`Could not confirm fixture DagProposal: ${await confirmResponse.text()}`);
  return (await confirmResponse.json()).agent_dag;
}

async function seedFailed(sessionId: string) {
  const dag = await createConfirmedFixtureDag(sessionId, "Retry browser journey", "Run a recoverable worker task.");
  // Keep failing through any provider-client retries. The browser enables the
  // recovery response only after this real execution has reached terminal failure.
  providerMode = "fail"; await app.locals.runAgentDag(workspaceId, dag.dag_id);
  return { dag_id: dag.dag_id };
}

async function seedCancellable(sessionId: string) {
  const dag = await createConfirmedFixtureDag(sessionId, "Cancellation browser journey", "Keep a worker queued for UI cancellation.");
  return { dag_id: dag.dag_id };
}

const app = createApp();
app.post("/__e2e/seed-partial", async (_req, res, next) => {
  try {
  providerMode = "success";
  const { session_id: sessionId } = createSession({ title: "Partial delivery browser journey", provider_connection_id: connection.connection_id, model: "fixture-model" });
  const root = path.join(dataDir, sessionId, "workspace");
  fs.mkdirSync(root, { recursive: true });
  registerWorkspaceBinding({ workspaceId, sessionId, rootPath: root,
    desktopInstanceId: "studio-browser", capabilityId: "studio-browser", access: "snapshot-read", scope: "session" });
  const objective = "Read available inventory files.";
  createSessionMessage({ session_id: sessionId, role: "user", kind: "text", content: { text: objective } });
  const { dag_id: dagId } = await confirmFixtureDag(sessionId, {
    schema_version: 1, title: "Browser partial delivery", objective,
    nodes: [{ node_id: "inventory", name: "Read missing inventory", kind: "agent_task", objective,
      agent_selector: { agent_id: "studio-browser-worker", agent_version: 1, role: "worker" }, allowed_tools: ["workspace_read_text"] }],
    edges: [], state_schema: {}, initial_state: {}, policy: {}, metadata: {},
  }, objective);
  const dag = getAgentDag(workspaceId, dagId)!;
  const node = dag.nodes[0]!;
  const task = getAgentTask(workspaceId, node.task_id)!;
  node.metadata.optional_workspace_inputs = ["inventory.csv"];
  node.status = task.status = "running";
  saveAgentTask(task);
  dag.status = "running";
  saveAgentDag(dag);
  const run = createAgentRun({ workspaceId, kind: "workflow_node", bindingSnapshot: task.binding_snapshot, workflowRunId: dag.dag_id, nodeRunId: node.node_id, attempt: 1 });
  run.status = "completed";
  saveAgentRun(run);
  const result = saveAgentResult({ task_id: task.task_id, agent_run_id: run.agent_run_id, producer_node_id: node.node_id,
    status: "partial", summary: "Inventory file is missing", output: {}, artifact_refs: [], evidence_refs: [],
    verification: { status: "verified", reviewer_agent_run_id: null, evidence: {
      partial_acceptance: { reason: "approved_optional_workspace_inputs", missing_workspace_inputs: [{ path: "inventory.csv" }] },
    } }, error_code: null, state_revision: 1 });
  node.metadata.completed_result_id = result.result_id;
  node.status = task.status = "completed";
  saveAgentTask(task);
  dag.status = "completed";
  saveAgentDag(dag);
  const session = getSession(sessionId)!;
  session.status = "running";
  saveSession(session);
  session.status = "completed";
  Object.assign(session.metadata, { latest_agent_dag_id: dag.dag_id, latest_agent_dag_status: "completed",
    agent_dag_delivery: { dag_id: dag.dag_id, status: "partial", partial_accepted: true, state_revision: dag.state_revision } });
  saveSession(session);
  res.status(201).json({ session_id: session.session_id, dag_id: dag.dag_id });
  } catch (error) { next(error); }
});
app.post("/__e2e/supply-partial/:sessionId", (req, res) => {
  const session = getSession(req.params.sessionId);
  if (!session || session.title !== "Partial delivery browser journey") return res.sendStatus(404);
  fs.writeFileSync(path.join(dataDir, session.session_id, "workspace", "inventory.csv"), "sku,quantity\nA,12\n");
  return res.json({ ok: true });
});
app.post("/__e2e/seed-history", async (req, res) => {
  try {
    const dag = await createConfirmedFixtureDag(requireSessionId(req), "Historical browser workflow", "Produce an isolated completed workflow for history inspection.");
    providerMode = "success";
    await app.locals.runAgentDag(workspaceId, dag.dag_id);
    res.status(201).json({ dag_id: dag.dag_id });
  } catch (error) { res.status(400).json({ message: String(error) }); }
});
app.post("/__e2e/seed-business-loop", async (req, res) => {
  try {
    const sessionId = requireSessionId(req);
    const node = (nodeId: string, dependsOn: string[] = [], kind = "agent_task") => ({
      node_id: nodeId, name: nodeId, kind, objective: `BUSINESS_LOOP_${nodeId.toUpperCase()}: complete this assigned work.`,
      agent_selector: ["agent_task", "review_loop"].includes(kind) ? { agent_id: "studio-browser-worker", role: "worker" } : null,
      depends_on: dependsOn, allowed_tools: [], output_contract: {}, state_output: [],
    });
    const review = { ...node("review", ["frontend", "backend"], "review_loop"),
      loop: { mode: "review_loop", until: { path: "review.approved", operator: "truthy" }, max_iterations: 1,
        max_tokens: 100000, max_cost_usd: 10, max_runtime_seconds: 3600, max_tool_rounds: 100, concurrency: 1,
        no_progress_limit: 3, repeated_tool_call_limit: 3, side_effect_policy: "require_idempotency", on_limit: "human_gate" },
      output_contract: { type: "object", properties: { approved: { type: "boolean" }, revision_node_ids: { type: "array", items: { type: "string" } }, findings: { type: "array", items: { type: "string" } } }, required: ["approved", "revision_node_ids", "findings"] },
      state_output: [{ source_path: "typed_output.approved", target_path: "review.approved", reducer: "replace" }],
      rework: { when: { path: "output.approved", operator: "equals", value: false }, allowed_target_node_ids: ["frontend", "backend"],
        target_node_ids_path: "revision_node_ids", return_to_node_id: "review", max_rounds: 8 } };
    const human = { ...node("human", ["review"], "human_gate"),
      human_gate: { gate_type: "approval", prompt: "Accept this development revision? Reject with feedback to return to Review.", input_schema: {}, auto_resume: true, editable_paths: [] },
      state_output: [{ source_path: "decision", target_path: "human.decision", reducer: "replace" }],
      rework: { when: { path: "output.decision", operator: "equals", value: "rejected" }, allowed_target_node_ids: [], target_node_ids_path: null, return_to_node_id: "review", max_rounds: 8 } };
    const definition = { schema_version: 1, title: "Business revision browser journey", objective: "Exercise targeted review revision and repeated human rejection without rerunning unrelated work.",
      nodes: [node("ux"), node("architecture"), node("frontend", ["ux"]), node("backend", ["architecture"]), review, human,
        { ...node("testing", ["human"], "end"), condition: { path: "human.decision", operator: "equals", value: "approved" } }],
      edges: [], state_schema: {}, initial_state: { review: { approved: false }, human: { decision: "unsubmitted" } },
      policy: { max_concurrency: 2, max_total_agent_runs: 30, max_total_tool_rounds: 100 }, metadata: {}, created_at: new Date().toISOString() };
    const response = await fetch(`http://127.0.0.1:${port}/api/sessions/${sessionId}/dag-proposals`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ source_kind: "manual", dag_definition: definition, inputs: {} }) });
    if (!response.ok) throw new Error(await response.text());
    const { proposal } = await response.json();
    const confirmed = await fetch(`http://127.0.0.1:${port}/api/sessions/${sessionId}/dag-proposals/${proposal.proposal_id}/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmed_by: "isolated-e2e-fixture", start: false }) });
    if (!confirmed.ok) throw new Error(await confirmed.text());
    const { agent_dag: dag } = await confirmed.json();
    void app.locals.runAgentDag(workspaceId, dag.dag_id).catch((error: unknown) => {
      console.error("Business journey execution failed:", error);
    });
    res.status(201).json({ dag_id: dag.dag_id, proposal_id: proposal.proposal_id });
  } catch (error) { res.status(400).json({ message: String(error) }); }
});
app.get("/__e2e/business-loop/:dagId", (req, res) => {
  const dag = getAgentDag(workspaceId, req.params.dagId);
  res.json({ dag, gates: dag ? listAgentDagGates(workspaceId, dag.dag_id) : [],
    runs: listAgentRuns(workspaceId).filter((run) => run.workflow_run_id === req.params.dagId),
    results: dag?.nodes.flatMap((node) => listAgentResults(node.task_id)) || [],
    events: listAgentDagEvents({ workspaceId, dagId: req.params.dagId }) });
});
app.get("/__e2e/identity", (_req, res) => res.json({ pid: process.pid, data_dir: dataDir, fixture: "studio-browser-real" }));
app.post("/__e2e/seed-gate", async (req, res) => { try { res.status(201).json(await seedGate(requireSessionId(req))); } catch (error) { res.status(400).json({ message: String(error) }); } });
app.post("/__e2e/seed-phone-approval", async (_req, res, next) => {
  try {
    const session = createSession({ title: "Phone approval journey", provider_connection_id: connection.connection_id, model: "fixture-model" });
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Review the simulated release after I approve." } });
    providerMode = "success";
    const gate = await seedGate(session.session_id);
    res.status(201).json({ ...gate, session_id: session.session_id });
  } catch (error) { next(error); }
});
app.post("/__e2e/seed-failed", async (req, res) => { try { res.status(201).json(await seedFailed(requireSessionId(req))); } catch (error) { res.status(400).json({ message: String(error) }); } });
app.post("/__e2e/seed-cancellable", async (req, res) => { try { res.status(201).json(await seedCancellable(requireSessionId(req))); } catch (error) { res.status(400).json({ message: String(error) }); } });
app.post("/__e2e/allow-recovery", (_req, res) => { providerMode = "success"; res.json({ ok: true }); });
app.post("/__e2e/slow-followup", (_req, res) => { providerMode = "followup"; res.json({ ok: true }); });
app.get("/__e2e/followup/:sessionId", (req, res) => {
  const session = getSession(req.params.sessionId);
  res.json({ session, checkpoint: getLatestTaskCheckpoint(req.params.sessionId, workspaceId),
    messages: listSessionMessages(req.params.sessionId), dags: listAgentDags(workspaceId, req.params.sessionId) });
});
app.get("/__e2e/state/:dagId", (req, res) => { const dag = getAgentDag(workspaceId, req.params.dagId); res.json({ dag, gates: dag ? listAgentDagGates(workspaceId, dag.dag_id) : [] }); });
const providerCalls: Array<{ at: string; stream: boolean; model: string; mode: string; completed?: boolean; aborted?: boolean }> = [];
app.get("/__e2e/provider-calls", (_req, res) => res.json({ items: providerCalls }));

const server = http.createServer(app);
const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity, turnHandler: app.locals.streamConversationTurn });
hub.attach(server);
const provider = http.createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
  let raw = ""; req.on("data", (chunk) => { raw += String(chunk); }); req.on("end", async () => {
    const body = raw ? JSON.parse(raw) : {};
    const call = { at: new Date().toISOString(), stream: body.stream === true, model: String(body.model || ""), mode: providerMode, completed: false, aborted: false };
    providerCalls.push(call);
    if (providerMode === "fail" && raw.includes("Complete a recoverable browser task.")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Deterministic worker failure until UI retry." } }));
      return;
    }
    if (providerMode === "followup" && body.stream === true) {
      const text = "Air molecules scatter blue sunlight more strongly than red sunlight. ".repeat(12) + "FOLLOWUP_FINAL_DELIVERY";
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      let offset = 0;
      const timer = setInterval(() => {
        if (offset < text.length) {
          const content = text.slice(offset, offset + 24);
          offset += content.length;
          res.write(`data: ${JSON.stringify({ model: "fixture-model", choices: [{ delta: { content }, finish_reason: null }] })}\n\n`);
        } else {
          clearInterval(timer);
          call.completed = true;
          res.end(`data: ${JSON.stringify({ model: "fixture-model", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 64, completion_tokens: 128 } })}\n\ndata: [DONE]\n\n`);
        }
      }, 200);
      res.once("close", () => { clearInterval(timer); call.aborted = !call.completed; });
      return;
    }
    if (raw.includes("collaborating with a human about a workflow review")) {
      const dag = listAgentDags(workspaceId).find(item => item.title === "Business revision browser journey");
      const backend = dag?.nodes.find(node => node.definition_node_id === "backend");
      if (!backend) { res.writeHead(500).end("Missing business revision fixture"); return; }
      const recorded = body.messages.at(-1)?.role === "tool";
      const content = recorded ? "Revise backend validation and preserve the other completed work." : null;
      const toolCalls = recorded ? [] : [{ index: 0, id: `revision-${providerCalls.length}`, type: "function", function: {
        name: "human_review_decide", arguments: JSON.stringify({ decision: "revise", target_node_ids: [backend.node_id],
          feedback: "Apply the requested backend correction.", summary: "Revise backend only." }),
      } }];
      const message = { role: "assistant", content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
      const payload = { model: "fixture-model", choices: [{ message, delta: message, finish_reason: toolCalls.length ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } };
      if (body.stream === true) { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`); }
      else { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); }
      return;
    }
    const businessNode = [...(body.messages || [])].reverse().map((message: { content: unknown }) =>
      (typeof message.content === "string" ? message.content : JSON.stringify(message.content)).match(/BUSINESS_LOOP_(UX|ARCHITECTURE|FRONTEND|BACKEND|REVIEW):/)?.[1]).find(Boolean);
    const reviewRound = businessNode === "REVIEW" ? listAgentRuns(workspaceId).filter((run) => run.metadata.node_name === "review").length : 0;
    const revisionTarget = reviewRound === 1 ? "frontend" : null;
    Object.assign(call, { business_node: businessNode || null, review_round: reviewRound });
    if (businessNode === "REVIEW" && reviewRound >= 3 && businessDelayMs) await new Promise(resolve => setTimeout(resolve, businessDelayMs));
    const content = businessNode ? businessNode === "REVIEW"
      ? JSON.stringify({ approved: !revisionTarget, revision_node_ids: revisionTarget ? [revisionTarget] : [], findings: revisionTarget ? [`Revise ${revisionTarget} using the human feedback and current evidence.`] : [] })
      : `${businessNode} work completed with persisted results.`
      : /reviewer|review/i.test(raw)
      ? JSON.stringify({ verdict: "accepted", summary: "Deterministic Reviewer accepted the completed evidence.", criteria: [], issues: [], required_revisions: [] })
      : "Deterministic fixture task completed.";
    const payload = { model: call.model, choices: [{ message: { role: "assistant", content }, delta: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } };
    if (body.stream === true) { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`); }
    else { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); }
  });
});
provider.listen(providerPort, "127.0.0.1");
server.listen(port, "127.0.0.1", () => console.log(JSON.stringify({ status: "ready", port, provider_port: providerPort, data_dir: dataDir })));
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { hub.close(); server.close(() => provider.close(() => process.exit(0))); });
