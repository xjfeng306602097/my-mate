import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AGENT_DAG_EVENTS_DIR, AGENT_DAG_GATES_DIR, AGENT_DAGS_DIR, AGENT_MESSAGES_DIR, AGENT_RESULTS_DIR, AGENT_RUNS_DIR, AGENT_TASKS_DIR, DATA_DIR, EVENTS_DIR, RUNS_DIR, RUNTIME_EVENT_CURSORS_DIR, RUNTIME_HUMAN_GATES_DIR, WORKER_LEASES_DIR, overrideDataDir } from "../src/config.js";
import { acquireAgentDagLease, getAgentDagFencingToken, getAgentDagLease, releaseAgentDagLease } from "../src/agent-dag-lease-store.js";
import { captureAgentDagEvidence, materializeAgentDagEvidence } from "../src/agent-dag-evidence-store.js";
import { addAgentDagTask, createAgentDag, createAgentDagGate, getAgentDag, getAgentDagGate, getAgentTask, listAgentMessages, listAgentResults, repairAggregationFailureDags, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, createAgentRun, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "../src/relational/workflow/primary-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { getJsonStorageBackend, setJsonStorageBackend, createJsonStorageBackend } from "../src/storage-backend.js";
import { getRuntimeEventCursor, recordRuntimeEventDecision } from "../src/runtime/runtime-event-cursor-store.js";
import { getRuntimeHumanGate, saveRuntimeHumanGate } from "../src/runtime/human-gate-store.js";
import { getWorkerLeaseRecord, saveWorkerLeaseRecord } from "../src/runtime/worker-lease-store.js";
import { writePrimaryRuntimeEventCursor } from "../src/relational/workflow/primary-store.js";
import { createRun, getRun } from "../src/run-store.js";
import { appendRunEvent, listRunEvents } from "../src/event-store.js";
import { appendAgentDagEvent, listAgentDagEvents, subscribeAgentDagEvents } from "../src/agent-dag-event-store.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { applySchemaMigrations } from "../src/db/migration-runner.js";
import { applyAllDomainSchemaMigrations } from "../src/db/all-domain-schema-registrations.js";

function restore(value: string | undefined, key: string): void {
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

test("workflow/runtime relational-primary remains authoritative after all orchestration mirrors are removed", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-workflow-primary-"));
  const previousBackend = getJsonStorageBackend();
  const previousDataDir = DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const previousProviderSecret = process.env.MY_MATE_PROVIDER_SECRET_KEY;
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root;
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    process.env.MY_MATE_PROVIDER_SECRET_KEY = "workflow-primary-test-secret-key-at-least-32";
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));

    const connection = upsertProviderConnection({ connection_id: "workflow-primary-provider", name: "Workflow primary", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://provider.example", models: ["test-model"], default_model: "test-model", api_key: "test-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "test-model" });
    upsertAgentDefinition({ agentId: "workflow-primary-agent", name: "Workflow primary agent", createdBy: "test", version: { role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "test-model", allow_runtime_override: false }, tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 2 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
    const binding = createAgentBindingSnapshot({ agentId: "workflow-primary-agent" });
    const dag = createAgentDag({ workspaceId: "default", sessionId: "workflow-primary-session", idempotencyKey: "workflow-primary", title: "Primary workflow", objective: "Exercise relational workflow persistence", orchestratorBinding: binding, createdBy: "test" });
    const added = addAgentDagTask({ dag, name: "Research", objective: "Produce a durable result", binding, idempotencyKey: "workflow-primary-research" });
    const run = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id });
    const result = saveAgentResult({ task_id: added.task.task_id, agent_run_id: run.agent_run_id, status: "completed", summary: "Persisted result", output: { ok: true }, artifact_refs: [], verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: dag.state_revision });

    // The source adapter must see the filesystem lease, not only SQLite-KV;
    // otherwise a primary flip could fence a still-running executor.
    const legacyLease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "legacy-owner" });
    assert.ok(legacyLease);
    assert.throws(() => runRelationalCutover({
      databasePath, dataDir: root, domains: ["workflow-runtime"], targetPhase: "relational_primary", updatedBy: "workflow-primary-active-lease",
      runtimeCapabilities: { "workflow-runtime": { reader: true, writer: true, isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }) } },
    }), /quarantined/u);
    assert.equal(releaseAgentDagLease(legacyLease!), true);

    const cutover = runRelationalCutover({
      databasePath, dataDir: root, domains: ["workflow-runtime"], targetPhase: "relational_primary", updatedBy: "workflow-primary-e2e",
      runtimeCapabilities: { "workflow-runtime": { reader: true, writer: true, isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }), evidence: "workflow and orchestration primary stores" } },
    });
    assert.equal(cutover.domains[0]?.phase, "relational_primary");
    assert.equal(cutover.domains[0]?.parity.ok, true);

    const rootRun = createAgentRun({
      workspaceId: "default",
      kind: "conversation",
      bindingSnapshot: binding,
      workflowRunId: dag.dag_id,
      nodeRunId: null,
    });
    assert.equal(listAgentRuns("default").some((item) => item.agent_run_id === rootRun.agent_run_id), true);
    assert.throws(() => createAgentRun({
      workspaceId: "default",
      kind: "workflow_node",
      bindingSnapshot: binding,
      nodeRunId: added.node.node_id,
    }), /AGENT_RUN_TOPOLOGY_INCOMPLETE/u);
    const secondDag = createAgentDag({ workspaceId: "default", sessionId: "workflow-primary-session-2", idempotencyKey: "workflow-primary-2", title: "Second primary workflow", objective: "Exercise evidence identity scope", orchestratorBinding: binding, createdBy: "test" });
    const secondNode = addAgentDagTask({ dag: secondDag, name: "Research", objective: "Reuse the same evidence content", binding, idempotencyKey: "workflow-primary-research-2" });
    const runLevelEvent = appendAgentDagEvent({ workspaceId: "default", dagId: secondDag.dag_id, nodeId: secondDag.dag_id, stateRevision: secondDag.state_revision, type: "run.paused", payload: { reason: "test" }, idempotencyKey: "run.paused:test" });
    assert.equal(appendAgentDagEvent({ workspaceId: "default", dagId: secondDag.dag_id, nodeId: secondDag.dag_id, stateRevision: secondDag.state_revision, type: "run.paused", payload: { reason: "test" }, idempotencyKey: "run.paused:test" }).event_id, runLevelEvent.event_id);
    assert.doesNotThrow(() => addAgentDagTask({ dag: secondDag, name: "Follow-up", objective: "Prove the internal event anchor does not occupy a business ordinal", binding, idempotencyKey: "workflow-primary-follow-up" }));
    const sharedEvidence = { summary: "same content across DAGs" };
    assert.doesNotThrow(() => captureAgentDagEvidence({ workspaceId: "default", dagId: dag.dag_id, nodeId: added.node.node_id, kind: "output", value: sharedEvidence }));
    assert.doesNotThrow(() => captureAgentDagEvidence({ workspaceId: "default", dagId: dag.dag_id, nodeId: added.node.node_id, kind: "output", value: sharedEvidence }));
    assert.doesNotThrow(() => captureAgentDagEvidence({ workspaceId: "default", dagId: secondDag.dag_id, nodeId: secondNode.node.node_id, kind: "output", value: sharedEvidence }));

    const storage = getJsonStorageBackend();
    const prepareFailedAggregationRecovery = (idempotencyKey: string) => {
      const recoveryDag = createAgentDag({ workspaceId: "default", sessionId: `recovery-${idempotencyKey}`, idempotencyKey, title: "Historical aggregation recovery", objective: "Recover a legacy completion gate", orchestratorBinding: binding, createdBy: "test" });
      const source = addAgentDagTask({ dag: recoveryDag, name: "Source", objective: "Produce an upstream result", binding, idempotencyKey: `${idempotencyKey}:source` });
      const summary = addAgentDagTask({ dag: recoveryDag, name: "Summary", objective: "Combine the upstream result", binding, dependsOn: [source.node.node_id], joinPolicy: "all", idempotencyKey: `${idempotencyKey}:summary` });
      const sourceTask = getAgentTask("default", source.task.task_id)!;
      const summaryTask = getAgentTask("default", summary.task.task_id)!;
      sourceTask.status = "running";
      summaryTask.status = "running";
      saveAgentTask(sourceTask);
      saveAgentTask(summaryTask);
      source.node.status = "running";
      summary.node.status = "running";
      recoveryDag.status = "running";
      saveAgentDag(recoveryDag);

      const sourceRun = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: binding, workflowRunId: recoveryDag.dag_id, nodeRunId: source.node.node_id });
      sourceTask.status = "completed";
      saveAgentTask(sourceTask);
      source.node.status = "completed";
      saveAgentResult({ task_id: sourceTask.task_id, agent_run_id: sourceRun.agent_run_id, status: "completed", summary: "completed source", output: { source: true }, artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: recoveryDag.state_revision });

      const summaryRun = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: binding, workflowRunId: recoveryDag.dag_id, nodeRunId: summary.node.node_id });
      summaryTask.status = "blocked";
      saveAgentTask(summaryTask, { recovery: true });
      summary.node.status = "blocked";
      summary.node.human_gate = { gate_type: "approval", category: "completion_contract", prompt: "Legacy completion contract", input_schema: {}, auto_resume: true };
      summary.node.metadata = { ...summary.node.metadata, completion_attempts: 3, completion_no_progress_count: 2, completion_last_progress_key: "legacy", completion_contract_issues: ["legacy"], completion_limit_reason: "no_progress" };
      const gate = createAgentDagGate({ dag: recoveryDag, node: summary.node, task: summaryTask });
      summary.node.metadata = { ...summary.node.metadata, completion_limit_gate_id: gate.gate_id };
      saveAgentResult({ task_id: summaryTask.task_id, agent_run_id: summaryRun.agent_run_id, status: "failed", summary: "legacy completion failure", output: {}, artifact_refs: [], verification: { status: "rejected", reviewer_agent_run_id: null, evidence: { completion_contract: { issues: ["The task requires web research, but no successful web evidence was recorded."] } } }, error_code: "agent_task_incomplete", state_revision: recoveryDag.state_revision });
      recoveryDag.status = "failed";
      const failed = saveAgentDag(recoveryDag, { recovery: true });
      return { dag: failed, summaryTaskId: summaryTask.task_id, gateId: gate.gate_id };
    };
    const sqlLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const installTrigger = (sql: string) => {
      const database = openRelationalDatabase(databasePath);
      try {
        database.exec(sql);
      } finally {
        database.close();
      }
    };
    const dropTrigger = (name: string) => installTrigger(`DROP TRIGGER IF EXISTS ${name}`);

    for (const fault of ["primary_event", "json_mirror"] as const) {
      const fixture = prepareFailedAggregationRecovery(`aggregation-recovery-${fault}`);
      const recoveryEventKey = `dag.recovery.aggregation:${fixture.dag.dag_id}:${fixture.dag.revision + 1}`;
      const triggerName = `aggregation_recovery_${fault}_abort`;
      if (fault === "primary_event") {
        installTrigger(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON relational_agent_dag_events
          WHEN NEW.idempotency_key = ${sqlLiteral(recoveryEventKey)}
          BEGIN SELECT RAISE(ABORT, 'injected aggregation recovery event failure'); END`);
      } else {
        const mirrorPath = `agent-dag-events/${encodeURIComponent(fixture.dag.dag_id)}/_idempotency/${createHash("sha256").update(recoveryEventKey).digest("hex")}.json`;
        installTrigger(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON json_records
          WHEN NEW.path = ${sqlLiteral(mirrorPath)}
          BEGIN SELECT RAISE(ABORT, 'injected aggregation recovery mirror failure'); END`);
      }

      const received: string[] = [];
      const unsubscribe = subscribeAgentDagEvents(fixture.dag.dag_id, (event) => received.push(event.idempotency_key));
      try {
        assert.throws(
          () => repairAggregationFailureDags({ workspaceId: "default", dagId: fixture.dag.dag_id, dryRun: false, actor: "test" }),
          /injected aggregation recovery/u,
        );
        assert.equal(getAgentDag("default", fixture.dag.dag_id)?.status, "failed");
        assert.equal(getAgentTask("default", fixture.summaryTaskId)?.status, "blocked");
        assert.equal(getAgentDagGate("default", fixture.gateId)?.status, "pending");
        assert.equal(storage.readJson<{ status: string }>(path.join(AGENT_DAGS_DIR, "default", `${fixture.dag.dag_id}.json`)).status, "failed");
        assert.equal(storage.readJson<{ status: string }>(path.join(AGENT_TASKS_DIR, "default", `${fixture.summaryTaskId}.json`)).status, "blocked");
        assert.equal(storage.readJson<{ status: string }>(path.join(AGENT_DAG_GATES_DIR, "default", `${fixture.gateId}.json`)).status, "pending");
        assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: fixture.dag.dag_id }).filter((event) => event.type === "run.resumed").length, 0);
        assert.equal(storage.listJsonFiles(path.join(AGENT_DAG_EVENTS_DIR, fixture.dag.dag_id)).length, 0);
        assert.deepEqual(received, []);

        dropTrigger(triggerName);
        assert.equal(repairAggregationFailureDags({ workspaceId: "default", dagId: fixture.dag.dag_id, dryRun: false, actor: "test" }).length, 1);
        assert.equal(getAgentDag("default", fixture.dag.dag_id)?.status, "ready");
        assert.equal(getAgentTask("default", fixture.summaryTaskId)?.status, "queued");
        assert.equal(getAgentDagGate("default", fixture.gateId)?.status, "cancelled");
        assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: fixture.dag.dag_id }).filter((event) => event.type === "run.resumed").length, 1);
        assert.deepEqual(received, [recoveryEventKey]);
      } finally {
        dropTrigger(triggerName);
        unsubscribe();
      }
    }

    storage.removeJson(path.join(AGENT_DAGS_DIR, "default", `${dag.dag_id}.json`));
    storage.removeJson(path.join(AGENT_TASKS_DIR, "default", `${added.task.task_id}.json`));
    storage.removeJson(path.join(AGENT_RUNS_DIR, `${run.agent_run_id}.json`));
    for (const file of storage.listJsonFiles(path.join(AGENT_MESSAGES_DIR, "default", dag.dag_id))) storage.removeJson(file);
    for (const file of storage.listJsonFiles(path.join(AGENT_RESULTS_DIR, added.task.task_id))) storage.removeJson(file);

    assert.equal(getAgentDag("default", dag.dag_id)?.dag_id, dag.dag_id);
    assert.equal(getAgentTask("default", added.task.task_id)?.task_id, added.task.task_id);
    assert.equal(listAgentMessages("default", dag.dag_id)[0]?.message_type, "task.request");
    assert.equal(listAgentResults(added.task.task_id)[0]?.result_id, result.result_id);
    assert.equal(listAgentResults(added.task.task_id)[0]?.schema_version, 1);
    assert.deepEqual(listAgentResults(added.task.task_id)[0]?.typed_output, { ok: true });
    assert.equal(listAgentResults(added.task.task_id)[0]?.state_revision, dag.state_revision);
    assert.equal(listAgentResults(added.task.task_id)[0]?.generated_at, result.generated_at);

    // This is the persisted recovery path after a process restart: state is
    // read from relational storage, advanced, and mirrored again only after a
    // successful relational write.
    const recoveredTask = getAgentTask("default", added.task.task_id)!;
    const resumed = saveAgentTask({ ...recoveredTask, status: "running" }, { recovery: true });
    assert.equal(resumed.status, "running");

    const lease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "workflow-primary-e2e" });
    assert.ok(lease);
    assert.equal(Number.isFinite(Date.parse(lease!.expires_at)), true, "default relational TTL must produce a valid expiry");
    const firstFence = lease!.fencing_token;
    const leasePath = path.join(root, "agent-dag-leases", "default", `${dag.dag_id}.json`);
    fs.rmSync(leasePath, { force: true });
    assert.equal(getAgentDagLease("default", dag.dag_id)?.lease_id, lease!.lease_id);
    assert.equal(releaseAgentDagLease(lease!), true);
    const next = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "workflow-primary-e2e-next" });
    assert.ok(next && next.fencing_token > firstFence);
    assert.equal(getAgentDagFencingToken("default", dag.dag_id), next!.fencing_token);
    assert.equal(releaseAgentDagLease(next!), true);

    // The three runtime records that historically remained quarantined now
    // stay authoritative after their JSON mirrors are removed as well.
    const runtimeTimestamp = new Date().toISOString();
    const workerLease = saveWorkerLeaseRecord({
      lease_id: "worker-primary-lease", worker_id: "worker-primary", job_id: "job-primary", target_kind: "local",
      run_id: "run-primary", node_run_id: "node-primary", container_id: null, execution_ref: null,
      acquired_at: runtimeTimestamp, last_heartbeat_at: runtimeTimestamp, expires_at: new Date(Date.now() + 60_000).toISOString(), released_at: null,
      release_reason: null, metadata: {}, status: "active", last_error: null,
    });
    const workerLeasePath = path.join(root, "worker-leases", encodeURIComponent(workerLease.run_id), `${encodeURIComponent(workerLease.lease_id)}.json`);
    storage.removeJson(workerLeasePath);
    assert.equal(getWorkerLeaseRecord(workerLease.run_id, workerLease.lease_id)?.lease_id, workerLease.lease_id);

    const cursor = recordRuntimeEventDecision({ event_id: "runtime-primary-event", idempotency_key: "runtime-primary-event", sequence: 1, kind: "worker.progress", job_id: "job-primary", run_id: "run-primary", node_run_id: "node-primary", worker_id: "worker-primary", created_at: runtimeTimestamp, report: {} } as never, { apply: true, reason: "new_event" });
    const cursorPath = path.join(root, "runtime-event-cursors", `${encodeURIComponent(cursor.job_id)}.json`);
    storage.removeJson(cursorPath);
    assert.equal(getRuntimeEventCursor(cursor.job_id)?.last_sequence, 1);
    // Keep the adapter's direct writer exercised even when a cursor was
    // created by an older runtime event shape.
    assert.equal(writePrimaryRuntimeEventCursor(cursor), true);

    const humanGate = saveRuntimeHumanGate({
      gate_id: "runtime-primary-gate", kind: "approval", status: "requested", transport: "manager_requeue",
      run_id: "run-primary", node_run_id: "node-primary", job_id: "job-primary", worker_id: "worker-primary", summary: "Approve",
      input_schema: {}, request_payload: {}, response_payload: null, requested_at: runtimeTimestamp, suspended_at: null, resolved_at: null,
      control_id: null, last_error: null,
    });
    const humanGatePath = path.join(root, "runtime-human-gates", encodeURIComponent(humanGate.run_id), `${encodeURIComponent(humanGate.gate_id)}.json`);
    storage.removeJson(humanGatePath);
    assert.equal(getRuntimeHumanGate(humanGate.run_id, humanGate.gate_id)?.gate_id, humanGate.gate_id);

    const legacyRun = createRun({ template_id: "workflow-primary-template", intent: "exercise legacy run primary", inputs: {} }, { workspaceId: "default", requestedBy: "test" });
    const legacyEvent = appendRunEvent({ run_id: legacyRun.run_id, type: "run.started", actor_type: "system", actor_id: "workflow-primary-test", idempotency_key: "workflow-primary:run-start" });
    storage.removeJson(path.join(root, "runs", `${legacyRun.run_id}.json`));
    for (const file of storage.listJsonFiles(path.join(root, "events", legacyRun.run_id))) storage.removeJson(file);
    assert.equal(getRun(legacyRun.run_id)?.run_id, legacyRun.run_id);
    assert.equal(listRunEvents(legacyRun.run_id)[0]?.event_id, legacyEvent.event_id);

    const evidence = captureAgentDagEvidence({ workspaceId: "default", dagId: dag.dag_id, nodeId: added.node.node_id, kind: "output", value: { output: "x".repeat(40_000) } });
    assert.equal(evidence.capture_status, "externalized");
    const materialized = materializeAgentDagEvidence({ workspaceId: "default", dagId: dag.dag_id, value: evidence });
    assert.equal((materialized.inline_value as { output?: string }).output?.length, 40_000);
  } finally {
    setJsonStorageBackend(previousBackend);
    restore(previousSqlitePath, "MY_MATE_SQLITE_PATH");
    restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND");
    restore(previousHelperRuntime, "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME");
    restore(previousProviderSecret, "MY_MATE_PROVIDER_SECRET_KEY");
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("relational runtime cursor writes are identity-safe and monotonic across stale writers", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-runtime-cursor-fence-"));
  const previousBackend = getJsonStorageBackend();
  const previousDataDir = DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root;
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    const database = openRelationalDatabase(databasePath);
    applySchemaMigrations(database, { appVersion: "runtime-cursor-fence-test" });
    applyAllDomainSchemaMigrations(database, { appVersion: "runtime-cursor-fence-test" });
    database.prepare(`INSERT INTO domain_cutovers(domain,phase,primary_source,watermark,updated_at,updated_by)
      VALUES ('workflow-runtime','relational_primary','relational','runtime-cursor-fence-test',datetime('now'),'test')
      ON CONFLICT(domain) DO UPDATE SET phase=excluded.phase,primary_source=excluded.primary_source,watermark=excluded.watermark`).run();
    database.close();
    const current = { job_id: "cursor-job", run_id: "cursor-run", node_run_id: "cursor-node", last_sequence: 4, terminal_event_id: "terminal", applied_idempotency_keys: ["one", "two"], ignored_event_count: 2, updated_at: "2026-09-06T00:00:04.000Z" };
    assert.equal(writePrimaryRuntimeEventCursor(current), true);
    assert.equal(writePrimaryRuntimeEventCursor({ ...current, last_sequence: 2, terminal_event_id: null, applied_idempotency_keys: ["late"], ignored_event_count: 0, updated_at: "2026-09-06T00:00:02.000Z" }), true);
    const stored = getRuntimeEventCursor("cursor-job")!;
    assert.equal(stored.last_sequence, 4);
    assert.equal(stored.terminal_event_id, "terminal");
    assert.deepEqual(stored.applied_idempotency_keys.sort(), ["late", "one", "two"]);
    assert.throws(() => writePrimaryRuntimeEventCursor({ ...current, run_id: "other-run" }), (error: unknown) => (error as { code?: string }).code === "runtime_cursor_identity_conflict");
  } finally {
    setJsonStorageBackend(previousBackend);
    if (previousSqlitePath === undefined) delete process.env.MY_MATE_SQLITE_PATH; else process.env.MY_MATE_SQLITE_PATH = previousSqlitePath;
    if (previousStorageBackend === undefined) delete process.env.MY_MATE_STORAGE_BACKEND; else process.env.MY_MATE_STORAGE_BACKEND = previousStorageBackend;
    if (previousHelperRuntime === undefined) delete process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME; else process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = previousHelperRuntime;
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
