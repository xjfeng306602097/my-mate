import assert from "node:assert/strict";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { getNodeExecutionEvidenceView } from "../src/agent-dag-evidence-view.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, listAgentDagGates, listAgentResults, resolveAgentDagGate, saveAgentDag, saveAgentResult } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { createConversationAction } from "../src/conversation-action-store.js";
import { executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import { getDagProposal } from "../src/dag-proposal-store.js";
import { normalizeDagDefinition } from "../src/orchestration-protocol.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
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

function createLoopFixture(overrides: Partial<AgentDagLoopConfig> = {}) {
  resetTestRoot();
  const { main, worker } = configureLoopAgents();
  const session = createSession({ title: "Controlled loop", provider_connection_id: main.provider_connection_id, model: main.model });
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

test("controlled loop can accept the last partial result without another model call", async () => {
  const { dag, node, worker } = createLoopFixture({ max_iterations: 1 });
  const downstream = addAgentDagTask({
    dag,
    name: "Consume partial result",
    objective: "Consume the accepted partial result and finish.",
    binding: worker,
    dependsOn: [node.node_id],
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
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(calls, 2);
  assert.ok(sourceResult);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((candidate) => candidate.node_id === node.node_id)?.metadata.completed_result_id, sourceResult.result_id);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((candidate) => candidate.node_id === downstream.node_id)?.status, "completed");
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
    const runner = new AgentDagRunner({ turnHandler: resultHandler(['{"ready":false}', '{"ready":false}']) });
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
