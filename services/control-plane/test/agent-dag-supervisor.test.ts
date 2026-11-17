import assert from "node:assert/strict";
import test from "node:test";
import { AgentDagSupervisor } from "../src/agent-dag-supervisor.js";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { getAgentDagLease } from "../src/agent-dag-lease-store.js";
import {
  addAgentDagTask,
  createAgentDag,
  getAgentDag,
  listAllAgentDags,
  recoverInterruptedAgentDags,
  saveAgentDag,
  saveAgentResult,
} from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import type { AgentDagRecord } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

function dag(workspaceId: string, dagId: string, status: AgentDagRecord["status"]): AgentDagRecord {
  return { workspace_id: workspaceId, dag_id: dagId, status } as AgentDagRecord;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function configureSupervisorBinding() {
  const connection = upsertProviderConnection({
    connection_id: "dag-supervisor-provider",
    name: "DAG Supervisor Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["dag-supervisor-model"],
    default_model: "dag-supervisor-model",
    api_key: "test-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "dag-supervisor-model",
  });
  upsertAgentDefinition({
    agentId: "dag-supervisor-agent",
    name: "DAG Supervisor Agent",
    createdBy: "test",
    version: {
      role: "orchestrator",
      model_policy: {
        deployment_id: null,
        provider_connection_id: connection.connection_id,
        model: "dag-supervisor-model",
        allow_runtime_override: false,
      },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return createAgentBindingSnapshot({ agentId: "dag-supervisor-agent" });
}

test("recovery scans are paced while new DAGs remain dispatchable every tick", async t => {
  let clock = 0;
  t.mock.method(Date, "now", () => clock);
  let recoveries = 0;
  let executions = 0;
  const supervisor = new AgentDagSupervisor({
    recoveryIntervalMs: 30_000,
    listDags: () => [dag("default", "new-dag", "ready")],
    recoverInterrupted: () => { recoveries += 1; return []; },
    run: async () => { executions += 1; },
  });
  supervisor.superviseOnce(); await supervisor.waitForIdle();
  clock = 1_000;
  supervisor.superviseOnce(); await supervisor.waitForIdle();
  assert.equal(recoveries, 1);
  assert.equal(executions, 2);
  clock = 30_000;
  supervisor.superviseOnce(); await supervisor.waitForIdle();
  assert.equal(recoveries, 2);
  assert.equal(executions, 3);
});

test("an empty DAG fails once during execution and is not redispatched by the supervisor", async () => {
  resetTestRoot();
  const empty = createAgentDag({
    workspaceId: "default",
    sessionId: "empty-dag-session",
    idempotencyKey: "empty-dag",
    title: "Empty draft",
    objective: "An author may save a draft before adding tasks.",
    orchestratorBinding: configureSupervisorBinding(),
    createdBy: "test",
  });
  assert.equal(empty.status, "draft");
  let turns = 0;
  const runner = new AgentDagRunner({ turnHandler: async () => {
    turns += 1;
    throw new Error("An empty DAG must never invoke a Provider.");
  } });
  empty.status = "ready";
  saveAgentDag(empty);
  const supervisor = new AgentDagSupervisor({
    listDags: listAllAgentDags,
    recoverInterrupted: () => [],
    run: (input) => runner.run(input),
  });
  assert.deepEqual(supervisor.superviseOnce().started, [empty.dag_id]);
  await supervisor.waitForIdle();
  const failed = getAgentDag("default", empty.dag_id)!;
  assert.equal(failed.status, "failed");
  assert.equal((failed.state._control as { execution_failure: { code: string } }).execution_failure.code, "agent_dag_empty");
  assert.equal(turns, 0);
  assert.equal(listAgentRuns("default").find((run) => run.workflow_run_id === empty.dag_id)?.status, "failed");
  assert.equal(getAgentDagLease("default", empty.dag_id)?.status, "released");
  assert.deepEqual(supervisor.superviseOnce().started, []);
  const repeated = await runner.run({ workspaceId: "default", dagId: empty.dag_id });
  assert.equal(repeated.status, "failed");
  assert.equal(repeated.terminal, true);
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: empty.dag_id }).filter((event) => event.type === "run.failed").length, 1);
});

test("a Worker dispatcher completes dependency-only control nodes without a Provider call", async () => {
  resetTestRoot();
  const binding = configureSupervisorBinding();
  const session = createSession({
    title: "Worker control graph",
    provider_connection_id: binding.provider_connection_id,
    model: binding.model,
  });
  const workflow = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "worker-control-graph",
    title: "Worker control graph",
    objective: "Complete control nodes without a model call.",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  const source = addAgentDagTask({
    dag: workflow,
    name: "source",
    objective: "finish",
    binding,
    kind: "end",
    idempotencyKey: "worker-control-source",
  });
  addAgentDagTask({
    dag: workflow,
    name: "join",
    objective: "finish",
    binding,
    kind: "end",
    dependsOn: [source.node.node_id],
    idempotencyKey: "worker-control-join",
  });
  let providerDispatches = 0;
  const runner = new AgentDagRunner({
    turnHandler: async () => {
      providerDispatches += 1;
      throw new Error("Control nodes must not dispatch a Provider turn.");
    },
    turnDispatcher: {
      kind: "test-runtime-worker",
      executionBoundary: "runtime-worker",
      contractVersion: 1,
      capabilities: {
        stream_delta: true,
        reasoning_delta: true,
        tool_progress: true,
        checkpoint: true,
        completion_contract: true,
        desktop_capability: false,
        dependency_result_reader: false,
      },
      dispatch: async () => {
        providerDispatches += 1;
        throw new Error("Control nodes must not dispatch a Provider turn.");
      },
    },
    requiredExecutionBoundary: "runtime-worker",
  });
  const result = await runner.run({ workspaceId: "default", dagId: workflow.dag_id });
  assert.equal(result.status, "completed");
  assert.equal(providerDispatches, 0);
  assert.deepEqual(getAgentDag("default", workflow.dag_id)?.nodes.map((node) => node.status), ["completed", "completed"]);
});

test("a Worker dispatcher rejects every dependent Agent node before dispatching any branch", async () => {
  resetTestRoot();
  const binding = configureSupervisorBinding();
  const session = createSession({ title: "Worker reader admission", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const workflow = createAgentDag({
    workspaceId: "default", sessionId: session.session_id, idempotencyKey: "worker-reader-admission",
    title: "Worker reader admission", objective: "Reject unsupported Worker dependency input before work starts.",
    orchestratorBinding: binding, createdBy: "test",
  });
  const source = addAgentDagTask({ dag: workflow, name: "source", objective: "finish", binding, kind: "end", idempotencyKey: "worker-reader-source" });
  const dependent = addAgentDagTask({ dag: workflow, name: "synthesis", objective: "synthesize", binding, kind: "agent_task", dependsOn: [source.node.node_id], idempotencyKey: "worker-reader-dependent" });
  let providerDispatches = 0;
  const runner = new AgentDagRunner({
    turnHandler: async () => { providerDispatches += 1; throw new Error("must not dispatch"); },
    turnDispatcher: {
      kind: "test-runtime-worker", executionBoundary: "runtime-worker", contractVersion: 1,
      capabilities: { stream_delta: true, reasoning_delta: true, tool_progress: true, checkpoint: true, completion_contract: true, desktop_capability: false, dependency_result_reader: false },
      dispatch: async () => { providerDispatches += 1; throw new Error("must not dispatch"); },
    },
    requiredExecutionBoundary: "runtime-worker",
  });
  await assert.rejects(
    () => runner.run({ workspaceId: "default", dagId: workflow.dag_id }),
    (error: unknown) => (error as { code?: string; node_ids?: string[] }).code === "agent_dependency_result_reader_capability_unavailable"
      && (error as { node_ids?: string[] }).node_ids?.join(",") === dependent.node.node_id,
  );
  assert.equal(providerDispatches, 0);
});

test("supervisor starts ready DAGs in multiple workspaces concurrently without blocking the tick", async () => {
  const first = deferred();
  const second = deferred();
  const started: string[] = [];
  const supervisor = new AgentDagSupervisor({
    listDags: () => [dag("workspace-a", "dag-a", "ready"), dag("workspace-b", "dag-b", "running")],
    recoverInterrupted: () => [],
    run: ({ dagId }) => {
      started.push(dagId);
      return dagId === "dag-a" ? first.promise : second.promise;
    },
  });

  const summary = supervisor.superviseOnce();
  await Promise.resolve();
  assert.deepEqual(summary.started, ["dag-a", "dag-b"]);
  assert.deepEqual(started, ["dag-a", "dag-b"]);
  assert.equal(supervisor.activeExecutions(), 2);

  const duplicate = supervisor.superviseOnce();
  assert.deepEqual(duplicate.already_in_flight, ["dag-a", "dag-b"]);
  first.resolve();
  second.resolve();
  await supervisor.waitForIdle();
});

test("supervisor bounds a ready backlog and fairly rotates slices without dispatching cancelled waiters", async () => {
  const records = Array.from({ length: 50 }, (_, index) => dag(`workspace-${index % 2}`, `dag-${index}`, "ready"));
  const holds = new Map<string, ReturnType<typeof deferred>>();
  const calls: string[] = [];
  const supervisor = new AgentDagSupervisor({
    listDags: () => records,
    recoverInterrupted: () => [],
    run: ({ dagId }) => {
      calls.push(dagId);
      const hold = deferred(); holds.set(dagId, hold);
      return hold.promise;
    },
  });
  const first = supervisor.superviseOnce();
  await Promise.resolve();
  assert.equal(first.started.length, 4);
  assert.equal(calls.length, 4);
  assert.equal(supervisor.activeExecutions(), 4);
  const cancelled = records[4]!;
  cancelled.status = "cancelled";
  assert.equal(supervisor.superviseOnce().started.length, 0);
  for (const hold of holds.values()) hold.resolve();
  await supervisor.waitForIdle();
  records.reverse();
  for (let wave = 0; wave < 12; wave++) {
    const summary = supervisor.superviseOnce();
    assert.ok(summary.started.length <= 4);
    await Promise.resolve();
    for (const hold of holds.values()) hold.resolve();
    await supervisor.waitForIdle();
  }
  assert.equal(calls.includes(cancelled.dag_id), false);
  const firstRepeat = calls.findIndex((id, index) => calls.indexOf(id) !== index);
  assert.equal(firstRepeat, 49, "every other ready DAG gets a slice before the first DAG repeats");
});

test("supervisor accepts a smaller concurrency limit and keeps Human Gate reconciliation live", async () => {
  const hold = deferred();
  const reconciled: string[] = [];
  const supervisor = new AgentDagSupervisor({
    maxConcurrentExecutions: 1,
    listDags: () => [dag("a", "first", "ready"), dag("b", "second", "ready"), dag("b", "gate", "waiting_human")],
    recoverInterrupted: () => [], run: () => hold.promise,
    needsReconciliation: record => record.status === "waiting_human",
    reconcile: async ({ dagId }) => { reconciled.push(dagId); },
  });
  const summary = supervisor.superviseOnce();
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(summary.executed, ["first"]);
  assert.deepEqual(summary.queued, ["second"]);
  assert.ok(reconciled.includes("gate"));
  hold.resolve();
  await supervisor.waitForIdle();
});

test("bounded reconciliation rotates history while dispatching every ready DAG immediately", async () => {
  const records = [dag("a", "history-1", "completed"), dag("a", "history-2", "failed"),
    dag("b", "history-3", "waiting_human"), dag("b", "new-work", "ready")];
  const checked: string[] = [];
  const executed: string[] = [];
  const reconciled: string[] = [];
  const supervisor = new AgentDagSupervisor({
    listDags: () => records,
    recoverInterrupted: () => [],
    maxReconciliationChecksPerTick: 2,
    needsReconciliation: (record) => { checked.push(record.dag_id); return record.status === "waiting_human"; },
    run: async ({ dagId }) => { executed.push(dagId); },
    reconcile: async ({ dagId }) => { reconciled.push(dagId); },
  });
  assert.deepEqual(supervisor.superviseOnce().executed, ["new-work"]);
  await supervisor.waitForIdle();
  assert.deepEqual(executed, ["new-work"]);
  assert.deepEqual(checked, ["history-1", "history-2"]);
  records[3]!.status = "completed";
  records.reverse(); // Newest-first ordering can change between ticks.
  supervisor.superviseOnce();
  await supervisor.waitForIdle();
  assert.deepEqual(checked, ["history-1", "history-2", "new-work", "history-3"]);
  assert.ok(reconciled.includes("history-3"));
  checked.length = 0;
  supervisor.superviseOnce();
  assert.deepEqual(checked, ["history-2", "history-1"]);
});

test("bounded reconciliation removes deleted DAGs and eventually checks new history", () => {
  let records = [dag("a", "old-1", "completed"), dag("a", "old-2", "completed")];
  const checked: string[] = [];
  const supervisor = new AgentDagSupervisor({
    listDags: () => records, recoverInterrupted: () => [], run: async () => {}, reconcile: async () => {},
    maxReconciliationChecksPerTick: 1,
    needsReconciliation: (record) => { checked.push(record.dag_id); return false; },
  });
  supervisor.superviseOnce();
  records = [dag("a", "new", "completed"), records[0]!];
  supervisor.superviseOnce();
  supervisor.superviseOnce();
  assert.deepEqual(checked, ["old-1", "new", "old-1"]);
});

test("supervisor retries a rejected dispatch on a later tick", async () => {
  let attempts = 0;
  const errors: string[] = [];
  const supervisor = new AgentDagSupervisor({
    listDags: () => [dag("workspace-a", "dag-retry", "ready")],
    recoverInterrupted: () => [],
    run: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("runner crashed");
    },
    onError: (error) => errors.push((error as Error).message),
  });

  supervisor.superviseOnce();
  await supervisor.waitForIdle();
  assert.deepEqual(errors, ["runner crashed"]);
  assert.equal(supervisor.activeExecutions(), 0);

  supervisor.superviseOnce();
  await supervisor.waitForIdle();
  assert.equal(attempts, 2);
});

test("supervisor never dispatches Human Gates or terminal DAGs", () => {
  const started: string[] = [];
  const supervisor = new AgentDagSupervisor({
    listDags: () => [
      dag("workspace-a", "dag-human", "waiting_human"),
      dag("workspace-a", "dag-complete", "completed"),
      dag("workspace-a", "dag-failed", "failed"),
      dag("workspace-a", "dag-cancelled", "cancelled"),
    ],
    recoverInterrupted: () => [],
    run: async ({ dagId }) => { started.push(dagId); },
  });

  const summary = supervisor.superviseOnce();
  assert.deepEqual(started, []);
  assert.deepEqual(summary.waiting_human, ["dag-human"]);
  assert.equal(summary.eligible, 0);
});

test("supervisor dispatches a stale running DAG after recovery makes it ready", async () => {
  const record = dag("workspace-a", "dag-recovered", "running");
  const started: string[] = [];
  const supervisor = new AgentDagSupervisor({
    recoverInterrupted: () => {
      record.status = "ready";
      return [record];
    },
    listDags: () => [record],
    run: async ({ dagId }) => { started.push(dagId); },
  });

  const summary = supervisor.superviseOnce();
  await supervisor.waitForIdle();
  assert.deepEqual(summary.recovered, ["dag-recovered"]);
  assert.deepEqual(started, ["dag-recovered"]);
});

test("all-workspace discovery and restart recovery traverse workspace subdirectories", () => {
  resetTestRoot();
  const binding = configureSupervisorBinding();
  const first = createAgentDag({
    workspaceId: "workspace-a",
    sessionId: "session-a",
    idempotencyKey: "workspace-a-dag",
    title: "Workspace A",
    objective: "Run in workspace A",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  first.status = "ready";
  saveAgentDag(first);
  first.status = "running";
  saveAgentDag(first);
  const second = createAgentDag({
    workspaceId: "workspace-b",
    sessionId: "session-b",
    idempotencyKey: "workspace-b-dag",
    title: "Workspace B",
    objective: "Run in workspace B",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  second.status = "ready";
  saveAgentDag(second);

  assert.deepEqual(new Set(listAllAgentDags().map((item) => item.workspace_id)), new Set(["workspace-a", "workspace-b"]));
  const recovered = recoverInterruptedAgentDags();
  assert.deepEqual(recovered.map((item) => item.dag_id), [first.dag_id]);
  assert.equal(recovered[0]?.status, "ready");
});
