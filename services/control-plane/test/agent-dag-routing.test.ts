import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import { appendAgentDagRouteDecision, listAgentDagEvents, listLatestAgentDagRouteEvents } from "../src/agent-dag-event-store.js";
import { getAgentDagEvidenceStoragePath } from "../src/agent-dag-evidence-store.js";
import { getNodeExecutionEvidenceView } from "../src/agent-dag-evidence-view.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentDagRetryPlan, getAgentTask, listAgentDagGates, listAgentResults, resolveAgentDagGate, retryAgentDag, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { compileDagProposalToAgentDag, dagDefinitionFromWorkflowTemplate, normalizeDagDefinition } from "../src/orchestration-protocol.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "../src/relational/workflow/primary-store.js";
import { getAgentDagLease, releaseAgentDagLease } from "../src/agent-dag-lease-store.js";
import { createDagPatch } from "../src/dag-patch-store.js";
import type { AgentDagRouteDecision, DagProposalRecord, WorkflowTemplateRecord } from "../src/types.js";
import { resetTestRoot, seedAgentProfile, startTestServer, TEST_ROOT } from "./helpers.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";

test("ordinary dependency edges cannot mistake report fields for undeclared route ports", () => {
  const definition = { schema_version: 1, objective: "Generate and analyze evidence", nodes: [
    { node_id: "A", name: "A", kind: "agent_task", objective: "Generate cases", output_contract: { type: "object", properties: { cases: { type: "string" } } } },
    { node_id: "B", name: "B", kind: "agent_task", objective: "Analyze cases" },
  ], edges: [{ edge_id: "A-B", from_node_id: "A", to_node_id: "B", from_port: "cases" }] };
  const normalize = (value: unknown) => normalizeDagDefinition(value as Parameters<typeof normalizeDagDefinition>[0], { allowUnassignedAgentSelectors: true });
  assert.throws(() => normalize(definition), (error: unknown) => (error as { code?: string }).code === "dag_definition_route_port_invalid");
  assert.equal(normalize({ ...definition, edges: [{ ...definition.edges[0], from_port: "success" }] }).edges[0].from_port, "success");
  const routed = { ...definition, nodes: [{ ...definition.nodes[0], output_contract: { type: "object", properties: { route: { type: "string", enum: ["cases", "other"] } } } }, definition.nodes[1]] };
  assert.equal(normalize(routed).edges[0].from_port, "cases");
});

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object.");
  return value as Record<string, unknown>;
}

function configureRoutingAgents(relationalFixture = false) {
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
  if (relationalFixture) upsertAgentDefinition({
    agentId: "routing-main", name: "Routing Main", createdBy: "test",
    version: {
      role: "orchestrator", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "routing-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["dag_status"], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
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

for (const backend of ["file-json", "relational_primary"] as const) {
  test(`explicit routes wait for both revised branches before synthesis (${backend})`, { timeout: 30_000 }, async () => {
    resetTestRoot();
    if (backend === "relational_primary") {
      process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
      process.env.MY_MATE_SQLITE_PATH = path.join(process.env.MY_MATE_DATA_DIR!, "_storage", "control-plane.sqlite3");
      process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
      setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    }
    const { main, worker } = configureRoutingAgents(backend === "relational_primary");
    upsertAgentDefinition({
      agentId: "routing-reviewer", name: "Routing Reviewer", createdBy: "test",
      version: {
        role: "reviewer", model_policy: { deployment_id: null, provider_connection_id: worker.provider_connection_id, model: worker.model, allow_runtime_override: false },
        tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 },
        workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      },
    });
    const reviewer = createAgentBindingSnapshot({ agentId: "routing-reviewer" });
    const session = createSession({ title: "Explicit route rework", provider_connection_id: main.provider_connection_id, model: main.model });
    const dag = createAgentDag({
      workspaceId: "default", sessionId: session.session_id, idempotencyKey: "explicit-route-rework", title: "Explicit route rework",
      objective: "Revise both branches before synthesizing", orchestratorBinding: main, createdBy: "test",
      policy: { require_reviewer: true, max_concurrency: 2, max_total_agent_runs: 12 },
    });
    const branchA = addAgentDagTask({ dag, name: "A", objective: "Return branch A", binding: worker, idempotencyKey: "route-rework-a" });
    const branchB = addAgentDagTask({ dag, name: "B", objective: "Return branch B", binding: worker, idempotencyKey: "route-rework-b" });
    const synthesis = addAgentDagTask({ dag, name: "Synthesis", objective: "Combine both current results", binding: worker, purpose: "synthesis", requiresUpstreamEvidence: true, dependsOn: [branchA.node.node_id, branchB.node.node_id], joinPolicy: "all", idempotencyKey: "route-rework-synthesis" });
    const review = addAgentDagTask({ dag, name: "Review", objective: "Reject once then accept", binding: reviewer, role: "reviewer", dependsOn: [synthesis.node.node_id], context: { review_task_id: synthesis.task.task_id }, idempotencyKey: "route-rework-review" });
    review.node.metadata = { ...review.node.metadata, max_auto_rework_rounds: 1 };
    const end = addAgentDagTask({ dag, name: "End", objective: "Deliver accepted result", binding: main, kind: "end", dependsOn: [review.node.node_id], idempotencyKey: "route-rework-end" });
    dag.edges = [
      [branchA.node.node_id, synthesis.node.node_id],
      [branchB.node.node_id, synthesis.node.node_id],
      [synthesis.node.node_id, review.node.node_id],
      [review.node.node_id, end.node.node_id],
    ].map(([from, to], index) => ({ edge_id: `route-rework-${index}`, from_node_id: from!, from_port: "success", to_node_id: to!, to_port: "input", condition: null, label: null, priority: index, metadata: {} }));
    saveAgentDag(dag);
    if (backend === "relational_primary") {
      const cutover = runRelationalCutover({
        databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir: process.env.MY_MATE_DATA_DIR!, domains: ["workflow-runtime"],
        targetPhase: "relational_primary", updatedBy: "explicit-route-rework-test",
        runtimeCapabilities: { "workflow-runtime": { reader: true, writer: true, isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }), evidence: "explicit route rework regression" } },
      });
      assert.equal(cutover.domains[0]?.phase, "relational_primary");
    }
    const calls = new Map<string, number>();
    let revisedInput: string | null = null;
    const runner = new AgentDagRunner({ turnHandler: async (input) => {
      const child = getSession(input.sessionId)!;
      const taskId = String(child.metadata.agent_task_id);
      const attempt = (calls.get(taskId) || 0) + 1;
      calls.set(taskId, attempt);
      // Give A time to settle while B's revision remains in flight. Old routes
      // must not admit synthesis into the newly free execution slot.
      if (taskId === branchB.task.task_id && attempt === 2) await new Promise((resolve) => setTimeout(resolve, 50));
      if (taskId === synthesis.task.task_id) {
        for (const branch of [branchA, branchB]) {
          assert.equal(getAgentTask("default", branch.task.task_id)?.status, "completed", "Synthesis must wait for both branches in this attempt");
          assert.equal(listAgentResults(branch.task.task_id).at(-1)?.output.version, attempt, "Synthesis must not consume an earlier branch result");
        }
        if (attempt === 2) revisedInput = String(input.content);
      }
      const text = taskId === review.task.task_id
        ? JSON.stringify({ verdict: attempt === 1 ? "rejected" : "accepted", criteria: [{ name: "revision", passed: attempt > 1, detail: "Check both branches" }], issues: attempt === 1 ? ["revise both branches"] : [], required_revisions: attempt === 1 ? ["Produce a new version of A and B"] : [] })
        : JSON.stringify({ version: attempt, branch: taskId });
      return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
    } });
    assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed", JSON.stringify(listAgentDagGates("default", dag.dag_id)));
    for (const entry of [branchA, branchB, synthesis, review]) assert.equal(calls.get(entry.task.task_id), 2);
    assert.match(revisedInput || "", /"version":2/u);
    assert.doesNotMatch(revisedInput || "", /"version":1/u);
    const completed = getAgentDag("default", dag.dag_id)!;
    assert.ok(completed.nodes.every((node) => node.status === "completed" && getAgentTask("default", node.task_id)?.status === node.status));
    const events = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }) as import("../src/types.js").AgentDagEventRecord<{ execution_generation?: number; accepted?: boolean }>[];
    const revisedSynthesis = events.find((event) => event.node_id === synthesis.node.node_id && event.type === "node.started" && event.payload.execution_generation === 2)!;
    for (const branch of [branchA, branchB]) {
      const revisedCompletion = events.find((event) => event.node_id === branch.node.node_id && event.type === "node.completed" && event.payload.execution_generation === 2)!;
      assert.ok(revisedCompletion.sequence < revisedSynthesis.sequence);
    }
    assert.equal(events.filter((event) => event.type === "node.waiting_human" && event.payload.accepted === false).length, 1);
    assert.equal(events.filter((event) => ["run.completed", "run.failed", "run.cancelled"].includes(event.type)).length, 1);
    assert.ok(events.some((event) => event.type === "run.completed"));
  });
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
  assert.deepEqual(
    dag.nodes.map((node) => [node.definition_node_id, node.definition_node_kind]),
    [["decision", "condition"], ["approved", "agent_task"], ["rejected", "agent_task"]],
  );
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"handled":true}' } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const completed = getAgentDag("default", dag.dag_id)!;
  assert.equal(calls, 1);
  assert.equal(completed.nodes.find((node) => node.definition_node_id === "approved")?.status, "completed");
  assert.equal(completed.nodes.find((node) => node.definition_node_id === "rejected")?.status, "skipped");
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

test("newly ready descendants start before an unrelated slow sibling completes", { timeout: 20_000 }, async () => {
  resetTestRoot();
  const { main, worker } = configureRoutingAgents();
  const session = createSession({ title: "Dynamic frontier", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "dynamic-frontier", title: "Dynamic frontier", objective: "Process dependencies as they become ready.", orchestratorBinding: main, policy: { max_concurrency: 2 }, createdBy: "test" });
  const fast = addAgentDagTask({ dag, name: "Fast", objective: "Finish the fast result.", binding: worker, idempotencyKey: "frontier-fast" });
  addAgentDagTask({ dag, name: "Slow", objective: "Finish the slow result.", binding: worker, idempotencyKey: "frontier-slow" });
  addAgentDagTask({ dag, name: "Child", objective: "Use the fast result.", binding: worker, dependsOn: [fast.node.node_id], idempotencyKey: "frontier-child" });
  addAgentDagTask({ dag, name: "Filtered", objective: "Do not execute.", binding: worker, dependsOn: [fast.node.node_id], condition: { path: "run_filtered", operator: "truthy" }, idempotencyKey: "frontier-filtered" });
  let releaseSlow!: () => void;
  const slowReady = new Promise<void>((resolve) => { releaseSlow = resolve; });
  let slowFinished = false;
  let childBeforeSlow = false;
  const fallback = setTimeout(releaseSlow, 10_000);
  const calls: string[] = [];
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const task = getAgentTask("default", String(child.metadata?.agent_task_id))!;
    calls.push(task.title);
    if (task.title === "Slow") { await slowReady; slowFinished = true; }
    if (task.title === "Child") { childBeforeSlow = !slowFinished; releaseSlow(); }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: `Completed ${task.title}.` } }) };
  } });
  try {
    assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
    assert.equal(childBeforeSlow, true);
    assert.deepEqual(new Set(calls), new Set(["Fast", "Slow", "Child"]));
    assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.name === "Filtered")?.status, "skipped");
  } finally { clearTimeout(fallback); releaseSlow(); }
});

test("work-conserving scheduling never backfills beyond the DAG AgentRun budget", async () => {
  resetTestRoot();
  const { main, worker } = configureRoutingAgents();
  const session = createSession({ title: "AgentRun budget", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "agent-run-budget",
    title: "AgentRun budget",
    objective: "Run no more than one delegated task.",
    orchestratorBinding: main,
    policy: { max_concurrency: 1, max_total_agent_runs: 2 },
    createdBy: "test",
  });
  addAgentDagTask({ dag, name: "First", objective: "Finish first.", binding: worker, idempotencyKey: "budget-first" });
  addAgentDagTask({ dag, name: "Second", objective: "Finish second.", binding: worker, idempotencyKey: "budget-second" });
  // The creation guard requires enough capacity for the declared graph. Lower
  // the runtime policy afterwards to exercise the scheduler's reservation.
  dag.policy.max_total_agent_runs = 1;
  saveAgentDag(dag);

  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Task completed." } }) };
  } });

  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const persisted = getAgentDag("default", dag.dag_id)!;
  assert.equal(outcome.status, "waiting_human");
  assert.equal(calls, 1);
  assert.equal(persisted.budget_usage.agent_runs, 1);
  assert.equal(persisted.nodes.filter((node) => node.status === "completed").length, 1);
  assert.equal(persisted.nodes.filter((node) => node.status === "queued").length, 1);
});

for (const consumedRounds of [1, 4]) {
test(`the scheduler returns unused tool reservations before dispatching a dependent task (used=${consumedRounds})`, async () => {
  resetTestRoot();
  const { main, worker } = configureRoutingAgents();
  const session = createSession({ title: "Tool reservation refund", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "tool-reservation-refund",
    title: "Tool reservation refund", objective: "Keep remaining tool capacity available to dependent work.",
    orchestratorBinding: main, policy: { max_concurrency: 1, max_total_tool_rounds: 8 }, createdBy: "test" });
  const first = addAgentDagTask({ dag, name: "First", objective: "Complete initial work.", binding: worker,
    maxToolRounds: 4, idempotencyKey: "refund-first" });
  addAgentDagTask({ dag, name: "Dependent", objective: "Inspect first result.", binding: worker,
    maxToolRounds: 4, dependsOn: [first.node.node_id], idempotencyKey: "refund-dependent" });
  dag.policy.max_total_tool_rounds = 4;
  saveAgentDag(dag);
  const allocations: number[] = [];
  const runner = new AgentDagRunner({ turnHandler: async input => {
    allocations.push(input.maxToolRounds!);
    assert.ok(input.maxToolRounds! > 0, "Do not dispatch an execution task with zero allocated tool capacity");
    const child = getSession(input.sessionId)!;
    return { session: child, toolRoundsUsed: allocations.length === 1 ? consumedRounds : 1,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Work completed." } }) };
  } });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.deepEqual(allocations, consumedRounds === 1 ? [4, 3] : [4]);
  assert.equal(outcome.status, consumedRounds === 1 ? "completed" : "waiting_human");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes[0]?.status, "completed");
  if (consumedRounds === 4) {
    runner.resume({ workspaceId: "default", dagId: dag.dag_id, reason: "Explicit test-only budget extension",
      budgetExtension: { max_total_tool_rounds: 8 } });
    const deadline = Date.now() + 5_000;
    while (getAgentDag("default", dag.dag_id)?.status === "running" && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
    assert.deepEqual(allocations, [4, 4]);
    assert.equal(getAgentDag("default", dag.dag_id)?.policy.max_total_tool_rounds, 8);
  }
});
}

test("a pool rejection aborts and drains already-started sibling nodes before releasing the run", async () => {
  resetTestRoot();
  const { main, worker } = configureRoutingAgents();
  const session = createSession({ title: "Sibling cancellation", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "sibling-cancellation",
    title: "Sibling cancellation",
    objective: "Drain a failed parallel pool.",
    orchestratorBinding: main,
    policy: { max_concurrency: 2, max_total_agent_runs: 2 },
    createdBy: "test",
  });
  const failing = addAgentDagTask({ dag, name: "Failing", objective: "Fail immediately.", binding: worker, idempotencyKey: "sibling-failing" });
  const sibling = addAgentDagTask({ dag, name: "Sibling", objective: "Wait for cancellation.", binding: worker, idempotencyKey: "sibling-slow" });
  saveAgentDag(dag);

  let siblingAbortObserved = false;
  let siblingProviderSettled = false;
  let notifySiblingStarted!: () => void;
  const siblingStarted = new Promise<void>((resolve) => { notifySiblingStarted = resolve; });
  const runner = new AgentDagRunner({
    turnHandler: async (input) => {
      const taskId = getSession(input.sessionId)?.metadata?.agent_task_id;
      if (taskId === failing.task.task_id) {
        await siblingStarted;
        const lease = getAgentDagLease("default", dag.dag_id);
        if (lease) releaseAgentDagLease(lease);
        throw Object.assign(new Error("synthetic lease loss"), { code: "agent_dag_lease_lost" });
      }
      input.signal?.addEventListener("abort", () => { siblingAbortObserved = true; }, { once: true });
      notifySiblingStarted();
      await new Promise((resolve) => setTimeout(resolve, 100));
      siblingProviderSettled = true;
      return { session: getSession(input.sessionId)!, assistantMessage: createSessionMessage({ session_id: input.sessionId, role: "orchestrator", kind: "text", content: { text: "late sibling result" } }) };
    },
  });

  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.lease_lost, true);
  assert.equal(siblingAbortObserved, true);
  const afterRun = getAgentDag("default", dag.dag_id)!;
  assert.equal(afterRun.status, "waiting_human");
  assert.equal(afterRun.nodes.find((node) => node.node_id === failing.node.node_id)?.status, "blocked");
  assert.equal(afterRun.nodes.find((node) => node.node_id === sibling.node.node_id)?.status, "blocked");
  const receiptGates = listAgentDagGates("default", dag.dag_id).filter((gate) => gate.category === "dispatch_receipt" && gate.status === "pending");
  assert.deepEqual(new Set(receiptGates.map((gate) => gate.node_id)), new Set([failing.node.node_id, sibling.node.node_id]));
  assert.equal(getAgentDagRetryPlan("default", dag.dag_id).reason_code, "agent_dag_dispatch_receipt_pending");
  const eventsAfterRun = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).length;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(siblingProviderSettled, true);
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).length, eventsAfterRun);
});

test("a retried skipped End node settles after the final AgentRun budget is consumed", async () => {
  resetTestRoot();
  const { main, worker } = configureRoutingAgents();
  const session = createSession({ title: "Retry End control", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({
    workspaceId: "default", sessionId: session.session_id, idempotencyKey: "retry-end-control", title: "Retry End control",
    objective: "Finish the control node after retry.", orchestratorBinding: main,
    policy: { max_total_agent_runs: 2, max_concurrency: 1 }, createdBy: "test",
  });
  const workerNode = addAgentDagTask({ dag, name: "Retry worker", objective: "Fail once, then complete.", binding: worker, retryPolicy: { max_attempts: 1, backoff_seconds: 0 }, idempotencyKey: "retry-end-worker" });
  const endNode = addAgentDagTask({ dag, name: "End", objective: "Close the workflow.", binding: main, kind: "end", dependsOn: [workerNode.node.node_id], idempotencyKey: "retry-end-node" });
  saveAgentDag(dag);
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error("first attempt failed"), { code: "synthetic_failure" });
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Retry completed." } }) };
  } });

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === endNode.node.node_id)?.status, "skipped");
  retryAgentDag("default", dag.dag_id, "retry the failed worker");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === endNode.node.node_id)?.status, "queued");

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const completed = getAgentDag("default", dag.dag_id)!;
  assert.equal(calls, 2);
  assert.equal(completed.budget_usage.agent_runs, 2);
  assert.equal(completed.nodes.find((node) => node.node_id === endNode.node.node_id)?.status, "completed");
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

test("Provider configuration failures create a categorized Gate and resume the same node after approval", async () => {
  resetTestRoot();
  const { main, worker } = configureRoutingAgents();
  const session = createSession({ title: "Provider recovery", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "provider-recovery", title: "Provider recovery", objective: "Recover Provider setup", orchestratorBinding: main, createdBy: "test" });
  const task = addAgentDagTask({ dag, name: "Provider task", objective: "Produce the result", binding: worker, idempotencyKey: "provider-task" });
  saveAgentDag(dag);

  const blockedRunner = new AgentDagRunner({ turnHandler: async () => {
    throw Object.assign(new Error("Provider model is not ready."), { code: "agent_model_unavailable" });
  } });
  assert.equal((await blockedRunner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const blocked = getAgentDag("default", dag.dag_id)!;
  const gate = listAgentDagGates("default", dag.dag_id).find((item) => item.node_id === task.node.node_id);
  assert.equal(blocked.nodes.find((node) => node.node_id === task.node.node_id)?.status, "blocked");
  assert.equal(gate?.category, "provider_configuration");
  assert.match(gate?.prompt || "", /Provider or model configuration/u);

  resolveAgentDagGate({ workspaceId: "default", gateId: gate!.gate_id, approved: true, response: { configured: true }, resolvedBy: "test" });
  const resumedRunner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Provider recovery completed." } }) };
  } });
  assert.equal((await resumedRunner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === task.node.node_id)?.status, "completed");
});

test("Human Gate input is validated and an unmatched explicit route cannot produce a false completed DAG", async () => {
  resetTestRoot();
  const { main, worker } = configureRoutingAgents();
  const session = createSession({ title: "Invalid Human Gate route", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({
    workspaceId: "default", sessionId: session.session_id, idempotencyKey: "invalid-human-gate-route",
    title: "Invalid Human Gate route", objective: "Reject a malformed route", orchestratorBinding: main, createdBy: "test",
  });
  const gate = addAgentDagTask({
    dag, name: "Collect scope", objective: "Collect the audit scope", binding: main, kind: "human_gate",
    humanGate: {
      gate_type: "input", prompt: "Provide the project and scope.",
      input_schema: {
        type: "object",
        required: ["project_path", "access_confirmed", "audit_scope"],
        properties: {
          project_path: { type: "string" },
          access_confirmed: { type: "boolean" },
          audit_scope: { type: "string" },
        },
      },
      auto_resume: true,
    },
    idempotencyKey: "invalid-human-gate-input",
  });
  const downstream = addAgentDagTask({ dag, name: "Inspect repository", objective: "Inspect the repository", binding: worker, dependsOn: [gate.node.node_id], idempotencyKey: "invalid-human-gate-downstream" });
  dag.edges = [{
    edge_id: "malformed-gate-route", from_node_id: gate.node.node_id, from_port: "audit_scope",
    to_node_id: downstream.node.node_id, to_port: "input", condition: null, label: null, priority: 0, metadata: {},
  }];
  saveAgentDag(dag);
  const runner = new AgentDagRunner({ turnHandler: async () => { throw new Error("Human Gate route test must not invoke a model."); } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const gateRecord = listAgentDagGates("default", dag.dag_id)[0]!;
  assert.throws(
    () => resolveAgentDagGate({ workspaceId: "default", gateId: gateRecord.gate_id, approved: true, response: { approval: true }, resolvedBy: "test" }),
    (error: unknown) => (error as { code?: string }).code === "agent_dag_gate_input_invalid",
  );
  assert.equal(listAgentDagGates("default", dag.dag_id)[0]!.status, "pending");
  resolveAgentDagGate({
    workspaceId: "default", gateId: gateRecord.gate_id, approved: true,
    response: { project_path: "C:/project/story", access_confirmed: true, audit_scope: "全部" }, resolvedBy: "test",
  });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "failed");
  const persisted = getAgentDag("default", dag.dag_id)!;
  assert.equal(persisted.nodes.find((node) => node.node_id === downstream.node.node_id)?.metadata.skipped_reason, "upstream_route_not_selected");
  assert.equal((persisted.state._control as { execution_failure?: { code?: string } }).execution_failure?.code, "agent_dag_route_unmatched");
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "run.failed" && (event.payload as { code?: string }).code === "agent_dag_route_unmatched"), true);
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
  const workspaceRoot = path.join(TEST_ROOT, "capability-retry-workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "test", capabilityId: "test", rootPath: workspaceRoot, access: "sandbox-write", scope: "session" });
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
    assert.deepEqual([...(input.allowedToolNames || [])], [...allowedTools, "request_human_input"]);
    const content = input.content || "";
    assert.match(content, /Runtime capabilities \(authoritative for this execution attempt\)/u);
    assert.match(content, /workspace_apply_operations/u);
    assert.match(content, /Workspace write access: enabled/u);
    assert.match(content, /Missing verification evidence/u);
    assert.doesNotMatch(content, /There are no Workspace endpoints available/u);
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Workspace verification completed." } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed", JSON.stringify(getAgentDag("default", dag.dag_id)?.nodes.map(node => node.metadata)));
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
    assert.ok(input.allowedToolNames?.includes("agent_task_context_read"));
    assert.ok(getConversationToolDefinitions("default", input.allowedToolNames, child).some((tool) => tool.name === "agent_task_context_read"));
    const task = getAgentTask("default", String(child.metadata.agent_task_id))!;
    const contextRef = asRecord(task.context.execution_context_snapshot).content_digest;
    let offset: number | null = 0;
    let serialized = "";
    while (offset !== null) {
      const result = await executeConversationTool({ session: child, call: {
        id: `context-page-${offset}`, name: "agent_task_context_read", arguments: { context_ref: contextRef, offset, max_chars: 16_000 },
      } });
      assert.equal(result.is_error, false, JSON.stringify(result.content));
      serialized += String(result.content.content);
      offset = result.content.next_offset as number | null;
    }
    assert.equal(String(asRecord(asRecord(JSON.parse(serialized).state_input).payload).text).length, 40_000);
    assert.doesNotMatch(serialized, /super-secret-value/u);
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: JSON.stringify({ report: largeReport }) } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed", JSON.stringify(getAgentDag("default", dag.dag_id)?.nodes));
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
  assert.equal(asRecord(asRecord(asRecord(view.input.inline_value).state_input).payload).api_key, "[REDACTED]");
  assert.equal(view.output.capture_status, "externalized");
  assert.equal(String(asRecord(asRecord(view.output.inline_value).output).report).length, 40_000);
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
  assert.equal(asRecord(view.attempt_evidence[0]?.output.inline_value).error_code, "provider_transport_failed");
  assert.equal(asRecord(asRecord(view.attempt_evidence[1]?.output.inline_value).output).recovered, true);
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
    assert.equal(asRecord(events[0]?.payload).patch_id, patch.patch_id);
    assert.deepEqual(asRecord(events[0]?.payload).operation_types, ["record_guidance"]);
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
  assert.deepEqual(view.output.inline_value, { reason: "release blocked", approved: false, decision: "rejected", error_code: "human_gate_rejected" });
  assert.equal(view.orchestration_events.filter((event) => event.type === "node.failed").length, 1);
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).terminal, true);
  assert.equal(getNodeExecutionEvidenceView({ workspaceId: "default", dagId: dag.dag_id, nodeId: gateNode.node.node_id })!.orchestration_events.filter((event) => event.type === "node.failed").length, 1);
});
