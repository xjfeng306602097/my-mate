import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { getAgentDagLease, releaseAgentDagLease } from "../src/agent-dag-lease-store.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, recoverInterruptedAgentDags, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "../src/relational/workflow/primary-store.js";
import { RuntimeWorkerConversationTurnDispatcher } from "../src/runtime-worker-conversation-turn.js";
import type { RuntimeWorkerJob, WorkerEvent } from "../src/runtime-protocol.js";
import type { WorkerRuntimeDispatcher } from "../src/worker-runtime-dispatcher.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { createSession } from "../src/session-store.js";
import { getLatestTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { resetTestRoot } from "./helpers.js";
import { getWorkflowAuthorityClaim, releaseWorkflowAuthorityClaim } from "../src/workflow-authority-store.js";
import { workflowAuthorityKeyForSession } from "../src/workflow-authority-key.js";

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function workerFacade(jobs: RuntimeWorkerJob[]) {
  const eventListeners = new Set<(event: WorkerEvent) => Promise<void> | void>();
  const cancellations: string[] = [];
  const worker = {
    async dispatchJob(job: RuntimeWorkerJob) {
      jobs.push(job);
      return { status: "accepted" as const, worker_events: [] };
    },
    addWorkerEvidenceListener() { return () => {}; },
    addWorkerEventListener(listener: (event: WorkerEvent) => Promise<void> | void) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    cancelJob(jobId: string) { cancellations.push(jobId); return false; },
  } as unknown as WorkerRuntimeDispatcher;
  return { worker, eventListeners, cancellations };
}

test("relational-primary recovery reattaches an accepted Runtime Worker receipt after lease loss", { timeout: 60_000 }, async () => {
  await assertAcceptedRuntimeWorkerRecovery("lease");
});

test("relational-primary recovery reattaches an accepted Runtime Worker receipt after authority loss", { timeout: 60_000 }, async () => {
  await assertAcceptedRuntimeWorkerRecovery("authority");
});

async function assertAcceptedRuntimeWorkerRecovery(ownerLoss: "lease" | "authority"): Promise<void> {
  resetTestRoot();
  const dataDir = path.resolve(process.env.MY_MATE_DATA_DIR!);
  process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
  process.env.MY_MATE_SQLITE_PATH = path.join(dataDir, "_storage", "control-plane.sqlite3");
  process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
  process.env.MY_MATE_PROVIDER_SECRET_KEY = "runtime-worker-accepted-recovery-test-secret-key-32";
  setJsonStorageBackend(createJsonStorageBackend("sqlite"));

  const connection = upsertProviderConnection({
    connection_id: "accepted-recovery-provider", name: "Accepted recovery provider", agent_runtime: "glm",
    provider: "fixture", protocol: "openai-compatible", base_url: "https://fixture.invalid",
    models: ["fixture-model"], default_model: "fixture-model", api_key: "fixture-key",
    credential_source: "managed", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "fixture-model",
  });
  upsertAgentDefinition({
    agentId: "accepted-recovery-agent", name: "Accepted recovery agent", createdBy: "test", version: {
      role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  const binding = createAgentBindingSnapshot({ agentId: "accepted-recovery-agent" });
  const parent = createSession({ title: "Accepted recovery", provider_connection_id: connection.connection_id, model: "fixture-model" });
  const dag = createAgentDag({
    workspaceId: "default", sessionId: parent.session_id, title: "Accepted recovery", objective: "Return the delegated result.",
    orchestratorBinding: binding, createdBy: "test", idempotencyKey: "accepted-recovery-dag",
  });
  const added = addAgentDagTask({
    dag, name: "Resume accepted job", objective: "Return the delegated result.", binding, allowedTools: [], idempotencyKey: "accepted-recovery-node",
  });
  dag.status = "ready";
  saveAgentDag(dag);
  const cutover = runRelationalCutover({
    databasePath: process.env.MY_MATE_SQLITE_PATH,
    dataDir,
    domains: ["workflow-runtime"],
    targetPhase: "relational_primary",
    updatedBy: "accepted-recovery-test",
    runtimeCapabilities: {
      "workflow-runtime": {
        reader: true,
        writer: true,
        isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }),
        evidence: "accepted Runtime Worker receipt recovery",
      },
    },
  });
  assert.equal(cutover.domains[0]?.phase, "relational_primary");

  const jobs: RuntimeWorkerJob[] = [];
  const { worker, eventListeners, cancellations } = workerFacade(jobs);
  const first = new AgentDagRunner({
    ownerId: "accepted-recovery-first", leaseTtlMs: 5_000,
    turnHandler: async () => { throw new Error("The Runtime Worker boundary must handle this turn."); },
    turnDispatcher: new RuntimeWorkerConversationTurnDispatcher(worker), requiredExecutionBoundary: "runtime-worker",
  });
  const firstRun = first.run({ workspaceId: "default", dagId: dag.dag_id });
  await waitFor(() => jobs.length === 1, "The first runner did not dispatch a Runtime Worker job.");
  await waitFor(() => {
    const run = listAgentRuns("default").find((candidate) => candidate.workflow_run_id === dag.dag_id && candidate.node_run_id === added.node.node_id);
    return Boolean(run?.session_id && (run.metadata.dispatch_binding as { runtime_job_id?: unknown } | undefined)?.runtime_job_id === jobs[0]?.job_id);
  }, "The accepted Runtime Worker receipt was not persisted on the AgentRun.");

  const firstRunRecord = listAgentRuns("default").find((candidate) =>
    candidate.workflow_run_id === dag.dag_id && candidate.node_run_id === added.node.node_id,
  )!;
  const childSessionId = firstRunRecord.session_id!;
  const dispatchBinding = firstRunRecord.metadata.dispatch_binding as {
    reservation_id: string;
    execution_generation: number;
    checkpoint_id: string;
    runtime_job_id: string;
    runtime_run_id: string;
    runtime_node_run_id: string;
  };
  assert.equal(dispatchBinding.execution_generation, 1);
  assert.equal(dispatchBinding.runtime_job_id, jobs[0]!.job_id);
  assert.equal(dispatchBinding.runtime_run_id, jobs[0]!.run_id);
  assert.equal(dispatchBinding.runtime_node_run_id, jobs[0]!.node_run_id);
  assert.equal(dispatchBinding.checkpoint_id, getLatestTaskCheckpoint(childSessionId)?.checkpoint_id);

  const firstLease = getAgentDagLease("default", dag.dag_id);
  assert.ok(firstLease);
  if (ownerLoss === "lease") {
    assert.equal(releaseAgentDagLease(firstLease), true, "The first owner must be fenced before recovery.");
  } else {
    const authority = getWorkflowAuthorityClaim("default", workflowAuthorityKeyForSession(parent.session_id));
    assert.ok(authority, "The first owner must hold workflow authority before recovery.");
    assert.equal(releaseWorkflowAuthorityClaim(authority, "accepted-recovery-authority-loss"), true, "The first owner must lose workflow authority before recovery.");
    assert.equal(getAgentDagLease("default", dag.dag_id)?.lease_id, firstLease.lease_id, "Authority loss must not release the DAG lease before runner cleanup.");
  }
  await firstRun;
  if (ownerLoss === "authority") {
    assert.ok(
      recoverInterruptedAgentDags("default").some((recovered) => recovered.dag_id === dag.dag_id),
      "Authority-loss recovery must run after the original runner releases its DAG lease.",
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 100));

  const database = openRelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
  try {
    database.prepare("UPDATE relational_agent_dag_budget_reservations SET expires_at=? WHERE reservation_id=?")
      .run(new Date(Date.now() - 1_000).toISOString(), dispatchBinding.reservation_id);
    const expired = database.prepare("SELECT expires_at FROM relational_agent_dag_budget_reservations WHERE reservation_id=?")
      .get(dispatchBinding.reservation_id) as { expires_at: string };
    assert.ok(Date.parse(expired.expires_at) < Date.now(), "The accepted reservation must be past its TTL before recovery.");
  } finally {
    database.close();
  }

  const second = new AgentDagRunner({
    ownerId: "accepted-recovery-second", leaseTtlMs: 5_000,
    turnHandler: async () => { throw new Error("The Runtime Worker boundary must handle this turn."); },
    turnDispatcher: new RuntimeWorkerConversationTurnDispatcher(worker), requiredExecutionBoundary: "runtime-worker",
  });
  const secondRun = second.run({ workspaceId: "default", dagId: dag.dag_id });
  try {
    await waitFor(() => eventListeners.size === 1, "The replacement runner did not attach to the accepted Runtime Worker job.");
  } catch (error) {
    const replacement = await Promise.race([
      secondRun.then((value) => ({ value }), (cause) => ({ error: cause instanceof Error ? { message: cause.message, code: (cause as { code?: string }).code } : String(cause) })),
      new Promise((resolve) => setTimeout(() => resolve({ pending: true }), 250)),
    ]);
    const diagnosticDatabase = openRelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
    try {
      const reservation = diagnosticDatabase.prepare("SELECT status, owner_id, expires_at, dispatch_binding_json FROM relational_agent_dag_budget_reservations WHERE reservation_id=?")
        .get(dispatchBinding.reservation_id);
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n${JSON.stringify({ replacement, jobs: jobs.length, dag: getAgentDag("default", dag.dag_id), runs: listAgentRuns("default"), reservation })}`);
    } finally {
      diagnosticDatabase.close();
    }
  }

  const eventBase = {
    worker_id: "accepted-recovery-worker",
    job_id: jobs[0]!.job_id,
    run_id: jobs[0]!.run_id,
    node_run_id: jobs[0]!.node_run_id,
    created_at: new Date().toISOString(),
  };
  for (const listener of [...eventListeners]) {
    await listener({
      ...eventBase,
      kind: "worker.handoff",
      event_id: `${jobs[0]!.job_id}:handoff`,
      idempotency_key: `${jobs[0]!.job_id}:handoff`,
      sequence: 1,
      handoff: {
        type: "node_handoff",
        run_id: jobs[0]!.run_id,
        node_run_id: jobs[0]!.node_run_id,
        node_id: jobs[0]!.node_id,
        port: "output",
        summary: "Recovered Worker result.",
        content: { summary: "Recovered Worker result." },
        created_at: eventBase.created_at,
      },
    });
    await listener({
      ...eventBase,
      kind: "worker.completed",
      event_id: `${jobs[0]!.job_id}:completed`,
      idempotency_key: `${jobs[0]!.job_id}:completed`,
      sequence: 2,
      report: {
        run_id: jobs[0]!.run_id,
        node_run_id: jobs[0]!.node_run_id,
        status: "completed",
        progress: { percent: 100, message: "Recovered Worker result." },
        artifacts: [],
        error: null,
        raw_ref: { job_id: jobs[0]!.job_id, worker_id: eventBase.worker_id, dispatch_id: jobs[0]!.job_id },
        human_gate: null,
        created_at: eventBase.created_at,
      },
    });
  }
  try {
    await secondRun;
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${JSON.stringify({
      dag: getAgentDag("default", dag.dag_id),
      task: getAgentTask("default", added.task.task_id),
      runs: listAgentRuns("default"),
    })}`);
  }

  const finalDag = getAgentDag("default", dag.dag_id)!;
  assert.equal(finalDag.status, "completed");
  assert.equal(finalDag.nodes.find((node) => node.node_id === added.node.node_id)?.status, "completed");
  assert.equal(jobs.length, 1, "Recovery must not issue a second Worker dispatch.");
  assert.deepEqual(cancellations, [], "Owner loss must detach an accepted Worker job without cancelling it.");
  const nodeRuns = listAgentRuns("default").filter((candidate) =>
    candidate.workflow_run_id === dag.dag_id && candidate.node_run_id === added.node.node_id,
  );
  assert.equal(nodeRuns.length, 1, "Recovery must not create a second AgentRun.");
  assert.deepEqual([...new Set(nodeRuns.map((candidate) => candidate.metadata.execution_generation))], [1]);
  const finalRun = listAgentRuns("default").find((candidate) => candidate.agent_run_id === firstRunRecord.agent_run_id)!;
  assert.equal(finalRun.session_id, childSessionId, "Recovery must reuse the original child Session.");
  assert.equal((finalRun.metadata.execution_generation as number), 1, "Recovery must retain the accepted generation.");
  assert.equal(getLatestTaskCheckpoint(childSessionId)?.status, "completed");

  const finalDatabase = openRelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
  try {
    const reservation = finalDatabase.prepare("SELECT status, owner_id, dispatch_binding_json FROM relational_agent_dag_budget_reservations WHERE reservation_id=?")
      .get(dispatchBinding.reservation_id) as { status: string; owner_id: string; dispatch_binding_json: string };
    assert.equal(reservation.status, "committed");
    assert.equal(reservation.owner_id, "accepted-recovery-second");
    const committedBinding = JSON.parse(reservation.dispatch_binding_json) as typeof dispatchBinding;
    assert.equal(committedBinding.runtime_job_id, jobs[0]!.job_id);
    assert.equal(committedBinding.runtime_run_id, jobs[0]!.run_id);
    assert.equal(committedBinding.runtime_node_run_id, jobs[0]!.node_run_id);
  } finally {
    finalDatabase.close();
  }
}
