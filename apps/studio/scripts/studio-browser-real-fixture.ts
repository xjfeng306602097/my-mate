import http from "node:http";
import path from "node:path";

type FixtureRequest = { body?: Record<string, unknown>; params: Record<string, string> };

const port = Number(process.env.MY_MATE_STUDIO_BROWSER_E2E_FIXTURE_PORT || 4630);
const providerPort = Number(process.env.MY_MATE_STUDIO_BROWSER_E2E_PROVIDER_PORT || 4631);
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
const { upsertProviderConnection, recordProviderConnectionVerification } = await import("../../../services/control-plane/src/provider-connection-store.js");
const { getAgentDag, saveAgentDag, createAgentDag, addAgentDagTask, listAgentDagGates } = await import("../../../services/control-plane/src/agent-orchestration-store.js");
const { upsertAgentDefinition, createAgentBindingSnapshot } = await import("../../../services/control-plane/src/agent-runtime-store.js");

overrideDataDir(dataDir);
setJsonStorageBackend(createJsonStorageBackend("file-json"), "legacy_file_json");
const workspaceId = "default";

const connection = upsertProviderConnection({
  connection_id: "studio-browser-provider", name: "Studio browser deterministic provider", agent_runtime: "codex", provider: "fixture", protocol: "openai-compatible",
  base_url: `http://127.0.0.1:${providerPort}/v1`, models: ["fixture-model"], default_model: "fixture-model", api_key: "fixture-key", credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: { e2e: true },
});
recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "deterministic local E2E fixture", duration_ms: 1, model: "fixture-model" });
for (const [agentId, role] of [["default-agent", "orchestrator"], ["studio-browser-main", "orchestrator"], ["studio-browser-worker", "worker"], ["studio-browser-reviewer", "reviewer"]] as const) {
  upsertAgentDefinition({ agentId, name: agentId, createdBy: "studio-browser-real-fixture", version: { role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture-model", allow_runtime_override: false }, capability_policy: { capability_tags: role === "reviewer" ? ["review"] : [], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] }, tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 2 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
}
const main = createAgentBindingSnapshot({ agentId: "studio-browser-main" });
const reviewer = createAgentBindingSnapshot({ agentId: "studio-browser-reviewer" });

function requireSessionId(req: FixtureRequest): string {
  const value = String(req.body?.session_id || "").trim();
  if (!value) throw new Error("session_id is required");
  return value;
}

async function seedGate(sessionId: string) {
  const dag = createAgentDag({ workspaceId, sessionId, idempotencyKey: `studio-browser-gate:${sessionId}`, title: "Human Gate browser journey", objective: "A real stored DAG that holds its Reviewer until the user approves.", orchestratorBinding: main, policy: { max_concurrency: 1, max_total_agent_runs: 8 }, createdBy: "studio-browser-real-fixture" });
  const gateTask = addAgentDagTask({ dag, name: "Human Gate", objective: "Wait for browser approval.", binding: main, kind: "human_gate", humanGate: { gate_type: "approval", prompt: "Approve this mission before the Reviewer can start.", input_schema: {}, auto_resume: true }, idempotencyKey: `gate-human:${sessionId}` });
  addAgentDagTask({ dag, name: "Reviewer", objective: "Must remain queued until Human Gate approval.", binding: reviewer, role: "reviewer", kind: "reviewer", dependsOn: [gateTask.node.node_id], idempotencyKey: `gate-reviewer:${sessionId}` });
  dag.status = "ready"; saveAgentDag(dag);
  await app.locals.runAgentDag(workspaceId, dag.dag_id);
  const gate = listAgentDagGates(workspaceId, dag.dag_id).find((item) => item.status === "pending");
  if (!gate) throw new Error("AgentDagRunner did not create the Human Gate.");
  return { dag_id: dag.dag_id, gate_id: gate.gate_id };
}

let providerMode: "success" | "fail" = "success";
async function createConfirmedFixtureDag(sessionId: string, title: string, objective: string) {
  const dagDefinition = {
    schema_version: 1, definition_id: `fixture-${title}-${sessionId}`, revision: 1, source: { kind: "manual" }, title, objective,
    nodes: [
      { node_id: "worker", name: "Recoverable worker", kind: "agent_task", objective: "Complete a recoverable browser task.", agent_selector: { agent_id: "studio-browser-worker", agent_version: 1, role: "worker", capability_tags: [] }, depends_on: [], join_policy: "all", join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null, loop: null, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, allowed_tools: ["workspace_read_text"], allowed_skills: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [], autonomy_mode: "assisted", max_tool_rounds: 2, max_runtime_seconds: 60, reviewer_node_id: null, metadata: {} },
      { node_id: "end", name: "End", kind: "end", objective: "Close the fixture workflow.", agent_selector: null, depends_on: ["worker"], join_policy: "all", join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null, loop: null, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, allowed_tools: [], allowed_skills: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [], autonomy_mode: "assisted", max_tool_rounds: null, max_runtime_seconds: 60, reviewer_node_id: null, metadata: {} },
    ], edges: [], state_schema: {}, initial_state: {}, policy: { max_parallel_nodes: 1, default_timeout_seconds: 60, budget_policy: {}, approval_policy: {} }, metadata: {}, created_at: new Date().toISOString(),
  };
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
app.get("/__e2e/identity", (_req, res) => res.json({ pid: process.pid, data_dir: dataDir, fixture: "studio-browser-real" }));
app.post("/__e2e/seed-gate", async (req, res) => { try { res.status(201).json(await seedGate(requireSessionId(req))); } catch (error) { res.status(400).json({ message: String(error) }); } });
app.post("/__e2e/seed-failed", async (req, res) => { try { res.status(201).json(await seedFailed(requireSessionId(req))); } catch (error) { res.status(400).json({ message: String(error) }); } });
app.post("/__e2e/seed-cancellable", async (req, res) => { try { res.status(201).json(await seedCancellable(requireSessionId(req))); } catch (error) { res.status(400).json({ message: String(error) }); } });
app.post("/__e2e/allow-recovery", (_req, res) => { providerMode = "success"; res.json({ ok: true }); });
app.get("/__e2e/state/:dagId", (req, res) => { const dag = getAgentDag(workspaceId, req.params.dagId); res.json({ dag, gates: dag ? listAgentDagGates(workspaceId, dag.dag_id) : [] }); });
const providerCalls: Array<{ at: string; stream: boolean }> = [];
app.get("/__e2e/provider-calls", (_req, res) => res.json({ items: providerCalls }));

const server = http.createServer(app);
const provider = http.createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
  let raw = ""; req.on("data", (chunk) => { raw += String(chunk); }); req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {}; providerCalls.push({ at: new Date().toISOString(), stream: body.stream === true });
    const content = providerMode === "fail"
      ? JSON.stringify({ status: "failed", summary: "Deterministic worker failure until UI retry." })
      : /reviewer|review/i.test(raw)
      ? JSON.stringify({ verdict: "accepted", summary: "Deterministic Reviewer accepted the completed evidence.", criteria: [], issues: [], required_revisions: [] })
      : "Deterministic fixture task completed.";
    const payload = { model: "fixture-model", choices: [{ message: { role: "assistant", content }, delta: { content }, finish_reason: "stop" }] };
    if (body.stream === true) { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`); }
    else { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); }
  });
});
provider.listen(providerPort, "127.0.0.1");
server.listen(port, "127.0.0.1", () => console.log(JSON.stringify({ status: "ready", port, provider_port: providerPort, data_dir: dataDir })));
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close(() => provider.close(() => process.exit(0))));
