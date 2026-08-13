import assert from "node:assert/strict";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { appendAgentDagRouteDecision, listAgentDagEvents, listLatestAgentDagRouteEvents } from "../src/agent-dag-event-store.js";
import { getAgentDagEvidenceStoragePath } from "../src/agent-dag-evidence-store.js";
import { getNodeExecutionEvidenceView } from "../src/agent-dag-evidence-view.js";
import { addAgentDagTask, createAgentDag, getAgentDag, listAgentDagGates, resolveAgentDagGate, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { compileDagProposalToAgentDag, dagDefinitionFromWorkflowTemplate } from "../src/orchestration-protocol.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { getJsonStorageBackend } from "../src/storage-backend.js";
import { createDagPatch } from "../src/dag-patch-store.js";
import type { AgentDagRouteDecision, DagProposalRecord, WorkflowTemplateRecord } from "../src/types.js";
import { resetTestRoot, seedAgentProfile, startTestServer } from "./helpers.js";

function configureRoutingAgents() {
  const connection = upsertProviderConnection({
    connection_id: "routing-provider",
    name: "Routing Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["routing-model"],
    default_model: "routing-model",
    api_key: "routing-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "routing-model" });
  seedAgentProfile({ profile_id: "routing-main", name: "Routing Main", provider_connection_id: connection.connection_id, allowed_tools: ["dag_status"] });
  upsertAgentDefinition({
    agentId: "routing-worker",
    name: "Routing Worker",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "routing-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return {
    main: createAgentBindingSnapshot({ agentId: "routing-main" }),
    worker: createAgentBindingSnapshot({ agentId: "routing-worker" }),
  };
}

function proposalFor(definition: ReturnType<typeof dagDefinitionFromWorkflowTemplate>, sessionId: string, orchestratorAgentId: string): DagProposalRecord {
  const timestamp = new Date().toISOString();
  return {
    protocol_version: 1,
    proposal_id: `proposal-${definition.definition_id}`,
    mission_id: `mission-${definition.definition_id}`,
    session_id: sessionId,
    orchestrator_agent_id: orchestratorAgentId,
    source_message_id: null,
    source_revision: null,
    source_option: null,
    status: "confirmed",
    title: definition.title,
    summary: definition.objective,
    mission_spec_contract: null,
    planner_context: { provider_id: null, model: null, orchestrator_agent_id: orchestratorAgentId, system_prompt_summary: null, fallback_used: false, fallback_reason: null },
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

test("Workflow ports and conditions survive compilation and route only the selected branch", async () => {
  resetTestRoot();
  const { main } = configureRoutingAgents();
  const timestamp = new Date().toISOString();
  const template: WorkflowTemplateRecord = {
    template_id: "routing-template",
    version: 1,
    name: "Explicit branch",
    status: "published",
    description: "Route a deterministic condition.",
    workspace_scope: "default",
    input_schema: {},
    policy: { max_parallel_nodes: 2, default_timeout_seconds: 300, budget_policy: {}, approval_policy: {} },
    agent_profile_bindings: {},
    nodes: [
      { id: "decision", name: "Decide", type: "condition", agent_profile: null, allowed_skills: [], config: { condition: { path: "approved", operator: "truthy" } }, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 60, parallelism: 1, approval_kind: null, human_input_schema: null },
      { id: "approved", name: "Approved branch", type: "agent_task", agent_id: "routing-worker", agent_profile: null, allowed_skills: [], config: {}, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 60, parallelism: 1, approval_kind: null, human_input_schema: null },
      { id: "rejected", name: "Rejected branch", type: "agent_task", agent_id: "routing-worker", agent_profile: null, allowed_skills: [], config: {}, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 60, parallelism: 1, approval_kind: null, human_input_schema: null },
    ],
    edges: [
      { from: "decision", from_port: "true", to: "approved", to_port: "input", condition: { kind: "always" }, label: "yes" },
      { from: "decision", from_port: "false", to: "rejected", to_port: "input", condition: { kind: "always" }, label: "no" },
    ],
    metadata: { initial_state: { approved: true } },
    created_at: timestamp,
    updated_at: timestamp,
    published_at: timestamp,
  };
  const definition = dagDefinitionFromWorkflowTemplate({ template });
  assert.deepEqual(definition.edges.map((edge) => [edge.from_port, edge.to_port, edge.label]), [["true", "input", "yes"], ["false", "input", "no"]]);
  const session = createSession({ title: "Explicit branch", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = compileDagProposalToAgentDag({ workspaceId: "default", proposal: proposalFor(definition, session.session_id, main.agent_id), orchestratorBinding: main, createdBy: "test" });
  assert.deepEqual(dag.edges.map((edge) => edge.from_port), ["true", "false"]);
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"handled":true}' } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const completed = getAgentDag("default", dag.dag_id)!;
  assert.equal(calls, 1);
  assert.equal(completed.nodes.find((node) => node.metadata.definition_node_id === "approved")?.status, "completed");
  assert.equal(completed.nodes.find((node) => node.metadata.definition_node_id === "rejected")?.status, "skipped");
  const allEvents = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id });
  const conditionNodeId = completed.nodes.find((node) => node.metadata.definition_node_id === "decision")!.node_id;
  const approvedNodeId = completed.nodes.find((node) => node.metadata.definition_node_id === "approved")!.node_id;
  assert.ok(allEvents.some((event) => event.node_id === conditionNodeId && event.type === "node.completed"));
  assert.ok(allEvents.some((event) => event.node_id === approvedNodeId && event.type === "node.output.captured"));
  const events = allEvents
    .filter((event) => event.type === "route.evaluated") as import("../src/types.js").AgentDagEventRecord<AgentDagRouteDecision>[];
  assert.equal(events.length, 1);
  assert.equal(events[0]?.payload.source_port, "true");
  assert.equal(events[0]?.payload.selected_edge_ids.length, 1);
  assert.equal((await new AgentDagRunner({ turnHandler: async () => { throw new Error("terminal DAG must not execute"); } }).run({ workspaceId: "default", dagId: dag.dag_id })).terminal, true);
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.type === "route.evaluated").length, 1);
});

test("an exhausted failure can continue through one explicit failure route", async () => {
  resetTestRoot();
  const { main, worker } = configureRoutingAgents();
  const session = createSession({ title: "Failure route", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "failure-route", title: "Failure route", objective: "Recover explicitly", orchestratorBinding: main, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "Unstable", objective: "Fail once", binding: worker, retryPolicy: { max_attempts: 1, backoff_seconds: 0 }, idempotencyKey: "unstable" });
  const recovery = addAgentDagTask({ dag, name: "Recover", objective: "Recover the failure", binding: worker, dependsOn: [source.node.node_id], idempotencyKey: "recover" });
  dag.edges = [{ edge_id: "on-failure", from_node_id: source.node.node_id, from_port: "failure", to_node_id: recovery.node.node_id, to_port: "input", condition: { kind: "on_failure" }, label: "recover", priority: 0, metadata: {} }];
  saveAgentDag(dag);
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    if (child.metadata.agent_task_id === source.task.task_id) throw Object.assign(new Error("synthetic failure"), { code: "synthetic_transient" });
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"recovered":true}' } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const completed = getAgentDag("default", dag.dag_id)!;
  assert.equal(completed.nodes.find((node) => node.node_id === source.node.node_id)?.status, "failed");
  assert.equal(completed.nodes.find((node) => node.node_id === source.node.node_id)?.metadata.failure_routed, true);
  assert.equal(completed.nodes.find((node) => node.node_id === recovery.node.node_id)?.status, "completed");
  const routeEvents = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.type === "route.evaluated") as import("../src/types.js").AgentDagEventRecord<AgentDagRouteDecision>[];
  assert.equal(routeEvents[0]?.payload.reason, "route_selected");
});

test("delegated retries receive authoritative runtime capabilities without replaying prior Agent prose", async () => {
  resetTestRoot();
  const { main, worker } = configureRoutingAgents();
  const allowedTools = ["workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations", "workspace_run_command"];
  const parent = {
    ...main,
    tool_policy: { ...main.tool_policy, allowed_tools: allowedTools },
    workspace_policy: { ...main.workspace_policy, write: true },
  };
  const writableWorker = {
    ...worker,
    tool_policy: { ...worker.tool_policy, allowed_tools: allowedTools },
    workspace_policy: { ...worker.workspace_policy, write: true },
  };
  const session = createSession({ title: "Capability retry", provider_connection_id: parent.provider_connection_id, model: parent.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "capability-retry", title: "Capability retry", objective: "Use live workspace capabilities", orchestratorBinding: parent, createdBy: "test" });
  addAgentDagTask({
    dag,
    name: "Capability-aware worker",
    objective: "Inspect and update the Workspace.",
    binding: writableWorker,
    allowedTools,
    context: {
      completion_feedback: {
        attempt: 1,
        max_attempts: 2,
        issues: ["Missing verification evidence."],
        missing_artifacts: ["README.md"],
        previous_output: { text: "There are no Workspace endpoints available to me." },
      },
    },
    idempotencyKey: "capability-aware-worker",
  });
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    assert.deepEqual([...(input.allowedToolNames || [])], allowedTools);
    const content = input.content || "";
    assert.match(content, /Runtime capabilities \(authoritative for this execution attempt\)/u);
    assert.match(content, /workspace_apply_operations/u);
    assert.match(content, /Workspace write access: enabled/u);
    assert.match(content, /Missing verification evidence/u);
    assert.doesNotMatch(content, /There are no Workspace endpoints available/u);
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Workspace verification completed." } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
});

test("latest route indexes remain correct beyond the public 1000-event page", () => {
  resetTestRoot();
  for (let generation = 1; generation <= 1_005; generation += 1) {
    appendAgentDagRouteDecision({
      workspaceId: "default",
      dagId: "large-route-dag",
      idempotencyKey: `route:source:${generation}:completed`,
      decision: {
        source_node_id: "source",
        source_status: "completed",
        source_execution_generation: generation,
        source_port: "success",
        state_revision: generation,
        candidates: [],
        selected_edge_ids: [],
        reason: "no_matching_edge",
      },
    });
  }
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: "large-route-dag", limit: 1_000 }).length, 1_000);
  const latest = listLatestAgentDagRouteEvents({ workspaceId: "default", dagId: "large-route-dag" });
  assert.equal(latest.length, 1);
  assert.equal(latest[0]?.sequence, 1_005);
  assert.equal(latest[0]?.payload.source_execution_generation, 1_005);
});

test("DAG evidence freezes redacted large I/O and rejects a corrupted external payload", async () => {
  resetTestRoot();
  const { main, worker } = configureRoutingAgents();
  const session = createSession({ title: "Evidence capture", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "evidence-capture",
    title: "Evidence capture",
    objective: "Freeze node I/O",
    orchestratorBinding: main,
    initialState: { payload: { api_key: "sk-super-secret-value-123456", text: "x".repeat(40_000) } },
    createdBy: "test",
  });
  const workerNode = addAgentDagTask({
    dag,
    name: "Large worker",
    objective: "Return a large report",
    binding: worker,
    stateInput: { payload: "payload" },
    idempotencyKey: "large-worker",
  });
  const largeReport = "y".repeat(40_000);
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: JSON.stringify({ report: largeReport }) } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const events = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id });
  assert.deepEqual(events.map((event) => event.sequence), events.map((_event, index) => index + 1));
  const nodeEvents = events.filter((event) => event.node_id === workerNode.node.node_id);
  assert.ok(nodeEvents.findIndex((event) => event.type === "node.input.captured") < nodeEvents.findIndex((event) => event.type === "node.started"));
  assert.ok(nodeEvents.findIndex((event) => event.type === "node.output.captured") < nodeEvents.findIndex((event) => event.type === "node.completed"));
  assert.equal(events.at(-1)?.type, "run.completed");
  assert.doesNotMatch(JSON.stringify(events), /super-secret-value/u);

  const view = getNodeExecutionEvidenceView({ workspaceId: "default", dagId: dag.dag_id, nodeId: workerNode.node.node_id })!;
  assert.equal(view.input.capture_status, "externalized");
  assert.equal(view.input.redaction_status, "redacted");
  assert.equal(((view.input.inline_value as any).state_input.payload.api_key), "[REDACTED]");
  assert.equal(view.output.capture_status, "externalized");
  assert.equal(((view.output.inline_value as any).output.report).length, 40_000);
  assert.equal(view.attempts.length, 1);
  assert.ok(view.agent_events.some((event) => event.type === "agent.completed"));
  assert.equal(view.attempt_evidence.length, 1);
  assert.equal(view.attempt_evidence[0]?.input.capture_status, "externalized");
  assert.equal(view.attempt_evidence[0]?.output.capture_status, "externalized");
  assert.ok(view.attempt_evidence[0]?.orchestration_event_id);
  assert.ok(view.agent_events.every((event) => event.orchestration_event_id === view.attempt_evidence[0]?.orchestration_event_id));
  assert.equal(getSession(view.child_session_id!)?.metadata.orchestration_event_id, view.attempt_evidence[0]?.orchestration_event_id);

  const target = getAgentDagEvidenceStoragePath(dag.dag_id, view.output.content_digest!);
  const storage = getJsonStorageBackend();
  const stored = storage.readJson<Record<string, unknown>>(target);
  storage.writeJson(target, { ...stored, serialized_value: JSON.stringify({ tampered: true }) });
  const corrupted = getNodeExecutionEvidenceView({ workspaceId: "default", dagId: dag.dag_id, nodeId: workerNode.node.node_id })!;
  assert.equal(corrupted.output.capture_status, "corrupt");
  assert.equal(corrupted.output.inline_value, null);
});

test("DAG retries retain independent attempt evidence and parent event links", async () => {
  resetTestRoot();
  const { main, worker } = configureRoutingAgents();
  const session = createSession({ title: "Retry evidence", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "retry-evidence", title: "Retry evidence", objective: "Retry once", orchestratorBinding: main, createdBy: "test" });
  const node = addAgentDagTask({ dag, name: "Retry worker", objective: "Fail then succeed", binding: worker, retryPolicy: { max_attempts: 2, backoff_seconds: 0 }, idempotencyKey: "retry-worker" });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error("temporary provider failure"), { code: "provider_transport_failed" });
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"recovered":true}' } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(calls, 2);
  const events = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.node_id === node.node.node_id);
  assert.equal(events.filter((event) => event.type === "node.failed").length, 1);
  assert.equal(events.filter((event) => event.type === "node.completed").length, 1);
  const view = getNodeExecutionEvidenceView({ workspaceId: "default", dagId: dag.dag_id, nodeId: node.node.node_id })!;
  assert.deepEqual(view.attempt_evidence.map((attempt) => attempt.execution_generation), [1, 2]);
  assert.equal(view.attempt_evidence[0]?.input.capture_status, "captured");
  assert.equal(view.attempt_evidence[0]?.output.capture_status, "captured");
  assert.equal((view.attempt_evidence[0]?.output.inline_value as any).error_code, "provider_transport_failed");
  assert.equal((view.attempt_evidence[1]?.output.inline_value as any).output.recovered, true);
  assert.equal(new Set(view.attempt_evidence.map((attempt) => attempt.orchestration_event_id)).size, 2);
  assert.ok(view.agent_events.every((event) => view.attempt_evidence.some((attempt) => attempt.orchestration_event_id === event.orchestration_event_id)));
});

test("DAG event and node evidence APIs expose resumable parent-level evidence", async () => {
  resetTestRoot();
  const { main, worker } = configureRoutingAgents();
  const session = createSession({ title: "Evidence API", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "evidence-api", title: "Evidence API", objective: "Expose evidence", orchestratorBinding: main, createdBy: "test" });
  const node = addAgentDagTask({ dag, name: "Worker", objective: "Return evidence", binding: worker, idempotencyKey: "api-worker" });
  const beforeRun = getNodeExecutionEvidenceView({ workspaceId: "default", dagId: dag.dag_id, nodeId: node.node.node_id })!;
  assert.equal(beforeRun.input.capture_status, "not_captured");
  assert.equal(beforeRun.output.capture_status, "not_captured");
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"ok":true}' } }) };
  } });
  await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const server = await startTestServer();
  try {
    const pageResponse = await fetch(`${server.baseUrl}/api/agent-dags/${dag.dag_id}/events?after_sequence=1&limit=2`);
    assert.equal(pageResponse.status, 200);
    const page = await pageResponse.json() as { items: Array<{ sequence: number }>; next_after_sequence: number; has_more: boolean };
    assert.deepEqual(page.items.map((event) => event.sequence), [2, 3]);
    assert.equal(page.next_after_sequence, 3);
    assert.equal(page.has_more, true);
    const controller = new AbortController();
    const streamResponse = await fetch(
      `${server.baseUrl}/api/agent-dags/${dag.dag_id}/events/stream?after_sequence=1`,
      { headers: { "last-event-id": "2" }, signal: controller.signal },
    );
    assert.equal(streamResponse.status, 200);
    const reader = streamResponse.body!.getReader();
    const chunk = await reader.read();
    const streamText = new TextDecoder().decode(chunk.value);
    assert.match(streamText, /id: 3\nevent: orchestration\.event\n/u);
    assert.doesNotMatch(streamText, /id: [12]\n/u);
    controller.abort();
    await reader.cancel().catch(() => undefined);
    const evidenceResponse = await fetch(`${server.baseUrl}/api/agent-dags/${dag.dag_id}/nodes/${node.node.node_id}/evidence`);
    assert.equal(evidenceResponse.status, 200);
    const evidence = await evidenceResponse.json() as { input: { capture_status: string }; output: { capture_status: string }; orchestration_events: unknown[]; agent_events: unknown[] };
    assert.equal(evidence.input.capture_status, "captured");
    assert.equal(evidence.output.capture_status, "captured");
    assert.ok(evidence.orchestration_events.length >= 4);
    assert.ok(evidence.agent_events.length >= 3);
  } finally {
    await server.close();
  }
});

test("confirmed runtime patches are recorded on the AgentDag timeline", async () => {
  resetTestRoot();
  const { main } = configureRoutingAgents();
  const session = createSession({ title: "Runtime patch evidence", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "runtime-patch-evidence", title: "Runtime patch evidence", objective: "Record a patch", orchestratorBinding: main, createdBy: "test" });
  const patch = createDagPatch({
    sessionId: session.session_id,
    runId: dag.dag_id,
    interventionId: null,
    requestedBy: "test",
    status: "needs_confirmation",
    reason: "Add operator guidance",
    summary: "Record guidance",
    operations: [{ op: "record_guidance", value: "Continue with the validated contract.", reason: "Operator guidance", supported: true }],
    requiresConfirmation: true,
    applySupported: true,
    unsupportedReason: null,
    metadata: { agent_dag_id: dag.dag_id },
  });
  const server = await startTestServer();
  try {
    const response = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}/patches/${patch.patch_id}/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(response.status, 200);
    const events = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.type === "runtime.patch.applied");
    assert.equal(events.length, 1);
    assert.equal((events[0]?.payload as any).patch_id, patch.patch_id);
    assert.deepEqual((events[0]?.payload as any).operation_types, ["record_guidance"]);
  } finally {
    await server.close();
  }
});

test("rejected Human Gates persist failure evidence once across resume", async () => {
  resetTestRoot();
  const { main } = configureRoutingAgents();
  const session = createSession({ title: "Rejected gate evidence", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "rejected-gate-evidence", title: "Rejected gate evidence", objective: "Reject a release", orchestratorBinding: main, createdBy: "test" });
  const gateNode = addAgentDagTask({
    dag,
    name: "Approve release",
    objective: "Approve release",
    binding: main,
    kind: "human_gate",
    humanGate: { gate_type: "approval", prompt: "Approve release?", input_schema: {}, auto_resume: true },
    idempotencyKey: "rejected-release-gate",
  });
  const runner = new AgentDagRunner({ turnHandler: async () => { throw new Error("Human Gate must not invoke a model."); } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const gate = listAgentDagGates("default", dag.dag_id)[0]!;
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: false, response: { reason: "release blocked" }, resolvedBy: "test" });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  const view = getNodeExecutionEvidenceView({ workspaceId: "default", dagId: dag.dag_id, nodeId: gateNode.node.node_id })!;
  assert.equal(view.output.capture_status, "captured");
  assert.deepEqual(view.output.inline_value, { reason: "release blocked", approved: false, error_code: "human_gate_rejected" });
  assert.equal(view.orchestration_events.filter((event) => event.type === "node.failed").length, 1);
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).terminal, true);
  assert.equal(getNodeExecutionEvidenceView({ workspaceId: "default", dagId: dag.dag_id, nodeId: gateNode.node.node_id })!.orchestration_events.filter((event) => event.type === "node.failed").length, 1);
});
