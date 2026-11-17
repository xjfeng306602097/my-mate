import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AgentDagRunner, dependencyResultBundle } from "../src/agent-dag-runner.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { partialResultPolicy } from "../src/agent-result-contract.js";
import { getNodeExecutionEvidenceView } from "../src/agent-dag-evidence-view.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, listAgentDagGates, listAgentResults, resolveAgentDagGate, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { createConversationAction } from "../src/conversation-action-store.js";
import { executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import { getDagProposal } from "../src/dag-proposal-store.js";
import { normalizeDagDefinition } from "../src/orchestration-protocol.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "../src/relational/workflow/primary-store.js";
import { applyAgentDagStateEdit, createAgentDagStateEdit, forkAgentDag, getAgentDagStateEdit, rejectAgentDagStateEdit } from "../src/agent-dag-state-edit-store.js";
import type { AgentDagLoopConfig, DagDefinition, DagDefinitionNode } from "../src/types.js";
import { getJson, postJson, resetTestRoot, seedAgentProfile, startTestServer } from "./helpers.js";

function configureLoopAgents() {
  const connection = upsertProviderConnection({
    connection_id: "loop-provider",
    name: "Loop Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["loop-model"],
    default_model: "loop-model",
    api_key: "loop-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "loop-model" });
  seedAgentProfile({ profile_id: "loop-main", name: "Loop Main", provider_connection_id: connection.connection_id, allowed_tools: ["workspace_read_text", "workspace_apply_operations"] });
  upsertAgentDefinition({
    agentId: "loop-main",
    name: "Loop Main",
    createdBy: "test",
    version: {
      role: "orchestrator",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "loop-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text", "workspace_apply_operations", "dag_propose"], denied_tools: [], max_tool_rounds: 32 },
      workspace_policy: { read: true, write: true, allowed_project_ids: [] },
    },
  });
  upsertAgentDefinition({
    agentId: "loop-worker",
    name: "Loop Worker",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "loop-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text", "workspace_apply_operations"], denied_tools: [], max_tool_rounds: 32 },
      workspace_policy: { read: true, write: true, allowed_project_ids: [] },
    },
  });
  return {
    main: createAgentBindingSnapshot({ agentId: "loop-main" }),
    worker: createAgentBindingSnapshot({ agentId: "loop-worker" }),
  };
}

function loopConfig(overrides: Partial<AgentDagLoopConfig> = {}): AgentDagLoopConfig {
  return {
    mode: "repeat_until",
    until: { path: "output.ready", operator: "truthy" },
    max_iterations: 5,
    max_tokens: 1_000_000,
    max_cost_usd: 10,
    max_runtime_seconds: 3_600,
    max_tool_rounds: 100,
    concurrency: 1,
    no_progress_limit: 5,
    repeated_tool_call_limit: 5,
    side_effect_policy: "require_idempotency",
    on_limit: "human_gate",
    ...overrides,
  };
}

function createLoopFixture(overrides: Partial<AgentDagLoopConfig> = {}, authorizeWorkspace = true) {
  resetTestRoot();
  const { main, worker } = configureLoopAgents();
  const session = createSession({ title: "Controlled loop", provider_connection_id: main.provider_connection_id, model: main.model });
  if (authorizeWorkspace) {
    const root = path.join(process.env.MY_MATE_DATA_DIR!, "workspace");
    fs.mkdirSync(root, { recursive: true });
    registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "loop-test",
      capabilityId: "loop-test", rootPath: root, access: "sandbox-write", scope: "session" });
  }
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: `controlled-loop-${Math.random()}`,
    title: "Controlled loop",
    objective: "Iterate until the result is ready.",
    orchestratorBinding: main,
    policy: { max_total_agent_runs: 20, max_total_tool_rounds: 500, max_runtime_seconds: 7_200 },
    createdBy: "test",
  });
  const added = addAgentDagTask({
    dag,
    name: "Refine result",
    objective: "Return JSON with a ready boolean.",
    binding: worker,
    kind: "repeat_until",
    loop: loopConfig(overrides),
    allowedTools: ["workspace_read_text", "workspace_apply_operations"],
    maxToolRounds: 32,
    idempotencyKey: "refine-result",
  });
  return { dag, node: added.node, session, worker };
}

for (const maxTotalTokens of [undefined, 256_000]) {
  test(`DAG only applies an explicit token ceiling (${maxTotalTokens ?? "unspecified"})`, async () => {
    resetTestRoot();
    const { main, worker } = configureLoopAgents();
    const session = createSession({ title: "Explicit token limit", provider_connection_id: main.provider_connection_id, model: main.model });
    const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id,
      idempotencyKey: "explicit-token-limit", title: "Explicit token limit", objective: "Finish useful work",
      orchestratorBinding: main, policy: maxTotalTokens === undefined ? {} : { max_total_tokens: maxTotalTokens }, createdBy: "test" });
    assert.equal(dag.policy.max_total_tokens, maxTotalTokens);
    const first = addAgentDagTask({ dag, name: "Research", objective: "Return a verified conclusion", binding: worker,
      allowedTools: [], maxToolRounds: 4, idempotencyKey: "research" });
    addAgentDagTask({ dag, name: "Continue", objective: "Return a verified conclusion", binding: worker,
      dependsOn: [first.node.node_id], allowedTools: [], maxToolRounds: 4, idempotencyKey: "continue" });
    let calls = 0;
    const handler = resultHandler(['{"ready":true}']);
    const runner = new AgentDagRunner({ turnHandler: async (input) => {
      calls += 1;
      const response = await handler(input);
      return { ...response, providerEvidence: {
        response_source: "provider", provider: "glm", model: "loop-model",
        usage: { input_tokens: calls === 1 ? 300_000 : 100, output_tokens: 20 },
      } as never };
    } });
    const result = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    const persisted = getAgentDag("default", dag.dag_id)!;
    assert.equal(calls, maxTotalTokens === undefined ? 2 : 1,
      JSON.stringify({ policy: persisted.policy, usage: persisted.budget_usage, nodes: persisted.nodes.map((node) => ({ status: node.status, name: node.name })) }));
    assert.equal(result.status, maxTotalTokens === undefined ? "completed" : "waiting_human");
    assert.equal(persisted.budget_usage.tokens, 300_020 + (maxTotalTokens === undefined ? 120 : 0));
    assert.equal(persisted.blocking_reason?.code, maxTotalTokens === undefined ? undefined : "budget_exhausted");
  });
}

test("controlled loop holds requested writes before dispatch when the workspace is unauthorized", async () => {
  const { dag, node } = createLoopFixture({}, false);
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: resultHandler(['{"ready":true}'], () => { calls += 1; }) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.equal(calls, 0);
  assert.equal(listAgentRuns("default").filter((run) => run.node_run_id === node.node_id).length, 0);
  assert.equal(listAgentResults(node.task_id).length, 0);
  const gates = listAgentDagGates("default", dag.dag_id);
  assert.equal(gates.length, 1);
  assert.equal(gates[0]?.category, "workspace_authorization");
  assert.equal(gates[0]?.status, "pending");
  assert.equal(gates[0]?.node_id, node.node_id);
});

for (const status of ["failed", "blocked"] as const) {
  test(`controlled loop preserves a hard ${status} outcome`, async () => {
    const { dag, node } = createLoopFixture({ max_iterations: 1 });
    let calls = 0;
    const runner = new AgentDagRunner({ turnHandler: async (input) => {
      calls += 1;
      throw Object.assign(new Error("An external prerequisite is unavailable."), {
        code: status === "failed" ? "conversation_provider_failed" : "agent_provider_credential_missing",
      });
    } });
    const result = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    const persisted = getAgentDag("default", dag.dag_id)!;
    assert.equal(calls, 1);
    assert.equal(result.status, status === "failed" ? "failed" : "waiting_human");
    assert.equal(persisted.nodes.find((candidate) => candidate.node_id === node.node_id)?.status, status);
    assert.equal(listAgentDagGates("default", dag.dag_id).some((gate) => gate.category === "loop_limit"), false);
    assert.equal(persisted.nodes.find((candidate) => candidate.node_id === node.node_id)?.metadata.loop_decision_result_id, undefined);
  });
}

function resultHandler(outputs: string[], onTurn?: (sessionId: string, call: number) => void) {
  let calls = 0;
  return async (input: Parameters<ConstructorParameters<typeof AgentDagRunner>[0]["turnHandler"]>[0]) => {
    calls += 1;
    onTurn?.(input.sessionId, calls);
    const child = getSession(input.sessionId)!;
    const text = outputs[Math.min(calls - 1, outputs.length - 1)]!;
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }),
      providerEvidence: {
        response_source: "provider" as const,
        provider: "glm",
        model: "loop-model",
        usage: { input_tokens: 100, output_tokens: 20 },
      } as never,
    };
  };
}

test("state revision gives a completed controlled loop a fresh iteration budget and preserves history", async () => {
  const { dag, node } = createLoopFixture({ max_iterations: 3 });
  dag.state = { input: { value: 1 } };
  node.human_gate = { gate_type: "input", prompt: "Revise", input_schema: {}, auto_resume: false, editable_paths: ["input.value"] };
  saveAgentDag(dag);
  const originalRunner = new AgentDagRunner({ turnHandler: resultHandler(['{"ready":false}', '{"ready":false}', '{"ready":true}']) });
  assert.equal((await originalRunner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const originalRuns = listAgentRuns("default").filter(run => run.workflow_run_id === dag.dag_id);
  assert.equal((getAgentDag("default", dag.dag_id)!.nodes[0]!.metadata.controlled_loop as { iteration: number }).iteration, 3);
  const edit = createAgentDagStateEdit({ workspaceId: "default", dagId: dag.dag_id, nodeId: node.node_id,
    changes: { "input.value": 2 }, reason: "Recompute with new input", requestedBy: "user" });
  applyAgentDagStateEdit({ workspaceId: "default", editId: edit.edit_id, appliedBy: "user" });
  assert.equal(getAgentTask("default", node.task_id)!.context.controlled_loop_feedback, null);
  let revisedCalls = 0;
  const revisedRunner = new AgentDagRunner({ turnHandler: resultHandler(['{"ready":false}', '{"ready":true}'], () => { revisedCalls += 1; }) });
  assert.equal((await revisedRunner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(revisedCalls, 2);
  assert.equal((getAgentDag("default", dag.dag_id)!.nodes[0]!.metadata.controlled_loop as { iteration: number }).iteration, 2);
  const allRuns = listAgentRuns("default");
  for (const previous of originalRuns) assert.deepEqual(allRuns.find(run => run.agent_run_id === previous.agent_run_id), previous);
});

test("pending human acceptance outranks the downstream budget without authorizing more model work", async () => {
  const { dag, node, worker } = createLoopFixture();
  node.kind = "agent_task";
  node.loop = null;
  node.metadata.error_code = "old_transport_failure";
  node.metadata.error_message = "An earlier attempt failed";
  const human = addAgentDagTask({ dag, name: "Accept work", objective: "User acceptance", binding: worker,
    kind: "human_gate", dependsOn: [node.node_id], humanGate: { gate_type: "approval", prompt: "Accept this work?", input_schema: {}, auto_resume: true }, idempotencyKey: "accept" });
  addAgentDagTask({ dag, name: "Testing", objective: "Run after acceptance and budget admission", binding: worker,
    dependsOn: [human.node.node_id], idempotencyKey: "testing" });
  dag.policy.max_total_agent_runs = 1;
  saveAgentDag(dag);
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: resultHandler(["Work finished"], () => { calls += 1; }) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const waiting = getAgentDag("default", dag.dag_id)!;
  const gate = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.status === "pending")!;
  assert.ok(gate);
  assert.equal(waiting.blocking_reason?.code, "approval_required");
  assert.equal(waiting.blocking_reason?.message, "Accept this work?");
  assert.ok(waiting.blocking_reason?.details?.budget_limit);
  const finished = waiting.nodes.find((candidate) => candidate.node_id === node.node_id)!;
  assert.equal(finished.metadata.error_code, undefined);
  assert.equal(finished.metadata.error_message, undefined);
  assert.equal(calls, 1);
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, resolvedBy: "fixture-user" });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.equal(getAgentDag("default", dag.dag_id)!.blocking_reason?.code, "budget_exhausted");
  assert.equal(calls, 1);
});

test("controlled loops count actual rounds rather than parallel tool actions", async () => {
  const { dag, node } = createLoopFixture({ max_tool_rounds: 2 });
  saveAgentDag(dag);
  const handler = resultHandler(['{"ready":false}', '{"ready":true}']);
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    for (let index = 0; index < 3; index += 1) {
      createConversationAction({ workspaceId: "default", sessionId: input.sessionId, toolCallId: `parallel-${calls}-${index}`,
        toolName: "workspace_read_text", arguments: { path: `file-${index}.md` }, riskLevel: "T0" });
    }
    return { ...await handler(input), toolRoundsUsed: 1 };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(calls, 2);
  assert.equal((getAgentDag("default", dag.dag_id)!.nodes.find((candidate) => candidate.node_id === node.node_id)!.metadata.controlled_loop as Record<string, unknown>).tool_rounds, 2);
});

test("controlled loop evaluates current state mappings instead of stale review state", async () => {
  const { dag, node } = createLoopFixture({ until: { path: "review.approved", operator: "truthy" } });
  dag.state.review = { approved: false };
  node.state_output = [{ source_path: "approved", target_path: "review.approved", reducer: "replace" }];
  saveAgentDag(dag);
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: resultHandler(['{"approved":true}'], () => { calls += 1; }) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(calls, 1);
});

for (const storageBackend of ["file-json", "relational_primary"] as const) {
test(`business revisions preserve siblings and repeat human acceptance across runner restarts (${storageBackend})`, { timeout: 60_000 }, async () => {
  resetTestRoot();
  if (storageBackend === "relational_primary") {
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_SQLITE_PATH = path.join(process.env.MY_MATE_DATA_DIR!, "_storage", "control-plane.sqlite3");
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  }
  const { main, worker } = configureLoopAgents();
  const session = createSession({ title: "Business revision", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "business-revision",
    title: "Business revision", objective: "Revise only the requested developer and obtain human acceptance.",
    orchestratorBinding: main, policy: { max_total_agent_runs: 30, max_total_tool_rounds: 200, max_concurrency: 1 }, createdBy: "test" });
  const frontend = addAgentDagTask({ dag, name: "Frontend", objective: "Build frontend", binding: worker, allowedTools: [], idempotencyKey: "frontend" });
  const backend = addAgentDagTask({ dag, name: "Backend", objective: "Build backend", binding: worker, allowedTools: [], idempotencyKey: "backend" });
  const review = addAgentDagTask({ dag, name: "Review", objective: "Review developer outputs", binding: worker, allowedTools: [],
    dependsOn: [frontend.node.node_id, backend.node.node_id], idempotencyKey: "review" });
  review.node.rework = { when: { path: "output.approved", operator: "equals", value: false },
    allowed_target_node_ids: [frontend.node.node_id, backend.node.node_id], target_node_ids_path: storageBackend === "relational_primary" ? "output.revision_node_ids" : "revision_node_ids",
    return_to_node_id: review.node.node_id, max_rounds: 8 };
  const human = addAgentDagTask({ dag, name: "Human acceptance", objective: "Human accepts or requests revision", binding: main, kind: "human_gate",
    dependsOn: [review.node.node_id], humanGate: { gate_type: "approval", prompt: "Accept this revision?", input_schema: {}, auto_resume: true }, idempotencyKey: "human" });
  human.node.rework = { when: { path: "output.decision", operator: "equals", value: "rejected" },
    allowed_target_node_ids: [], target_node_ids_path: null, return_to_node_id: review.node.node_id, max_rounds: 8 };
  addAgentDagTask({ dag, name: "Testing passed", objective: "Human-approved release", binding: main, kind: "end",
    dependsOn: [human.node.node_id], condition: { path: `gates.${human.node.node_id}.decision`, operator: "equals", value: "approved" }, idempotencyKey: "end" });
  saveAgentDag(dag);
  if (storageBackend === "relational_primary") {
    const cutover = runRelationalCutover({ databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir: process.env.MY_MATE_DATA_DIR!,
      domains: ["workflow-runtime"], targetPhase: "relational_primary", updatedBy: "business-rework-test",
      runtimeCapabilities: { "workflow-runtime": { reader: true, writer: true, isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }), evidence: "Targeted business rework with repeated human acceptance" } } });
    assert.equal(cutover.domains[0]?.phase, "relational_primary");
  }
  const counts = { frontend: 0, backend: 0, review: 0 };
  const handler: ConstructorParameters<typeof AgentDagRunner>[0]["turnHandler"] = async (input) => {
    const content = input.content || "";
    let output = "Development done";
    if (content.includes("Build frontend")) counts.frontend += 1;
    else if (content.includes("Build backend")) counts.backend += 1;
    else {
      counts.review += 1;
      const revising = [1, 3, 5].includes(counts.review);
      output = JSON.stringify({ approved: !revising, revision_node_ids: revising ? [counts.review === 1 ? frontend.node.node_id : backend.node.node_id] : [], findings: ["Apply the requested correction"] });
      if (counts.review === 3) assert.match(content, /Fix backend validation/);
      if (counts.review === 5) assert.match(content, /Fix backend error response/);
    }
    return resultHandler([output])(input);
  };
  const run = () => new AgentDagRunner({ turnHandler: handler }).run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal((await run()).status, "waiting_human");
  assert.deepEqual(counts, { frontend: 2, backend: 1, review: 2 });
  const initialBackendResult = listAgentResults(backend.task.task_id)[0]!.result_id;
  const decide = (approved: boolean, feedback: string) => {
    const pending = listAgentDagGates("default", dag.dag_id).filter((gate) => gate.status === "pending");
    assert.equal(pending.length, 1);
    resolveAgentDagGate({ workspaceId: "default", gateId: pending[0]!.gate_id, approved, response: { feedback }, resolvedBy: "test" });
    return pending[0]!.gate_id;
  };
  const firstGate = decide(false, "Fix backend validation");
  assert.equal((await run()).status, "waiting_human");
  assert.deepEqual(counts, { frontend: 2, backend: 2, review: 4 });
  assert.equal(listAgentResults(backend.task.task_id)[0]!.result_id, initialBackendResult);
  const secondGate = decide(false, "Fix backend error response");
  assert.notEqual(secondGate, firstGate);
  assert.equal((await run()).status, "waiting_human");
  assert.deepEqual(counts, { frontend: 2, backend: 3, review: 6 });
  assert.notEqual(decide(true, "Ready"), secondGate);
  assert.equal((await run()).status, "completed");
  assert.equal((await run()).terminal, true);
  assert.deepEqual(counts, { frontend: 2, backend: 3, review: 6 });
  const stored = getAgentDag("default", dag.dag_id)!;
  assert.equal(stored.budget_usage.agent_runs, 11);
  assert.equal(stored.budget_usage.tokens, 11 * 120);
  assert.ok(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "node.rework.scheduled"));
});
}

for (const selectedTargets of [["frontend"], ["backend"], ["frontend", "backend"]]) {
test(`human-selected rework reruns only ${selectedTargets.join(" and ")} before renewed review and acceptance`, async () => {
  resetTestRoot();
  const { main, worker } = configureLoopAgents();
  const session = createSession({ title: "Human-directed changes", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "human-directed-changes",
    title: "Human-directed changes", objective: "Keep unaffected work and revise selected developers.",
    orchestratorBinding: main, policy: { max_total_agent_runs: 20, max_total_tool_rounds: 100, max_concurrency: 2 }, createdBy: "test" });
  const frontend = addAgentDagTask({ dag, name: "Frontend", objective: "Improve frontend", binding: worker, allowedTools: [], idempotencyKey: "frontend" });
  const backend = addAgentDagTask({ dag, name: "Backend", objective: "Improve backend", binding: worker, allowedTools: [], idempotencyKey: "backend" });
  frontend.node.definition_node_id = "frontend";
  backend.node.definition_node_id = "backend";
  const review = addAgentDagTask({ dag, name: "Review", objective: "Review developer outputs", binding: worker,
    allowedTools: [], dependsOn: [frontend.node.node_id, backend.node.node_id], idempotencyKey: "review" });
  const human = addAgentDagTask({ dag, name: "Human acceptance", objective: "Approve or request targeted changes", binding: main,
    kind: "human_gate", dependsOn: [review.node.node_id],
    humanGate: { gate_type: "approval", prompt: "Approve this revision?", input_schema: {}, auto_resume: true }, idempotencyKey: "human" });
  human.node.rework = { when: { path: "output.decision", operator: "equals", value: "rejected" },
    allowed_target_node_ids: [frontend.node.node_id, backend.node.node_id], target_node_ids_path: "revision_node_ids",
    return_to_node_id: review.node.node_id, max_rounds: 3 };
  addAgentDagTask({ dag, name: "End", objective: "Deliver the human-approved work", binding: main, kind: "end",
    dependsOn: [human.node.node_id], condition: { path: `gates.${human.node.node_id}.decision`, operator: "equals", value: "approved" }, idempotencyKey: "end" });
  saveAgentDag(dag);
  const counts = new Map<string, number>();
  const feedback = "保留已有成果；修复布局、键盘操作和错误提示，不要重新开发无关功能。";
  const handler: ConstructorParameters<typeof AgentDagRunner>[0]["turnHandler"] = async (input) => {
    const taskId = String(getSession(input.sessionId)!.metadata.agent_task_id);
    const calls = (counts.get(taskId) || 0) + 1;
    counts.set(taskId, calls);
    if (calls > 1) assert.ok(input.content?.includes(feedback), "The revision must carry the human's exact instructions.");
    if (taskId === review.task.task_id && calls > 1) {
      const persistedDag = getAgentDag("default", dag.dag_id)!;
      const bundle = dependencyResultBundle(persistedDag, persistedDag.nodes.find(node => node.node_id === review.node.node_id)!);
      for (const producer of [frontend, backend]) {
        assert.ok(JSON.stringify(bundle).includes(listAgentResults(producer.task.task_id).at(-1)!.result_id));
      }
    }
    return resultHandler([taskId === review.task.task_id ? '{"approved":true}' : `Completed revision ${calls}`])(input);
  };
  const run = () => new AgentDagRunner({ turnHandler: handler }).run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal((await run()).status, "waiting_human");
  const originalResults = new Map([frontend, backend].map(producer => [producer.task.task_id, listAgentResults(producer.task.task_id)[0]!.result_id]));
  const firstGate = listAgentDagGates("default", dag.dag_id).find(gate => gate.status === "pending")!;
  assert.equal(firstGate.node_id, human.node.node_id, JSON.stringify({ gate: firstGate, nodes: getAgentDag("default", dag.dag_id)!.nodes.map(node => ({ name: node.name, status: node.status, error: node.metadata.error_code })) }));
  resolveAgentDagGate({ workspaceId: "default", gateId: firstGate.gate_id, approved: false,
    response: { feedback, revision_node_ids: selectedTargets }, resolvedBy: "test-human" });
  const revised = await run();
  assert.equal(revised.status, "waiting_human", JSON.stringify({ nodes: getAgentDag("default", dag.dag_id)!.nodes.map(node => ({ name: node.name, status: node.status, error: node.metadata.error_code })),
    runs: listAgentRuns("default").map(run => ({ node_id: run.node_run_id, error_code: run.error_code })) }));
  for (const [name, producer] of [["frontend", frontend], ["backend", backend]] as const) {
    const expectedCalls = selectedTargets.includes(name) ? 2 : 1;
    assert.equal(counts.get(producer.task.task_id), expectedCalls);
    const results = listAgentResults(producer.task.task_id);
    assert.equal(results.length, expectedCalls);
    assert.equal(results[0]!.result_id, originalResults.get(producer.task.task_id));
    const persisted = getAgentDag("default", dag.dag_id)!.nodes.find(node => node.node_id === producer.node.node_id)!;
    assert.equal(persisted.metadata.completed_result_id, results.at(-1)!.result_id);
  }
  assert.equal(counts.get(review.task.task_id), 2);
  const pending = listAgentDagGates("default", dag.dag_id).filter(gate => gate.status === "pending");
  assert.equal(pending.length, 1);
  assert.notEqual(pending[0]!.gate_id, firstGate.gate_id);
  const runsBeforeRestart = listAgentRuns("default").length;
  assert.equal((await run()).status, "waiting_human");
  assert.equal(listAgentRuns("default").length, runsBeforeRestart);
  assert.equal(listAgentDagGates("default", dag.dag_id).filter(gate => gate.status === "pending")[0]!.gate_id, pending[0]!.gate_id);
  const callsBeforeApproval = [...counts.entries()];
  const previousRunIds = new Set(listAgentRuns("default").map(run => run.agent_run_id));
  resolveAgentDagGate({ workspaceId: "default", gateId: pending[0]!.gate_id, approved: true, response: { feedback: "通过" }, resolvedBy: "test-human" });
  assert.equal((await run()).status, "completed");
  const approvalRuns = listAgentRuns("default").filter(run => !previousRunIds.has(run.agent_run_id));
  assert.equal(approvalRuns.length, 1, "persist a control receipt for the fresh human decision");
  assert.equal(approvalRuns[0]!.node_run_id, human.node.node_id);
  assert.equal(approvalRuns[0]!.metadata.provider_invocation, false);
  assert.deepEqual([...counts.entries()], callsBeforeApproval, "approval must not invoke any Agent again");
  assert.equal((await run()).terminal, true);
  assert.equal(listAgentRuns("default").length, runsBeforeRestart + 1, "terminal replay must not duplicate the control receipt");
});
}

test("repeat_until creates immutable initial and revision attempts until its condition passes", async () => {
  const { dag, node } = createLoopFixture();
  const runner = new AgentDagRunner({ turnHandler: resultHandler(['{"ready":false,"draft":1}', '{"ready":true,"draft":2}']) });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");

  const attempts = listAgentRuns("default")
    .filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === node.node_id)
    .sort((left, right) => left.attempt - right.attempt);
  assert.deepEqual(attempts.map((run) => run.execution_origin), ["initial", "revision"]);
  assert.equal(attempts.every((run) => run.status === "completed"), true);

  const evidence = getNodeExecutionEvidenceView({ workspaceId: "default", dagId: dag.dag_id, nodeId: node.node_id });
  assert.ok(evidence);
  assert.equal(evidence.attempt_evidence.length, 2);
  assert.equal(evidence.attempt_evidence.every((attempt) => attempt.input.capture_status === "captured" && attempt.output.capture_status === "captured"), true);

  const events = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(events.filter((event) => event.type === "loop.iteration.completed").length, 2);
  assert.equal(events.filter((event) => event.type === "loop.iteration.scheduled").length, 1);
  assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.tokens, 240);
});

for (const decision of ["continue", "stop"] as const) {
  test(`business revision round limit preserves completed work and supports ${decision}`, async () => {
    const { dag, node } = createLoopFixture();
    node.kind = "agent_task";
    node.loop = null;
    node.rework = { when: { path: "output.approved", operator: "equals", value: false },
      allowed_target_node_ids: [], target_node_ids_path: null, return_to_node_id: node.node_id, max_rounds: 1 };
    saveAgentDag(dag);
    let calls = 0;
    const handler = resultHandler(['{"approved":false,"draft":1}', '{"approved":false,"draft":2}', '{"approved":true,"draft":3}'], () => { calls += 1; });
    const run = () => new AgentDagRunner({ turnHandler: handler }).run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal((await run()).status, "waiting_human");
    assert.equal(calls, 2);
    const results = listAgentResults(node.task_id).map(result => result.result_id);
    const gate = listAgentDagGates("default", dag.dag_id).find(item => item.status === "pending")!;
    assert.equal(gate.category, "business_rework");
    assert.equal((await run()).status, "waiting_human");
    assert.equal(calls, 2);
    assert.equal(listAgentDagGates("default", dag.dag_id).length, 1);
    resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision }, resolvedBy: "test" });
    assert.throws(() => resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision }, resolvedBy: "test" }),
      (error: { code?: string }) => error.code === "agent_dag_gate_not_pending");
    assert.equal((await run()).status, decision === "continue" ? "completed" : "failed", JSON.stringify({ calls, gates: listAgentDagGates("default", dag.dag_id), nodes: getAgentDag("default", dag.dag_id)!.nodes }));
    assert.equal(calls, decision === "continue" ? 3 : 2);
    assert.deepEqual(listAgentResults(node.task_id).slice(0, 2).map(result => result.result_id), results);
    assert.equal(getAgentDag("default", dag.dag_id)!.budget_usage.tokens, calls * 120);
    assert.equal((await run()).terminal, true);
    assert.equal(calls, decision === "continue" ? 3 : 2);
  });
}

test("unauthorized business revision targets pause without running unrelated workers and recover after correction", async () => {
  const { dag, node, worker } = createLoopFixture();
  node.kind = "agent_task";
  node.loop = null;
  const review = addAgentDagTask({ dag, name: "Review", objective: "Select only the declared developer", binding: worker, allowedTools: [],
    dependsOn: [node.node_id], idempotencyKey: "target-review" }).node;
  review.rework = { when: { path: "output.approved", operator: "equals", value: false },
    allowed_target_node_ids: [node.node_id], target_node_ids_path: "revision_node_ids", return_to_node_id: review.node_id, max_rounds: 3 };
  saveAgentDag(dag);
  let calls = 0;
  const handler = resultHandler(['Developer done', '{"approved":false,"revision_node_ids":["unauthorized"]}',
    JSON.stringify({ approved: false, revision_node_ids: [node.node_id] }), 'Developer corrected', '{"approved":true,"revision_node_ids":[]}'], () => { calls += 1; });
  const run = () => new AgentDagRunner({ turnHandler: handler }).run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal((await run()).status, "waiting_human");
  assert.equal(calls, 2);
  assert.equal(getAgentDag("default", dag.dag_id)!.nodes.find(item => item.node_id === node.node_id)!.status, "completed");
  const gate = listAgentDagGates("default", dag.dag_id).find(item => item.status === "pending")!;
  assert.equal(gate.category, "business_rework");
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "continue" }, resolvedBy: "test" });
  assert.equal((await run()).status, "completed", JSON.stringify({ calls, gates: listAgentDagGates("default", dag.dag_id), nodes: getAgentDag("default", dag.dag_id)!.nodes }));
  assert.equal(calls, 5);
  assert.equal(listAgentResults(node.task_id).length, 2);
  assert.equal(listAgentDagGates("default", dag.dag_id).length, 1);
});

test("business revision budget pause retains results and resumes only unfinished generations", async () => {
  const { dag, node } = createLoopFixture();
  node.kind = "agent_task";
  node.loop = null;
  node.rework = { when: { path: "output.approved", operator: "equals", value: false },
    allowed_target_node_ids: [], target_node_ids_path: null, return_to_node_id: node.node_id, max_rounds: 4 };
  dag.policy.max_total_agent_runs = 1;
  saveAgentDag(dag);
  let calls = 0;
  const handler = resultHandler(['{"approved":false}', '{"approved":true}'], () => { calls += 1; });
  const run = () => new AgentDagRunner({ turnHandler: handler }).run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal((await run()).status, "waiting_human");
  assert.equal(calls, 1);
  const initialResult = listAgentResults(node.task_id)[0]!.result_id;
  const paused = getAgentDag("default", dag.dag_id)!;
  assert.equal(paused.budget_usage.agent_runs, 1);
  assert.equal(paused.budget_usage.tokens, 120);
  assert.equal(paused.blocking_reason?.code, "budget_exhausted");
  paused.policy.max_total_agent_runs = 3;
  saveAgentDag(paused);
  assert.equal((await run()).status, "completed");
  assert.equal(calls, 2);
  assert.equal(listAgentResults(node.task_id)[0]!.result_id, initialResult);
  assert.equal(getAgentDag("default", dag.dag_id)!.budget_usage.tokens, 240);
  assert.deepEqual(listAgentRuns("default").filter(item => item.node_run_id === node.node_id).sort((left, right) => left.attempt - right.attempt).map(item => item.execution_origin), ["initial", "revision"]);
});

for (const [name, reply, expectedStatus] of [
  ["adjacent commentary", 'Browser checks passed.人工验收仍由用户决定。{"decision":"approved","revision_node_ids":[],"findings":"5 browser checks passed"}', "completed"],
  ["fenced final decision", 'Checks passed.\n```json\n{"decision":"approved","revision_node_ids":[],"findings":"5 checks passed"}\n```', "completed"],
  ["quoted nested content", 'Report contains {unbalanced prose. ' + JSON.stringify({ decision: "approved", revision_node_ids: [], findings: 'Braces {} and escaped "quotes" with \\ paths', details: { checks: [1, 2] } }), "completed"],
  ["missing fields", 'Checks passed. {"findings":"passed"}', "waiting_human"],
  ["malformed JSON", 'Checks passed. {"decision":"approved",}', "waiting_human"],
  ["trailing contradictory prose", '{"decision":"approved","revision_node_ids":[],"findings":"passed"}\nNot approved yet.', "waiting_human"],
] as const) {
  test(`ordinary business Review reads its terminal decision after ${name}`, async () => {
    const { dag, node } = createLoopFixture();
    node.kind = "agent_task";
    node.loop = null;
    node.rework = { when: { path: "output.decision", operator: "equals", value: "revise" },
      allowed_target_node_ids: [], target_node_ids_path: null, return_to_node_id: node.node_id, max_rounds: 3 };
    const task = getAgentTask("default", node.task_id)!;
    task.expected_output = { type: "object", properties: { decision: { enum: ["approved", "revise"] },
      revision_node_ids: { type: "array", items: { type: "string" } }, findings: { type: "string" } },
    required: ["decision", "revision_node_ids", "findings"] };
    saveAgentTask(task);
    saveAgentDag(dag);
    let calls = 0;
    const runner = new AgentDagRunner({ turnHandler: resultHandler([reply], () => { calls += 1; }) });
    assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, expectedStatus);
    assert.equal(calls, 1);
    assert.equal(listAgentResults(node.task_id).at(-1)?.summary, reply);
    if (expectedStatus === "completed") assert.equal(listAgentResults(node.task_id).at(-1)?.output.decision, "approved");
  });
}

test("an explicit business decision cannot silently pass when its declared fields are missing", async () => {
  const { dag, node, worker } = createLoopFixture();
  node.kind = "agent_task";
  node.loop = null;
  node.rework = { when: { path: "output.approved", operator: "equals", value: false },
    allowed_target_node_ids: [], target_node_ids_path: null, return_to_node_id: node.node_id, max_rounds: 3 };
  addAgentDagTask({ dag, name: "Must not run", objective: "Wait for an actual decision", binding: worker, dependsOn: [node.node_id], idempotencyKey: "invalid-decision-consumer" });
  saveAgentDag(dag);
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: resultHandler(["Review looks fine"], () => { calls += 1; }) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.equal(calls, 1);
  assert.equal(listAgentResults(node.task_id).length, 1);
  assert.ok(listAgentDagGates("default", dag.dag_id).some(gate => gate.status === "pending"));
});

test("controlled loop limit creates an Inbox gate and continue resumes as a revision", async () => {
  const { dag, node } = createLoopFixture({ max_iterations: 1 });
  const runner = new AgentDagRunner({ turnHandler: resultHandler(['{"ready":false,"draft":1}', '{"ready":true,"draft":2}']) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const gate = listAgentDagGates("default", dag.dag_id)[0]!;
  assert.equal(gate.status, "pending");
  assert.deepEqual((gate.input_schema.properties as Record<string, unknown>).decision, { enum: ["continue", "accept_partial", "stop"] });

  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "continue", max_iterations: 2 }, resolvedBy: "test" });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const attempts = listAgentRuns("default")
    .filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === node.node_id)
    .sort((left, right) => left.attempt - right.attempt);
  assert.deepEqual(attempts.map((run) => run.execution_origin), ["initial", "revision"]);
  assert.ok(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "loop.decision.applied" && (event.payload as { decision?: string }).decision === "continue"));
});

for (const gateKind of ["loop", "completion"] as const) for (const current of [true, false]) {
  test(`explicit ${gateKind} gate continuation recovers only its current failed parent (current=${current})`, async () => {
    const { dag, node, session } = createLoopFixture({ max_iterations: 1 });
    if (gateKind === "completion") {
      node.kind = "agent_task";
      node.loop = null;
      node.metadata = { ...node.metadata, max_completion_attempts: 1 };
      saveAgentDag(dag);
    }
    let calls = 0;
    const handler = resultHandler(['{"ready":false}', '{"ready":true}']);
    const runner = new AgentDagRunner({ turnHandler: async input => {
      calls += 1;
      if (calls === 2) assert.equal(getSession(session.session_id)!.status, current ? "running" : "failed");
      const result = await handler(input);
      if (gateKind !== "completion" || calls !== 1) return result;
      return { ...result, providerEvidence: { response_source: "provider", provider: "glm", model: "loop-model",
        usage: { input_tokens: 100, output_tokens: 20 },
        finish_reason: "length", completion_contract: { status: "incomplete", reason: "Output truncated.",
          successful_action_ids: [], failed_action_ids: [] } } as never };
    } });
    assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human",
      JSON.stringify(getAgentDag("default", dag.dag_id)!.nodes.map(n => n.metadata)));
    const failedParent = getSession(session.session_id)!;
    failedParent.status = "failed";
    failedParent.metadata = { ...failedParent.metadata, latest_agent_dag_id: current ? dag.dag_id : "newer-dag" };
    saveSession(failedParent, { recovery: true });
    const gate = listAgentDagGates("default", dag.dag_id)[0]!;
    resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true,
      response: { decision: "continue", max_iterations: 2 }, resolvedBy: "test" });
    assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
    assert.equal(calls, 2);
    assert.equal(getSession(session.session_id)!.status, current ? "running" : "failed");
    await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(calls, 2, "a submitted gate must not replay its continuation");
  });
}

test("a final summary consumes the accepted partial result without rerunning its producer", async () => {
  const { dag, node, worker } = createLoopFixture({ max_iterations: 1 });
  const downstream = addAgentDagTask({
    dag,
    name: "Consume partial result",
    objective: "Consume the accepted partial result and finish.",
    binding: worker,
    dependsOn: [node.node_id],
    purpose: "synthesis",
    finalAggregate: true,
    idempotencyKey: "consume-partial-result",
  }).node;
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: resultHandler(['{"ready":false,"draft":1}', '{"done":true}'], () => { calls += 1; }) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const sourceResult = listAgentResults(getAgentTask("default", node.task_id)!.task_id).at(-1)!;
  saveAgentResult({
    task_id: sourceResult.task_id,
    agent_run_id: sourceResult.agent_run_id,
    producer_node_id: node.node_id,
    producer_task_id: sourceResult.task_id,
    status: "completed",
    summary: "late result that must not replace the gate decision input",
    output: { ready: true, draft: 2 },
    artifact_refs: [],
    verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} },
    error_code: null,
  });
  const gate = listAgentDagGates("default", dag.dag_id)[0]!;
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "accept_partial" }, resolvedBy: "test" });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed", JSON.stringify(listAgentDagGates("default", dag.dag_id)));
  assert.equal(calls, 2);
  assert.ok(sourceResult);
  const sourceResults = listAgentResults(sourceResult.task_id);
  const acceptedResultId = getAgentDag("default", dag.dag_id)?.nodes.find((candidate) => candidate.node_id === node.node_id)?.metadata.completed_result_id;
  const acceptedResult = sourceResults.find((result) => result.result_id === acceptedResultId);
  assert.notEqual(acceptedResultId, sourceResult.result_id);
  assert.equal(sourceResult.status, "completed");
  assert.equal(acceptedResult?.status, "partial");
  assert.equal(acceptedResult?.verification.evidence.partial_acceptance && typeof acceptedResult.verification.evidence.partial_acceptance === "object" ? (acceptedResult.verification.evidence.partial_acceptance as { source_result_id?: string }).source_result_id : undefined, sourceResult.result_id);
  const completedDag = getAgentDag("default", dag.dag_id)!;
  const consumer = completedDag.nodes.find((candidate) => candidate.node_id === downstream.node_id)!;
  assert.equal(partialResultPolicy(consumer), "allow");
  assert.equal(dependencyResultBundle(completedDag, consumer).dependencies[0]?.result?.status, "partial");
  consumer.metadata = { ...consumer.metadata, partial_result_policy: "forbid" };
  assert.throws(() => dependencyResultBundle(completedDag, consumer), (error: { code?: string }) => error.code === "agent_partial_result_not_allowed");
  assert.equal(consumer.status, "completed");
});

test("an explicit partial-input prohibition fails admission once instead of stranding a running DAG", async () => {
  const { dag, node, worker } = createLoopFixture({ max_iterations: 1 });
  const downstream = addAgentDagTask({ dag, name: "Strict consumer", objective: "Consume only complete input.",
    binding: worker, dependsOn: [node.node_id], finalAggregate: true, partialResultPolicy: "forbid",
    idempotencyKey: "strict-consumer" }).node;
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: resultHandler(['{"ready":false,"draft":1}'], () => { calls += 1; }) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const gate = listAgentDagGates("default", dag.dag_id)[0]!;
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true,
    response: { decision: "accept_partial" }, resolvedBy: "test" });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  const persisted = getAgentDag("default", dag.dag_id)!;
  assert.equal(persisted.nodes.find(candidate => candidate.node_id === node.node_id)?.status, "completed");
  assert.equal(persisted.nodes.find(candidate => candidate.node_id === downstream.node_id)?.metadata.error_code, "agent_partial_result_not_allowed");
  assert.equal(getAgentTask("default", downstream.task_id)?.status, "failed");
  assert.equal(listAgentRuns("default").filter(run => run.node_run_id === downstream.node_id).length, 0);
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  assert.equal(calls, 1);
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id })
    .filter(event => event.node_id === downstream.node_id && event.type === "node.failed").length, 1);
});

test("keeping an ordinary Agent completion result resumes its final summary exactly once", async () => {
  const { dag, node, worker } = createLoopFixture();
  node.kind = "agent_task";
  node.loop = null;
  node.metadata = { ...node.metadata, max_completion_attempts: 1 };
  const summary = addAgentDagTask({ dag, name: "Final summary", objective: "Summarize saved findings and disclose their limits.",
    binding: worker, dependsOn: [node.node_id], purpose: "synthesis", finalAggregate: true, idempotencyKey: "ordinary-summary" }).node;
  saveAgentDag(dag);
  let sourceCalls = 0;
  let summaryCalls = 0;
  const handler = resultHandler(["Recorded research findings.", "Summary based on the accepted findings, with limitations."]);
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const result = await handler(input);
    if (getSession(input.sessionId)!.metadata.agent_task_id !== node.task_id) {
      summaryCalls += 1;
      return result;
    }
    sourceCalls += 1;
    return { ...result, providerEvidence: { response_source: "provider", provider: "glm", model: "loop-model",
      usage: { input_tokens: 100, output_tokens: 20 },
      finish_reason: "length", completion_contract: { status: "incomplete", reason: "Model output was truncated.",
        successful_action_ids: [], failed_action_ids: [] } } as never };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human",
    JSON.stringify(getAgentDag("default", dag.dag_id)!.nodes.map(candidate => ({ status: candidate.status,
      error_code: candidate.metadata.error_code, error_message: candidate.metadata.error_message,
      issues: candidate.metadata.completion_contract_issues }))));
  const gate = listAgentDagGates("default", dag.dag_id)[0]!;
  assert.equal(gate.category, "completion_contract");
  const sourceResultId = getAgentDag("default", dag.dag_id)!.nodes.find(candidate => candidate.node_id === node.node_id)!.metadata.completion_decision_result_id;
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true,
    response: { decision: "accept_partial" }, resolvedBy: "test" });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(sourceCalls, 1);
  assert.equal(summaryCalls, 1);
  const persisted = getAgentDag("default", dag.dag_id)!;
  const consumer = persisted.nodes.find(candidate => candidate.node_id === summary.node_id)!;
  assert.equal(dependencyResultBundle(persisted, consumer).dependencies[0]?.result?.status, "partial");
  assert.equal(listAgentResults(node.task_id).find(result => result.result_id === sourceResultId)?.status, "blocked");
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(summaryCalls, 1);
  const sourceRun = listAgentRuns("default").find(run => run.agent_run_id === getAgentTask("default", node.task_id)?.assigned_agent_run_id)!;
  const childStatus = getSession(sourceRun.session_id!)!.status;
  assert.equal(sourceRun.status, "waiting_human");
  const projectionServer = await startTestServer();
  try {
    for (const query of ["", "?include=summary"]) {
      const projection = await getJson(`${projectionServer.baseUrl}/api/sessions/${dag.session_id}${query}`);
      assert.equal(projection.status, 200);
      const delegation = projection.body.agent_delegations.find((item: { node_id: string }) => item.node_id === node.node_id);
      assert.equal(delegation.status, "completed");
      assert.equal(delegation.partial_accepted, true);
      assert.equal(delegation.result_status, "partial");
      if (!query) assert.equal(delegation.child_session_status, childStatus);
      assert.equal(projection.body.task_guide.find((step: { step_id: string }) => step.step_id === node.node_id)?.status, "completed");
    }
    assert.equal(listAgentRuns("default").find(run => run.agent_run_id === sourceRun.agent_run_id)?.status, "waiting_human");
    assert.equal(getSession(sourceRun.session_id!)!.status, childStatus);
  } finally {
    await projectionServer.close();
  }
});

test("controlled loop stop decision fails the DAG deterministically", async () => {
  const { dag } = createLoopFixture({ max_iterations: 1 });
  const runner = new AgentDagRunner({ turnHandler: resultHandler(['{"ready":false}']) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const gate = listAgentDagGates("default", dag.dag_id)[0]!;
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "stop" }, resolvedBy: "test" });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes[0]?.metadata.error_code, "controlled_loop_stopped");
});

test("no-progress and repeated tool calls trip independent loop fuses", async (t) => {
  await t.test("no progress", async () => {
    const { dag } = createLoopFixture({ no_progress_limit: 1, max_iterations: 10 });
    const runner = new AgentDagRunner({ turnHandler: resultHandler(['{"ready":false,"summary":"First draft"}', '{"ready":false,"summary":"Rephrased second draft"}']) });
    assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
    const event = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).find((item) => item.type === "loop.limit.reached");
    assert.equal((event?.payload as { reason?: string }).reason, "no_progress");
  });

  await t.test("repeated tool call", async () => {
    const { dag } = createLoopFixture({ repeated_tool_call_limit: 1, no_progress_limit: 10, max_iterations: 10 });
    const runner = new AgentDagRunner({
      turnHandler: resultHandler(['{"ready":false,"draft":1}', '{"ready":false,"draft":2}'], (sessionId, call) => {
        createConversationAction({ workspaceId: "default", sessionId, toolCallId: `read-${call}`, toolName: "workspace_read_text", arguments: { path: "README.md" }, riskLevel: "T0" });
      }),
    });
    assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
    const event = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).find((item) => item.type === "loop.limit.reached");
    assert.equal((event?.payload as { reason?: string }).reason, "repeated_tool_call");
  });
});

test("completion limits take precedence over controlled-loop limits", async () => {
  const { dag, node } = createLoopFixture({ max_iterations: 1 });
  node.metadata = { ...node.metadata, max_completion_attempts: 1 };
  saveAgentDag(dag);
  const handler = resultHandler(['Partial output interrupted at the model output boundary.']);
  const runner = new AgentDagRunner({ turnHandler: async input => ({ ...await handler(input),
    providerEvidence: { response_source: "provider", provider: "glm", model: "loop-model", usage: { input_tokens: 10, output_tokens: 10 },
      finish_reason: "length", completion_contract: { status: "incomplete", reason: "Model output was truncated.",
      successful_action_ids: [], failed_action_ids: [] } } as never,
  }) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const gates = listAgentDagGates("default", dag.dag_id);
  assert.equal(gates.some((gate) => gate.category === "loop_limit"), false);
  assert.equal(gates.some((gate) => gate.category === "completion_contract"), true);
  assert.equal(listAgentRuns("default").filter((run) => run.node_run_id === node.node_id).length, 1);
});

test("controlled loop rejects side effects without a stable idempotency key", async () => {
  const { dag, node } = createLoopFixture();
  const runner = new AgentDagRunner({
    turnHandler: resultHandler(['{"ready":true}'], (sessionId) => {
      createConversationAction({ workspaceId: "default", sessionId, toolCallId: "write-1", toolName: "workspace_apply_operations", arguments: { operations: [{ type: "write", path: "result.txt" }] }, riskLevel: "T2" });
    }),
  });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  const attempt = listAgentRuns("default").find((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === node.node_id)!;
  assert.equal(attempt.error_code, "loop_side_effect_idempotency_required");
});

function definitionNode(overrides: Partial<DagDefinitionNode> = {}): DagDefinitionNode {
  return {
    node_id: "loop",
    name: "Loop",
    kind: "repeat_until",
    objective: "Refine output",
    agent_selector: { agent_id: "loop-worker", agent_version: null, role: "worker", capability_tags: [] },
    depends_on: [],
    join_policy: "all",
    join_quorum: null,
    condition: null,
    state_input: {},
    state_output: [],
    human_gate: null,
    loop: loopConfig(),
    retry_policy: { max_attempts: 1, backoff_seconds: 0 },
    allowed_tools: [],
    allowed_skills: [],
    input_contract: {},
    output_contract: {},
    autonomy_mode: "assisted",
    max_tool_rounds: 32,
    max_runtime_seconds: 300,
    reviewer_node_id: null,
    metadata: {},
    ...overrides,
  };
}

function definition(nodes: DagDefinitionNode[]): DagDefinition {
  return {
    schema_version: 1,
    definition_id: "controlled-loop-definition",
    revision: 1,
    source: { kind: "manual", template_id: null, message_id: null },
    title: "Controlled loop",
    objective: "Validate bounded loops",
    nodes,
    edges: [],
    state_schema: {},
    initial_state: {},
    policy: {},
    metadata: {},
    created_at: new Date().toISOString(),
  };
}

test("controlled loop definitions fail closed and never permit graph back-edges", () => {
  assert.throws(
    () => normalizeDagDefinition(definition([definitionNode({ loop: null })])),
    (error: unknown) => (error as { code?: string }).code === "dag_definition_loop_invalid",
  );
  assert.throws(
    () => normalizeDagDefinition(definition([
      definitionNode({ node_id: "first", depends_on: ["second"] }),
      definitionNode({ node_id: "second", depends_on: ["first"] }),
    ])),
    (error: unknown) => (error as { code?: string }).code === "dag_definition_cycle",
  );
});

test("business revision definitions reject downstream, unrelated and unbounded targets", () => {
  const developer = definitionNode({ node_id: "developer", kind: "agent_task", loop: null });
  const review = definitionNode({ node_id: "review", kind: "agent_task", loop: null, depends_on: ["developer"],
    rework: { when: { path: "output.approved", operator: "equals", value: false }, allowed_target_node_ids: ["developer"],
      target_node_ids_path: "revision_node_ids", return_to_node_id: "review", max_rounds: 5 } });
  const unrelated = definitionNode({ node_id: "unrelated", kind: "agent_task", loop: null });
  const valid = definition([developer, review, unrelated]);
  assert.equal(normalizeDagDefinition(valid).nodes[1]!.rework!.max_rounds, 5);
  for (const changes of [
    { allowed_target_node_ids: ["unrelated"] },
    { allowed_target_node_ids: ["review"] },
    { return_to_node_id: "unrelated" },
    { return_to_node_id: "missing" },
    { max_rounds: 0 },
    { max_rounds: 101 },
    { target_node_ids_path: null },
  ]) {
    assert.throws(() => normalizeDagDefinition({ ...valid, nodes: [developer, { ...review, rework: { ...review.rework!, ...changes } }, unrelated] }),
      (error: { code?: string }) => error.code === "dag_definition_rework_invalid");
  }
});

test("Reviewer nodes can request selective rework and receive rejected human acceptance", () => {
  const frontend = definitionNode({ node_id: "frontend", kind: "agent_task", loop: null });
  const backend = definitionNode({ node_id: "backend", kind: "agent_task", loop: null });
  const review = definitionNode({ node_id: "review", kind: "reviewer", loop: null, depends_on: ["frontend", "backend"],
    rework: { when: { path: "verdict", operator: "equals", value: "rejected" }, allowed_target_node_ids: ["frontend", "backend"],
      target_node_ids_path: "revision_node_ids", return_to_node_id: "review", max_rounds: 2 } });
  const human = definitionNode({ node_id: "human", kind: "human_gate", loop: null, agent_selector: null, depends_on: ["review"],
    human_gate: { gate_type: "approval", prompt: "Accept the result?", input_schema: {}, auto_resume: false },
    rework: { when: { path: "decision", operator: "equals", value: "rejected" }, allowed_target_node_ids: [],
      target_node_ids_path: null, return_to_node_id: "review", max_rounds: 2 } });
  const normalized = normalizeDagDefinition(definition([frontend, backend, review, human]));
  assert.equal(normalized.nodes[2]!.kind, "reviewer");
  assert.equal(normalized.nodes[3]!.rework!.return_to_node_id, "review");
  assert.throws(() => normalizeDagDefinition(definition([frontend, backend, {
    ...review, rework: { ...review.rework!, return_to_node_id: "human" },
  }, human])), (error: Error & { code?: string }) => error.code === "dag_definition_rework_invalid"
    && /return_to_node_id human/u.test(error.message));
});

test("dag_propose exposes and persists the complete controlled-loop contract", async () => {
  resetTestRoot();
  const { main } = configureLoopAgents();
  const session = createSession({ title: "Propose a loop", provider_connection_id: main.provider_connection_id, model: main.model, agent_id: main.agent_id });
  session.current_goal = "Create a DAG Workflow that revises a result until review succeeds.";
  saveSession(session);
  const loop = loopConfig({ mode: "review_loop" });
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "propose-controlled-loop",
      name: "dag_propose",
      arguments: {
        title: "Review until accepted",
        objective: "Revise a result until review succeeds.",
        idempotency_key: "propose-controlled-loop",
        nodes: [{
          node_id: "review-loop",
          name: "Review loop",
          kind: "review_loop",
          objective: "Improve and review the result.",
          agent_id: "loop-worker",
          role: "worker",
          depends_on: [],
          loop,
        }],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const proposal = getDagProposal(session.session_id, proposalId)!;
  assert.equal(proposal.dag_definition?.nodes[0]?.kind, "review_loop");
  assert.deepEqual(proposal.dag_definition?.nodes[0]?.loop, loop);

  const tool = getConversationToolDefinitions().find((definition) => definition.name === "dag_propose")!;
  const inputSchema = tool.input_schema as unknown as { properties: Record<string, { items: { properties: Record<string, unknown> } }> };
  const nodeSchema = inputSchema.properties.nodes.items.properties;
  assert.ok(nodeSchema.loop);
});

test("P3 state edits persist a diff, close the edited Human Gate, invalidate downstream work, and resume", async () => {
  resetTestRoot();
  const { main, worker } = configureLoopAgents();
  const session = createSession({ title: "State edit", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "state-edit-dag", title: "State edit", objective: "Resume after a reviewed state change.", orchestratorBinding: main, policy: { max_total_agent_runs: 10 }, createdBy: "test" });
  const gate = addAgentDagTask({
    dag,
    name: "Clarify request",
    objective: "Ask the user for an editable request field.",
    binding: main,
    role: "orchestrator",
    kind: "human_gate",
    humanGate: { gate_type: "input", prompt: "Provide request details.", input_schema: { type: "object" }, auto_resume: true, editable_paths: ["request.priority", "request.scope"] },
    idempotencyKey: "state-edit-gate",
  });
  addAgentDagTask({ dag, name: "Execute request", objective: "Use the approved request.", binding: worker, dependsOn: [gate.node.node_id], idempotencyKey: "state-edit-worker" });
  const runner = new AgentDagRunner({ turnHandler: resultHandler(['{"done":true}']) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const pendingGate = listAgentDagGates("default", dag.dag_id).find((item) => item.node_id === gate.node.node_id && item.status === "pending")!;
  const edit = createAgentDagStateEdit({ workspaceId: "default", dagId: dag.dag_id, nodeId: gate.node.node_id, checkpointId: `checkpoint:${dag.dag_id}`, changes: { "request.priority": "urgent", "request.scope": "release" }, reason: "Clarified the release priority.", requestedBy: "user", expectedStateRevision: getAgentDag("default", dag.dag_id)!.state_revision });
  assert.equal(edit.status, "pending");
  assert.deepEqual(edit.changed_paths, ["request.priority", "request.scope"]);
  assert.equal(edit.before_digest === edit.after_digest, false);
  assert.throws(() => createAgentDagStateEdit({ workspaceId: "default", dagId: dag.dag_id, nodeId: gate.node.node_id, changes: { "request.secret": "no" }, reason: "Forbidden", requestedBy: "user" }), (error: unknown) => (error as { code?: string }).code === "agent_dag_state_edit_path_forbidden");

  const applied = applyAgentDagStateEdit({ workspaceId: "default", editId: edit.edit_id, appliedBy: "user" });
  assert.equal(applied.status, "applied");
  assert.equal(listAgentDagGates("default", dag.dag_id).find((item) => item.gate_id === pendingGate.gate_id)?.status, "submitted");
  const afterEdit = getAgentDag("default", dag.dag_id)!;
  assert.deepEqual(afterEdit.state, { request: { priority: "urgent", scope: "release" } });
  assert.equal(afterEdit.nodes.find((node) => node.node_id === gate.node.node_id)?.status, "completed");
  assert.equal(afterEdit.nodes.find((node) => node.node_id !== gate.node.node_id)?.status, "queued");
  assert.equal(getAgentTask("default", afterEdit.nodes.find((node) => node.node_id !== gate.node.node_id)!.task_id)?.status, "queued");
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.ok(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "state.edit.applied"));
  assert.equal(getAgentDagStateEdit("default", edit.edit_id)?.after_digest, edit.after_digest);
});

test("P3 state edit rejection and revision conflicts are fail-closed", () => {
  const { dag, node } = createLoopFixture();
  node.human_gate = { gate_type: "input", prompt: "Edit", input_schema: {}, auto_resume: false, editable_paths: ["input.value"] };
  const stored = getAgentDag("default", dag.dag_id)!;
  stored.nodes[0]!.human_gate = node.human_gate;
  stored.state = { input: { value: "old" } };
  stored.state_revision = 3;
  saveAgentDag(stored);
  const edit = createAgentDagStateEdit({ workspaceId: "default", dagId: dag.dag_id, nodeId: node.node_id, changes: { "input.value": "new" }, reason: "Try a revised value.", requestedBy: "user", expectedStateRevision: 3 });
  const rejected = rejectAgentDagStateEdit({ workspaceId: "default", editId: edit.edit_id, reviewedBy: "reviewer", reason: "Keep the original value." });
  assert.equal(rejected.status, "rejected");
  assert.throws(() => applyAgentDagStateEdit({ workspaceId: "default", editId: edit.edit_id, appliedBy: "user" }), (error: unknown) => (error as { code?: string }).code === "agent_dag_state_edit_not_pending");
});

test("P3 checkpoint Fork preserves the source timeline and resumes only queued work", async () => {
  resetTestRoot();
  const { main, worker } = configureLoopAgents();
  const session = createSession({ title: "Fork", provider_connection_id: main.provider_connection_id, model: main.model });
  const source = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "fork-source", title: "Fork source", objective: "Continue from a checkpoint.", orchestratorBinding: main, policy: { max_total_agent_runs: 4, max_delegation_depth: 2 }, initialState: { checkpoint: { value: "source" } }, createdBy: "test" });
  const first = addAgentDagTask({ dag: source, name: "Completed step", objective: "Keep this result.", binding: worker, idempotencyKey: "fork-first" });
  const second = addAgentDagTask({ dag: source, name: "Pending approval", objective: "Approve this in the fork.", binding: main, role: "orchestrator", kind: "human_gate", humanGate: { gate_type: "approval", prompt: "Approve the forked step.", input_schema: {}, auto_resume: false }, dependsOn: [first.node.node_id], idempotencyKey: "fork-second" });
  const reviewer = addAgentDagTask({ dag: source, name: "Review fork", objective: "Review the completed step in the fork.", binding: main, role: "orchestrator", dependsOn: [second.node.node_id], parentTaskId: second.task.task_id, context: { review_task_id: first.task.task_id }, idempotencyKey: "fork-review" });
  source.nodes.find((node) => node.node_id === first.node.node_id)!.reviewer_node_id = reviewer.node.node_id;
  saveAgentDag(source);
  const sourceRunner = new AgentDagRunner({ turnHandler: resultHandler(['{"source_done":true}']) });
  assert.equal((await sourceRunner.run({ workspaceId: "default", dagId: source.dag_id })).status, "waiting_human");
  assert.equal(getAgentDag("default", source.dag_id)?.nodes.find((node) => node.node_id === first.node.node_id)?.status, "completed");
  assert.equal(getAgentDag("default", source.dag_id)?.nodes.find((node) => node.node_id === second.node.node_id)?.status, "blocked");
  const completedResult = listAgentResults(first.task.task_id).at(-1)!;
  saveAgentResult({
    task_id: first.task.task_id,
    agent_run_id: "late-fork-source-result",
    producer_node_id: first.node.node_id,
    producer_task_id: first.task.task_id,
    status: "completed",
    summary: "late result that was not part of the checkpoint",
    output: { source_done: false, late: true },
    artifact_refs: [],
    verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} },
    error_code: null,
  });
  const fork = forkAgentDag({ workspaceId: "default", dagId: source.dag_id, checkpointId: "checkpoint-4", state: { checkpoint: { value: "forked" } }, idempotencyKey: "fork:checkpoint-4", createdBy: "user" });
  assert.equal(fork.parent_dag_id, source.dag_id);
  assert.deepEqual(fork.state, { checkpoint: { value: "forked" } });
  assert.equal(fork.nodes.find((node) => node.metadata.forked_from_node_id === first.node.node_id)?.status, "completed");
  const forkSecond = fork.nodes.find((node) => node.metadata.forked_from_node_id === second.node.node_id)!;
  assert.equal(forkSecond.status, "queued");
  assert.equal(forkSecond.metadata.next_execution_origin, "fork");
  const forkFirst = fork.nodes.find((node) => node.metadata.forked_from_node_id === first.node.node_id)!;
  const forkedResult = listAgentResults(forkFirst.task_id).at(-1)!;
  assert.notEqual(forkedResult.producer_result_id, completedResult.result_id);
  assert.equal(forkedResult.summary, completedResult.summary);
  const forkReviewer = fork.nodes.find((node) => node.metadata.forked_from_node_id === reviewer.node.node_id)!;
  assert.ok(forkReviewer, JSON.stringify(fork.nodes.map((node) => ({ node_id: node.node_id, source: node.metadata.forked_from_node_id, status: node.status }))));
  assert.equal(forkFirst.reviewer_node_id, forkReviewer.node_id);
  const forkReviewerTask = getAgentTask("default", forkReviewer.task_id)!;
  assert.equal(forkReviewerTask.context.review_task_id, getAgentTask("default", forkFirst.task_id)!.task_id);
  assert.equal(forkReviewerTask.parent_task_id, forkSecond.task_id);
  assert.equal(forkReviewerTask.depth, getAgentTask("default", forkSecond.task_id)!.depth + 1);
  assert.deepEqual(getAgentDag("default", source.dag_id)?.state.checkpoint, { value: "source" });
  const runner = new AgentDagRunner({ turnHandler: resultHandler(['{"fork_done":true}']) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: fork.dag_id })).status, "waiting_human");
  assert.ok(listAgentDagEvents({ workspaceId: "default", dagId: fork.dag_id }).some((event) => event.type === "dag.forked"));
});

test("P3 state edit and Fork HTTP APIs expose durable lifecycle and stale revision errors", async () => {
  resetTestRoot();
  const { main } = configureLoopAgents();
  const session = createSession({ title: "State edit API", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "state-edit-api-dag", title: "State edit API", objective: "Exercise the HTTP checkpoint contract.", orchestratorBinding: main, initialState: { request: { priority: "normal" } }, createdBy: "test" });
  const gate = addAgentDagTask({ dag, name: "Edit request", objective: "Allow a reviewed request change.", binding: main, role: "orchestrator", kind: "human_gate", humanGate: { gate_type: "input", prompt: "Edit request", input_schema: { type: "object" }, auto_resume: false, editable_paths: ["request.priority"] }, idempotencyKey: "state-edit-api-gate" });
  const runner = new AgentDagRunner({ turnHandler: resultHandler(["{\"ok\":true}"]) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const server = await startTestServer();
  try {
    const empty = await getJson(`${server.baseUrl}/api/agent-dags/${dag.dag_id}/state-edits`);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.items, []);
    const revision = getAgentDag("default", dag.dag_id)!.state_revision;
    const proposed = await postJson(`${server.baseUrl}/api/agent-dags/${dag.dag_id}/state-edits`, {
      node_id: gate.node.node_id,
      checkpoint_id: "checkpoint-api-1",
      changes: { "request.priority": "urgent" },
      reason: "Escalate for release.",
      expected_state_revision: revision,
      resume_strategy: "none",
    });
    assert.equal(proposed.status, 201, JSON.stringify(proposed.body));
    const editId = proposed.body.edit.edit_id as string;
    const listed = await getJson(`${server.baseUrl}/api/agent-dags/${dag.dag_id}/state-edits`);
    assert.equal(listed.body.items[0].edit_id, editId);
    const applied = await postJson(`${server.baseUrl}/api/agent-dags/${dag.dag_id}/state-edits/${editId}/apply`, {});
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.edit.status, "applied");
    assert.equal(applied.body.resume_started, false);

    const stale = await postJson(`${server.baseUrl}/api/agent-dags/${dag.dag_id}/state-edits`, {
      node_id: gate.node.node_id,
      changes: { "request.priority": "low" },
      reason: "Stale revision must be rejected.",
      expected_state_revision: revision,
      resume_strategy: "none",
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "agent_dag_state_revision_conflict");

    const fork = await postJson(`${server.baseUrl}/api/agent-dags/${dag.dag_id}/fork`, {
      checkpoint_id: "checkpoint-api-1",
      state: { request: { priority: "forked" } },
      idempotency_key: "api-fork-1",
    });
    assert.equal(fork.status, 201, JSON.stringify(fork.body));
    assert.equal(fork.body.fork.parent_dag_id, dag.dag_id);
    const repeatedFork = await postJson(`${server.baseUrl}/api/agent-dags/${dag.dag_id}/fork`, { idempotency_key: "api-fork-1" });
    assert.equal(repeatedFork.status, 201);
    assert.equal(repeatedFork.body.fork.dag_id, fork.body.fork.dag_id);
  } finally {
    await server.close();
  }
});
