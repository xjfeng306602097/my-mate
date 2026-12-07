import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readAgentDependencyResultPage } from "../src/agent-dependency-result-reader.js";
import { dependencyResultFieldDigest } from "../src/dependency-result-content.js";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { createApp, type ConversationStreamTurnInput, type ConversationStreamTurnResult } from "../src/app.js";
import { getAgentDag, getAgentTask, listAgentDagGates, listAgentResults, resolveAgentDagGate, saveAgentDag, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, evaluateAgentVersionReadiness, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { streamProviderConversationReply } from "../src/conversation-provider.js";
import { DESKTOP_CLAUDE_CONNECTION_ID, DESKTOP_CODEX_CONNECTION_ID } from "../src/desktop-codex-conversation.js";
import { evaluateExplicitDagIntentConformance, compileDagProposalToAgentDag } from "../src/orchestration-protocol.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { resolveAgentRoute, searchProviderModels } from "../src/provider-model-resolution.js";
import { resolveTrustedRequestContext, runWithRequestContext } from "../src/request-security.js";
import { RuntimeWorkerConversationTurnDispatcher } from "../src/runtime-worker-conversation-turn.js";
import type { RuntimeWorkerJob, WorkerEvent, WorkerEvidence } from "../src/runtime-protocol.js";
import { listWorkerEvidence, saveWorkerEvidence } from "../src/runtime/worker-evidence-store.js";
import type { WorkerRuntimeDispatcher } from "../src/worker-runtime-dispatcher.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import type { AgentVersionRecord, DagDefinition, DagDefinitionNode, DagProposalRecord } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

const node = (nodeId: string, agentId: string, role: "worker" | "reviewer", dependsOn: string[] = [], reviewerNodeId: string | null = null): DagDefinitionNode => ({
  node_id: nodeId,
  name: nodeId,
  kind: role === "reviewer" ? "reviewer" : "agent_task",
  objective: `Complete ${nodeId}.`,
  agent_selector: { agent_id: agentId, agent_version: null, role, capability_tags: [] },
  depends_on: dependsOn,
  join_policy: "all",
  join_quorum: null,
  condition: null,
  state_input: {},
  state_output: [],
  human_gate: null,
  loop: null,
  retry_policy: { max_attempts: 1, backoff_seconds: 0 },
  allowed_tools: [],
  allowed_skills: [],
  input_contract: {},
  output_contract: {},
  autonomy_mode: "assisted",
  max_tool_rounds: null,
  max_runtime_seconds: null,
  reviewer_node_id: reviewerNodeId,
  metadata: {},
});

const mixedResult = "The verified synthetic result is 42.";
const mixedDocker = process.env.MY_MATE_TEST_WORKFLOW_DEEPSEEK_DOCKER === "1";

function registerDeepSeekWorker(modelPolicy: AgentVersionRecord["model_policy"], timeoutSeconds = 30) {
  upsertAgentDefinition({ agentId: "coverage-deepseek", name: "DeepSeek Harness worker", createdBy: "test", version: {
    role: "worker", model_policy: { ...modelPolicy, routing_mode: "pinned" },
    runtime_policy: { runtime: "native", executor: "deepseek-harness", sandbox: "docker", timeout_seconds: timeoutSeconds },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 0 },
    skill_policy: { dynamic_activation: false, locked_skills: [], denied_skills: [] },
    workspace_policy: { read: false, write: false, allowed_project_ids: [] },
  } });
}

async function runMixedDockerJob(job: RuntimeWorkerJob): Promise<{
  events: WorkerEvent[];
  evidence: WorkerEvidence[];
  calls: number;
  capabilities: { controls: string[]; native_human_gate: boolean; tool_budget_admission: string };
}> {
  const path = fileURLToPath(new URL("../../runtime-worker/test/fixtures/deepseek-mixed-dag.mjs", import.meta.url));
  const wslDistro = process.env.MY_MATE_TEST_WORKFLOW_DOCKER_WSL_DISTRO;
  const wsl = ["-d", wslDistro || "", "-u", "root", "--"];
  const fixture = wslDistro
    ? execFileSync("wsl.exe", [...wsl, "wslpath", "-u", path.replaceAll("\\", "/")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    : path;
  const child = spawn(wslDistro ? "wsl.exe" : "docker", [...(wslDistro ? [...wsl, "docker"] : []), "run", "--rm", "--pull", "never", "-i", "--network", "none",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,mode=1777", "--tmpfs", "/workspace:rw,noexec,nosuid,nodev,uid=1000,gid=1000",
    "--mount", `type=bind,source=${fixture},target=/mixed-dag-fixture.mjs,readonly`,
    "-e", "GLM_API_KEY=mixed-dag-fixture-key", job.provision.image!, "node", "/mixed-dag-fixture.mjs"], {
    windowsHide: true, signal: AbortSignal.timeout(135_000),
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  child.stdin.on("error", () => undefined);
  child.stdin.end(JSON.stringify(job));
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error(`Docker Worker exited ${code}: ${stderr.replaceAll("\0", "")}`)));
  });
  return JSON.parse(stdout);
}

function mixedWorkerDispatcher(jobs: RuntimeWorkerJob[], useDocker = false) {
  return new RuntimeWorkerConversationTurnDispatcher({
    async dispatchJob(job: RuntimeWorkerJob) {
      jobs.push(job);
      assert.equal(job.harness.agent_runtime, "deepseek-harness");
      assert.equal(job.harness.provider_connection?.agent_runtime, "glm");
      assert.equal(job.harness.provider_connection?.credential_env, "GLM_API_KEY");
      assert.equal(job.provision.target_kind, "docker-worker");
      assert.equal(job.provision.image, process.env.MY_MATE_DEEPSEEK_WORKER_IMAGE || "my-mate-runtime-worker:deepseek-harness");
      assert.deepEqual(job.harness.allowed_tools, []);
      assert.equal(job.tool_bridge, undefined);
      if (useDocker) {
        const result = await runMixedDockerJob(job);
        assert.equal(result.calls, 1, JSON.stringify(result.events));
        assert.deepEqual(result.capabilities, { controls: ["cancel"], native_human_gate: false, tool_budget_admission: "pre_tool" });
        assert.equal(result.events.at(-1)?.kind, "worker.completed", JSON.stringify(result.events));
        result.evidence.forEach(saveWorkerEvidence);
        const saved = listWorkerEvidence(job.run_id, job.node_run_id);
        for (const kind of ["model_text", "usage"]) {
          assert.ok(saved.some(item => item.kind === kind && item.source?.synthetic === false), JSON.stringify(saved));
        }
        return { status: "accepted", worker_events: result.events };
      }
      const base = { worker_id: "fixture-worker", job_id: job.job_id, run_id: job.run_id,
        node_run_id: job.node_run_id, created_at: new Date().toISOString() };
      const event = (sequence: number) => ({ ...base, sequence, event_id: `${job.job_id}:event-${sequence}`, idempotency_key: `${job.job_id}:fixture-${sequence}` });
      const worker_events: WorkerEvent[] = [
        { ...event(1), kind: "worker.handoff", handoff: {
          type: "node_handoff", run_id: job.run_id, node_run_id: job.node_run_id, node_id: job.node_id,
          port: "output", summary: mixedResult, content: { summary: mixedResult }, created_at: base.created_at,
        } },
        { ...event(2), kind: "worker.completed", report: {
          run_id: job.run_id, node_run_id: job.node_run_id, status: "completed",
          progress: { percent: 100, message: mixedResult }, artifacts: [], error: null,
          raw_ref: { job_id: job.job_id, worker_id: base.worker_id, dispatch_id: job.job_id },
          human_gate: null, created_at: base.created_at,
        } },
      ];
      return { status: "accepted", worker_events };
    },
    addWorkerEvidenceListener: () => () => {},
    addWorkerEventListener: () => () => {},
    cancelJob: () => false,
  } as unknown as WorkerRuntimeDispatcher);
}

function proposal(sessionId: string): DagProposalRecord {
  const timestamp = new Date().toISOString();
  const definition: DagDefinition = {
    schema_version: 1,
    definition_id: "review-coverage-definition",
    revision: 1,
    source: { kind: "manual", template_id: null, message_id: null },
    title: "Reviewer coverage",
    objective: "Review the independent worker results and their synthesis.",
    nodes: [
      node("worker-a", "coverage-worker", "worker", [], "reviewer"),
      node("worker-b", "coverage-worker", "worker", [], "reviewer"),
      node("synthesis", "coverage-worker", "worker", ["worker-a", "worker-b"]),
      node("reviewer", "coverage-reviewer", "reviewer", ["synthesis"]),
    ],
    edges: [],
    state_schema: {},
    initial_state: {},
    policy: { max_concurrency: 2, max_delegation_depth: 2 },
    metadata: {},
    created_at: timestamp,
  };
  return {
    protocol_version: 1,
    proposal_id: "review-coverage-proposal",
    mission_id: "review-coverage-mission",
    session_id: sessionId,
    orchestrator_agent_id: "coverage-main",
    source_message_id: null,
    source_revision: null,
    source_option: null,
    status: "confirmed",
    title: definition.title,
    summary: definition.objective,
    mission_spec_contract: null,
    planner_context: { provider_id: null, model: null, orchestrator_agent_id: "coverage-main", system_prompt_summary: null, fallback_used: false, fallback_reason: null },
    dag_draft: {},
    route_compare: null,
    assignments: [],
    orchestration_decision: null,
    dag_definition: definition,
    compiled_agent_dag_id: null,
    compiled_at: null,
    warnings: [],
    checklist: [],
    metadata: {},
    created_at: timestamp,
    updated_at: timestamp,
    confirmed_at: timestamp,
    confirmed_by: "test",
    rejected_at: null,
    rejected_by: null,
    superseded_at: null,
    superseded_by_proposal_id: null,
    supersedes_proposal_id: null,
  };
}

test("mixed DAG sends the DeepSeek Harness worker to Docker and pinned reviews to Desktop after approval", {
  skip: process.platform !== "win32", timeout: 210_000,
}, async (t) => {
  resetTestRoot();
  const auth = resolveTrustedRequestContext({ header: () => undefined }, { allowDevelopmentIdentity: true });
  assert.ok(auth.ok);
  const liveCodex = process.env.MY_MATE_TEST_WORKFLOW_CODEX_BIN;
  const liveClaude = process.env.MY_MATE_TEST_WORKFLOW_CLAUDE_BIN;
  if (mixedDocker) assert.ok(liveCodex || liveClaude, "Opt in to at least one native Desktop reviewer for the live mixed DAG.");
  const env = {
    NODE_ENV: "test",
    MY_MATE_DESKTOP_RUNTIME: "1",
    MY_MATE_DESKTOP_CODEX_BINARY: liveCodex || process.execPath,
    MY_MATE_DESKTOP_CLAUDE_BINARY: liveClaude || process.execPath,
    MY_MATE_AGENT_DAG_EXECUTION_BOUNDARY: "control-plane-in-process",
    MY_MATE_EXECUTION_PROFILE: "trusted-local",
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const modelPolicy = { routing_mode: "pinned" as const, deployment_id: null, provider_connection_id: DESKTOP_CODEX_CONNECTION_ID, model: "codex-default", allow_runtime_override: false };
  const requirement = { mode: "exact", model: "codex-default" };
  const resolve = () => resolveAgentRoute({ workspaceId: "default", modelPolicy, requirement });
  assert.equal(resolve().status, "blocked");
  assert.equal(runWithRequestContext({ ...auth.context, auth_method: "bearer" }, resolve).status, "blocked");
  await runWithRequestContext(auth.context, async () => {
    const api = upsertProviderConnection({ connection_id: "native-review-api", name: "Fixture API", agent_runtime: "glm",
      provider: "glm", protocol: "openai-compatible", base_url: "http://127.0.0.1:48441/v1",
      models: ["fixture-model"], default_model: "fixture-model", api_key: "mixed-dag-fixture-key", credential_env: "GLM_API_KEY", status: "active" });
    recordProviderConnectionVerification(api.connection_id, { status: "verified", tested_at: new Date().toISOString(),
      detail: "fixture", duration_ms: 1, model: "fixture-model" });
    const apiPolicy = { ...modelPolicy, provider_connection_id: api.connection_id, model: "fixture-model" };
    upsertAgentDefinition({ agentId: "coverage-main", name: "Main", createdBy: "test",
      version: { role: "orchestrator", model_policy: apiPolicy } });
    upsertAgentDefinition({ agentId: "coverage-worker", name: "Fixture worker", createdBy: "test",
      version: { role: "worker", model_policy: apiPolicy } });
    registerDeepSeekWorker(apiPolicy, 150);
    const desktopVersion = {
      role: "reviewer" as const, model_policy: { ...modelPolicy, fallback_models: ["fixture-model"] },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
      skill_policy: { dynamic_activation: false, locked_skills: [], denied_skills: [] },
      workspace_policy: { read: false, write: false, allowed_project_ids: [] },
    };
    const createReviewer = (version: typeof desktopVersion) => upsertAgentDefinition({
      agentId: "coverage-reviewer", name: "Local review", createdBy: "test", version,
    });
    assert.throws(() => createReviewer({ ...desktopVersion, workspace_policy: { ...desktopVersion.workspace_policy, write: true } }),
      { code: "desktop_agent_text_workflow_required" });
    const codex = createReviewer(desktopVersion);
    const claude = upsertAgentDefinition({ agentId: "claude-reviewer", name: "Claude review", createdBy: "test", version: {
      ...desktopVersion, model_policy: { ...modelPolicy, provider_connection_id: DESKTOP_CLAUDE_CONNECTION_ID, model: "claude-default" },
    } });
    assert.equal(evaluateAgentVersionReadiness(codex.version).state, "ready");
    assert.equal(evaluateAgentVersionReadiness(claude.version).state, "ready");
    assert.deepEqual(codex.version.model_policy.fallback_models, []);
    assert.equal(resolve().route?.provider_connection_id, DESKTOP_CODEX_CONNECTION_ID);
    assert.equal(resolveAgentRoute({ workspaceId: "default", modelPolicy, requirement, requiredTools: ["workspace_read_text"] }).status, "blocked");
    assert.equal(searchProviderModels({ workspaceId: "default", query: "codex-default" }).total, 0);

    const main = createAgentBindingSnapshot({ agentId: "coverage-main" });
    const session = createSession({ title: "Local Agent review", provider_connection_id: main.provider_connection_id, model: main.model });
    const reviewProposal = proposal(session.session_id);
    const nodes = reviewProposal.dag_definition!.nodes;
    nodes.find(({ node_id }) => node_id === "worker-a")!.agent_selector!.agent_id = "coverage-deepseek";
    nodes.push(node("claude-review", "claude-reviewer", "reviewer", ["worker-a", "synthesis"]));
    nodes.unshift({
      ...node("approve", "coverage-main", "worker"), kind: "human_gate", agent_selector: null,
      human_gate: { gate_type: "approval", prompt: "Authorize both native reviews?", input_schema: {}, auto_resume: true },
    });
    for (const worker of nodes.filter(({ node_id }) => node_id === "worker-a" || node_id === "worker-b")) worker.depends_on = ["approve"];
    const review = reviewProposal.dag_definition!.nodes.find(({ kind }) => kind === "reviewer")!;
    review.model_requirement = { mode: "exact", model: "codex-default", provider_connection_id: null, required_capabilities: [],
      minimum_context_window: null, minimum_output_tokens: null, fallback: "forbid" };
    const compile = () => compileDagProposalToAgentDag({ workspaceId: "default", proposal: reviewProposal, orchestratorBinding: main, createdBy: "test" });
    review.output_contract = { expected_artifacts: ["review.pdf"] };
    assert.throws(compile, { code: "desktop_agent_text_workflow_required" });
    review.output_contract = {};
    const dag = compile();
    const reviewer = dag.nodes.find(({ kind }) => kind === "reviewer")!;
    const worker = dag.nodes.find(({ definition_node_id }) => definition_node_id === "worker-a")!;
    const secondReviewer = dag.nodes.find(({ definition_node_id }) => definition_node_id === "claude-review")!;
    assert.equal(getAgentTask("default", secondReviewer.task_id)?.binding_snapshot.provider_connection_id, DESKTOP_CLAUDE_CONNECTION_ID);
    const selected = getAgentTask("default", reviewer.task_id)!;
    assert.equal(selected.binding_snapshot.provider_connection_id, DESKTOP_CODEX_CONNECTION_ID);
    assert.deepEqual(selected.permission_ceiling.allowed_tools, []);
    assert.equal(selected.permission_ceiling.workspace_write, false);

    const forged = createSession({ title: "Unbound child", provider_connection_id: DESKTOP_CODEX_CONNECTION_ID, model: "codex-default" });
    forged.metadata = { ...forged.metadata, subagent: true, agent_dag_id: dag.dag_id };
    await assert.rejects(streamProviderConversationReply({ session: forged, messages: [], onDelta: () => undefined }),
      { code: "desktop_codex_text_only" });

    const nativeTurn: ((input: ConversationStreamTurnInput) => Promise<ConversationStreamTurnResult>) | null = liveCodex || liveClaude
      ? createApp({ conversation: { firstResponseTimeoutMs: 60_000 } }).locals.streamConversationTurn
      : null;
    const reviews = new Set<string>();
    const nativeReviews = new Map<string, number>();
    const jobs: RuntimeWorkerJob[] = [];
    const createRunner = () => new AgentDagRunner({ workerTurnDispatcher: mixedWorkerDispatcher(jobs, mixedDocker), turnHandler: async (input) => {
      const child = getSession(input.sessionId)!;
      const taskId = String(child.metadata.agent_task_id);
      assert.notEqual(taskId, worker.task_id, "A DeepSeek Harness node must never run in the Desktop conversation dispatcher.");
      const verifying = taskId === reviewer.task_id || taskId === secondReviewer.task_id;
      let text = "The ordinary fixture contribution is 17.";
      if (verifying) {
        const codexReview = taskId === reviewer.task_id;
        assert.equal(child.metadata.conversation_provider_connection_id, codexReview ? DESKTOP_CODEX_CONNECTION_ID : DESKTOP_CLAUDE_CONNECTION_ID);
        assert.match(input.content || "", /The verified synthetic result is 42\./u);
        const workerResult = listAgentResults(worker.task_id).at(-1);
        assert.ok(workerResult);
        assert.ok(input.content?.includes(workerResult.result_id));
        assert.ok(!reviews.has(taskId));
        reviews.add(taskId);
        const verdict = '{"verdict":"accepted","criteria":[{"name":"result","passed":true,"detail":"The result is 42."}],"issues":[],"required_revisions":[]}';
        if (nativeTurn && (codexReview ? liveCodex : liveClaude)) {
          const result = await nativeTurn({
            ...input, content: `${input.content}\n\nTest criterion: the bound DeepSeek Harness result must say the result is 42. If it does, return this JSON verdict: ${verdict}. Otherwise reject with the actual discrepancy.`,
          });
          assert.equal(result.providerEvidence?.response_source, "provider");
          assert.equal(result.providerEvidence?.provider_connection_id, codexReview ? DESKTOP_CODEX_CONNECTION_ID : DESKTOP_CLAUDE_CONNECTION_ID);
          const tokens = result.providerEvidence?.usage?.output_tokens || 0;
          assert.ok(tokens > 0);
          nativeReviews.set(result.providerEvidence!.provider_connection_id, tokens);
          return result;
        }
        text = verdict;
      }
      return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
    } });
    const runner = createRunner();
    assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
    assert.equal(reviews.size, 0);
    assert.equal(jobs.length, 0);
    const gate = listAgentDagGates("default", dag.dag_id).find(({ status }) => status === "pending");
    assert.ok(gate);
    resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { approved: true }, resolvedBy: "test" });
    const finished = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    const failureDetails = listAgentRuns("default", "failed").filter((run) => run.workflow_run_id === dag.dag_id)
      .map(({ metadata, error_code, error_message }) => ({ node: metadata.node_name, error_code, error_message }));
    assert.equal(finished.status, "completed", JSON.stringify(failureDetails));
    assert.equal(jobs.length, 1);
    assert.equal(reviews.size, 2);
    const completedTaskIds = [worker.task_id, ...reviews];
    const workerAndReviewResults = completedTaskIds.map(taskId => listAgentResults(taskId));
    for (const results of workerAndReviewResults) assert.equal(results.at(-1)?.verification.status, "verified");
    assert.equal((await createRunner().run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
    assert.equal(jobs.length, 1, "A second run of the completed DAG must not reissue the Worker turn.");
    assert.equal(reviews.size, 2, "A second run of the completed DAG must preserve the existing reviews.");
    assert.deepEqual(completedTaskIds.map(taskId => listAgentResults(taskId).map(result => result.result_id)),
      workerAndReviewResults.map(results => results.map(result => result.result_id)));
    if (mixedDocker) {
      assert.equal(nativeReviews.size, Number(Boolean(liveCodex)) + Number(Boolean(liveClaude)));
      t.diagnostic(`One DSH model request on ${jobs[0]!.provision.image}. Native review output tokens ${JSON.stringify(Object.fromEntries(nativeReviews))}. Replay preserved all result IDs.`);
    }
  });
});

test("a DeepSeek Harness node fails closed when the DAG has only an in-process dispatcher", async () => {
  resetTestRoot();
  const api = upsertProviderConnection({ connection_id: "mixed-fail-closed-provider", name: "Fixture API", agent_runtime: "glm",
    provider: "glm", protocol: "openai-compatible", base_url: "https://fixture.invalid",
    models: ["fixture-model"], default_model: "fixture-model", credential_env: "GLM_API_KEY", api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(api.connection_id, { status: "verified", tested_at: new Date().toISOString(),
    detail: "Fixture", duration_ms: 1, model: "fixture-model" });
  const modelPolicy = { routing_mode: "pinned" as const, deployment_id: null, provider_connection_id: api.connection_id,
    model: "fixture-model", allow_runtime_override: false };
  upsertAgentDefinition({ agentId: "coverage-main", name: "Main", createdBy: "test",
    version: { role: "orchestrator", model_policy: modelPolicy } });
  registerDeepSeekWorker(modelPolicy);
  const main = createAgentBindingSnapshot({ agentId: "coverage-main" });
  const session = createSession({ title: "Unavailable Worker", provider_connection_id: api.connection_id, model: "fixture-model" });
  const draft = proposal(session.session_id);
  draft.dag_definition!.nodes = [node("worker", "coverage-deepseek", "worker")];
  const dag = compileDagProposalToAgentDag({ workspaceId: "default", proposal: draft, orchestratorBinding: main, createdBy: "test" });
  let inProcessCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async () => {
    inProcessCalls++;
    throw new Error("An isolated node may never use this dispatcher.");
  } });
  const failed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(failed.status, "failed");
  assert.equal(inProcessCalls, 0);
  const failedNode = getAgentDag("default", dag.dag_id)!.nodes[0]!;
  assert.equal(failedNode.status, "failed");
  assert.equal(failedNode.metadata.error_code, "agent_turn_execution_boundary_required");
  assert.equal(listAgentResults(failedNode.task_id).length, 0);
});

test("compiled reviewer binds assigned mixed-executor Worker results through synthesis", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "coverage-provider", name: "Coverage provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible",
    base_url: "https://provider.example", models: ["coverage-model"], default_model: "coverage-model", api_key: "test-secret",
    credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "coverage-model" });
  for (const [agentId, role] of [["coverage-main", "orchestrator"], ["coverage-worker", "worker"], ["coverage-reviewer", "reviewer"]] as const) {
    upsertAgentDefinition({
      agentId, name: agentId, createdBy: "test",
      version: {
        role,
        model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "coverage-model", allow_runtime_override: false },
        tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
        workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      },
    });
  }
  registerDeepSeekWorker({ deployment_id: null, provider_connection_id: connection.connection_id, model: "coverage-model", allow_runtime_override: false });
  const main = createAgentBindingSnapshot({ agentId: "coverage-main" });
  const session = createSession({ title: "Reviewer coverage", provider_connection_id: main.provider_connection_id, model: main.model });
  const reviewProposal = proposal(session.session_id);
  reviewProposal.dag_definition!.nodes.find(item => item.node_id === "worker-a")!.agent_selector!.agent_id = "coverage-deepseek";
  reviewProposal.dag_definition!.nodes.find(node => node.kind === "reviewer")!.output_contract = {
    type: "object", properties: { verdict: { type: "string", enum: ["approved", "rejected"] } }, required: ["verdict"],
  };
  const dag = compileDagProposalToAgentDag({ workspaceId: "default", proposal: reviewProposal, orchestratorBinding: main, createdBy: "test" });
  const runtime = Object.fromEntries(dag.nodes.map((item) => [item.definition_node_id!, item]));
  const reviewer = runtime.reviewer!;
  const expectedOutput = getAgentTask("default", reviewer.task_id)!.expected_output;
  assert.deepEqual((expectedOutput.properties as Record<string, unknown>).verdict, { type: "string", enum: ["accepted", "rejected"] });
  const reviewedTaskIds = getAgentTask("default", reviewer.task_id)!.context.review_task_ids as string[];
  assert.deepEqual(new Set(reviewedTaskIds), new Set([runtime["worker-a"]!.task_id, runtime["worker-b"]!.task_id, runtime.synthesis!.task_id]));

  let reviewerPrompt = "";
  const jobs: RuntimeWorkerJob[] = [];
  const runner = new AgentDagRunner({ workerTurnDispatcher: mixedWorkerDispatcher(jobs), turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id);
    assert.notEqual(taskId, runtime["worker-a"]!.task_id);
    if (taskId === reviewer.task_id) reviewerPrompt = input.content || "";
    const text = taskId === reviewer.task_id
      ? '{"verdict":"accepted","criteria":[{"name":"coverage","passed":true,"detail":"All bound results were reviewed."}],"issues":[],"required_revisions":[]}'
      : JSON.stringify({ task_id: taskId, complete: true });
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(jobs.length, 1);
  const completed = getAgentDag("default", dag.dag_id)!;
  for (const definitionNodeId of ["worker-a", "worker-b", "synthesis"]) {
    const runtimeNode = completed.nodes.find((item) => item.definition_node_id === definitionNodeId)!;
    assert.equal(listAgentResults(runtimeNode.task_id).at(-1)?.verification.status, "verified");
  }
  assert.deepEqual(
    Object.keys((completed.nodes.find((item) => item.definition_node_id === "reviewer")?.metadata.review_result_bindings || {}) as Record<string, unknown>).sort(),
    [...reviewedTaskIds].sort(),
  );
  const reviewResult = listAgentResults(reviewer.task_id).at(-1)!;
  const child = getSession(String(reviewResult.output.session_id))!;
  for (const taskId of reviewedTaskIds) {
    const upstreamResult = listAgentResults(taskId).at(-1)!;
    const page = readAgentDependencyResultPage({ session: child, resultId: upstreamResult.result_id, field: "summary", digest: dependencyResultFieldDigest(upstreamResult.summary), page: 1 });
    assert.equal(JSON.parse(String(page.content)), upstreamResult.summary, "assigned upstream review targets must be readable through their frozen pins");
  }
  const evidence = JSON.parse(reviewerPrompt.split("Upstream execution evidence (durable Control Plane records, not model claims):\n")[1]!.split("\n\nReview targets retain exact result pins.")[0]!);
  assert.deepEqual(
    new Set(evidence.review_targets.dependencies.map((dependency: { result_binding: { producer_task_id: string } }) => dependency.result_binding.producer_task_id)),
    new Set(reviewedTaskIds),
  );
  const producer = completed.nodes.find(node => node.definition_node_id === "worker-a")!;
  const selected = listAgentResults(producer.task_id).at(-1)!;
  producer.reviewer_node_id = null;
  const reviewerTask = getAgentTask("default", reviewer.task_id)!;
  reviewerTask.context.review_task_ids = reviewedTaskIds.filter(id => id !== producer.task_id);
  saveAgentTask(reviewerTask);
  saveAgentDag(completed);
  assert.throws(() => readAgentDependencyResultPage({ session: child, resultId: selected.result_id, field: "summary",
    digest: dependencyResultFieldDigest(selected.summary), page: 1 }), (error: unknown) => (error as { code: string }).code === "agent_dependency_result_not_authorized",
    "a pin alone cannot authorize an unrelated ancestor result");
});

test("compile rejects reviewer assignments that are missing, non-reviewer, or not downstream", () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "coverage-invalid-provider", name: "Coverage invalid provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible",
    base_url: "https://provider.example", models: ["coverage-model"], default_model: "coverage-model", api_key: "test-secret",
    credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "coverage-model" });
  for (const [agentId, role] of [["coverage-main", "orchestrator"], ["coverage-worker", "worker"], ["coverage-reviewer", "reviewer"]] as const) {
    upsertAgentDefinition({
      agentId, name: agentId, createdBy: "test",
      version: { role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "coverage-model", allow_runtime_override: false }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } },
    });
  }
  const main = createAgentBindingSnapshot({ agentId: "coverage-main" });
  const session = createSession({ title: "Reviewer assignment validation", provider_connection_id: main.provider_connection_id, model: main.model });
  const cases = [
    { reviewerNodeId: "missing", dependencies: ["worker"] },
    { reviewerNodeId: "worker", dependencies: ["worker"] },
    { reviewerNodeId: "reviewer", dependencies: ["other"] },
  ];
  for (const testCase of cases) {
    const draft = proposal(session.session_id);
    draft.dag_definition!.nodes = [
      node("worker", "coverage-worker", "worker", [], testCase.reviewerNodeId),
      node("other", "coverage-worker", "worker"),
      node("reviewer", "coverage-reviewer", "reviewer", testCase.dependencies),
    ];
    assert.throws(
      () => compileDagProposalToAgentDag({ workspaceId: "default", proposal: draft, orchestratorBinding: main, createdBy: "test" }),
      (error: unknown) => (error as { code?: string }).code === "agent_reviewer_assignment_invalid",
    );
  }
});


test("a four-person model-qualified scoring panel cannot collapse into one synthesis", () => {
  resetTestRoot();
  upsertProviderConnection({ connection_id: "panel-models", name: "Panel", provider: "glm", agent_runtime: "glm", protocol: "openai-compatible",
    base_url: "https://fixture.invalid", models: ["deepseek-v4-pro"], api_key: "fixture-secret", credential_env: "GLM_API_KEY", credential_source: "managed", metadata: { model_aliases: { "deepseek-pro": "deepseek-v4-pro" } } });
  const draft = proposal("panel-session");
  const source = { ...node("research", "flash-worker", "worker"), objective: "调研广州餐厅来源。" };
  const panel = Array.from({ length: 4 }, (_, index) => ({ ...node(`judge-${index}`, "pro-worker", "worker", [source.node_id]),
    name: `评分成员 ${index}`, objective: "评审上游餐厅候选，独立评分。", model_requirement: { mode: "exact", model: "deepseek-v4-pro", provider_connection_id: null,
      required_capabilities: [], minimum_context_window: null, minimum_output_tokens: null, fallback: "forbid" } as import("../src/types.js").ModelRequirement }));
  const objective = "开启多个deepseek-flash agent调研四城餐厅，再开启4个deepseek-pro agent评审团，评审top 5。";
  const check = (members: typeof panel) => evaluateExplicitDagIntentConformance({ objective, definition: { ...draft.dag_definition!, nodes: [source, ...members], edges: [] } });
  assert.equal(check(panel.slice(0, 1)).status, "failed");
  assert.match(check(panel.slice(0, 1)).gaps.join(" "), /Expected 4 independent deepseek-pro/);
  assert.equal(check(panel).status, "passed", check(panel).gaps.join(" "));
  const serial = panel.map((member, index) => ({ ...member, depends_on: index ? [panel[index - 1]!.node_id] : [source.node_id] }));
  assert.equal(check(serial).status, "failed");
  const other = { ...node("other-city", "flash-worker", "worker"), objective: "调研深圳餐厅来源。" };
  const incompleteInputs = evaluateExplicitDagIntentConformance({ objective, definition: { ...draft.dag_definition!, nodes: [source, other, ...panel], edges: [] } });
  assert.equal(incompleteInputs.status, "failed");
  assert.match(incompleteInputs.gaps.join(" "), /missing upstream nodes: other-city/);
  assert.equal(check(panel.map(member => ({ ...member, depends_on: [] }))).status, "failed");
});
