import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  backfillWorkflowRuntimeFromJson,
  checkWorkflowRuntimeJsonParity,
  type WorkflowRuntimeJsonSource,
} from "../src/data-migrations/domain-backfills/workflow-runtime-backfill.js";
import type { WorkflowSqlDatabase } from "../src/relational/workflow/repository.js";

function source(): WorkflowRuntimeJsonSource {
  return {
    records: [
      {
        collection: "agent_dags", path: "agent-dags/workspace-1/dag-1.json", value: {
          dag_id: "dag-1", workspace_id: "workspace-1", session_id: "session-1", status: "running", revision: 3,
          created_at: "2026-08-17T00:00:00.000Z", updated_at: "2026-08-17T00:01:00.000Z",
          nodes: [
            { node_id: "research", status: "queued", binding_snapshot: { binding_id: "binding-1" } },
            { node_id: "review", status: "queued", binding_snapshot: { binding_id: "binding-2" } },
          ],
          edges: [{ edge_id: "edge-1", from_node_id: "research", to_node_id: "review", from_port: "result", to_port: "input" }],
        },
      },
      {
        collection: "agent_dag_events", path: "agent-dag-events/dag-1/0000000001-dag-event-1.json", value: {
          event_id: "dag-event-1", workspace_id: "workspace-1", dag_id: "dag-1", node_id: "research", sequence: 1,
          state_revision: 2, type: "node.started", payload: { input: "research" }, idempotency_key: "dag-start:research",
          created_at: "2026-08-17T00:01:00.000Z",
        },
      },
      {
        collection: "agent_tasks", path: "agent-tasks/workspace-1/task-2.json", value: {
          task_id: "task-2", workspace_id: "workspace-1", dag_id: "dag-1", dag_run_id: null, node_id: "review",
          parent_task_id: null, depth: 0, status: "queued", title: "Review", objective: "Review research",
          assigned_agent_run_id: null, idempotency_key: "task:review", context: {}, expected_output: {},
          binding_snapshot: {}, permission_ceiling: {}, budget: {}, created_at: "2026-08-17T00:02:00.000Z", updated_at: "2026-08-17T00:02:00.000Z",
        },
      },
      {
        collection: "agent_dag_gates", path: "agent-dag-gates/workspace-1/gate-1.json", value: {
          gate_id: "gate-1", workspace_id: "workspace-1", dag_id: "dag-1", node_id: "review", task_id: "task-2",
          gate_type: "approval", status: "pending", prompt: "Review", input_schema: {}, response: null,
          auto_resume: true, created_at: "2026-08-17T00:02:00.000Z", resolved_at: null, resolved_by: null,
        },
      },
      {
        collection: "agent_runs", path: "agent-runs/agent-run-1.json", value: {
          agent_run_id: "agent-run-1", workspace_id: "workspace-1", kind: "workflow_node", status: "running",
          workflow_run_id: "dag-1", node_run_id: "research", attempt: 1, binding_snapshot: { binding_id: "binding-1" },
          input_digest: null, output_digest: null, error_code: null, error_message: null, metadata: { attempt: "first" },
          created_at: "2026-08-17T00:01:00.000Z", started_at: "2026-08-17T00:01:00.000Z", finished_at: null,
        },
      },
      {
        collection: "agent_run_events", path: "agent-run-events/agent-run-1/0000000001-agent-event-1.json", value: {
          event_id: "agent-event-1", workspace_id: "workspace-1", dag_id: "dag-1", node_id: "research", task_id: "task-1",
          agent_run_id: "agent-run-1", child_session_id: null, orchestration_event_id: "dag-event-1", sequence: 1,
          type: "agent.started", status: "running", summary: "started", payload: {}, idempotency_key: "agent-start:1",
          created_at: "2026-08-17T00:01:00.000Z",
        },
      },
      {
        collection: "node_runs", path: "node-runs/run-legacy/node-run-legacy.json", value: {
          node_run_id: "node-run-legacy", run_id: "run-legacy", status: "running", attempt: 2,
          progress: { percent: 40, message: "working", updated_at: "2026-08-17T00:03:00.000Z" },
          started_at: "2026-08-17T00:03:00.000Z", finished_at: null,
        },
      },
      {
        collection: "runtime_workers", path: "runtime-workers/worker-1.json", value: {
          worker_id: "worker-1", status: "busy", version: "1", capabilities: ["node"], supported_harnesses: ["local"],
          active_job_id: "job-1", expected_at: null, registered_at: "2026-08-17T00:03:00.000Z",
          last_heartbeat_at: "2026-08-17T00:03:10.000Z", disconnected_at: null, released_at: null, metadata: {},
        },
      },
      {
        collection: "runtime_jobs", path: "runtime-jobs/run-legacy/job-1.json", value: {
          job_id: "job-1", run_id: "run-legacy", node_run_id: "node-run-legacy", attempt: 2, dispatch_sequence: 1,
          status: "running", worker_id: "worker-1", lease_id: null, target_kind: "local", agent_runtime: "local",
          runtime_agent_ref: null, created_at: "2026-08-17T00:03:00.000Z", accepted_at: "2026-08-17T00:03:02.000Z",
          finished_at: null, last_event_id: null, last_error: null, compatibility: { adapter_kind: null, dispatch_id: null, provider_refs: {} }, job: {},
        },
      },
      {
        collection: "worker_evidence", path: "worker-evidence/run-legacy/evidence-1.json", value: {
          evidence_id: "evidence-1", run_id: "run-legacy", node_run_id: "node-run-legacy", job_id: "job-1", worker_id: "worker-1",
          kind: "stdout", summary: "ok", storage_uri: null, inline_payload: { output: "ok" }, redaction_status: "not_required",
          created_at: "2026-08-17T00:03:05.000Z",
        },
      },
      {
        collection: "worker_leases", path: "worker-leases/run-legacy/lease-1.json", value: {
          lease_id: "lease-1", job_id: "job-1", worker_id: "worker-1", run_id: "run-legacy", node_run_id: "node-run-legacy",
          target_kind: "local", status: "active", container_id: "container-1", execution_ref: null,
          acquired_at: "2026-08-17T00:03:02.000Z", last_heartbeat_at: "2026-08-17T00:03:10.000Z",
          expires_at: "2026-08-17T00:13:10.000Z", released_at: null, release_reason: null, last_error: null, metadata: {},
        },
      },
      {
        collection: "runtime_event_cursors", path: "runtime-event-cursors/job-1.json", value: {
          job_id: "job-1", run_id: "run-legacy", node_run_id: "node-run-legacy", last_sequence: 4,
          terminal_event_id: null, applied_idempotency_keys: ["event:1", "event:4"], ignored_event_count: 2,
          updated_at: "2026-08-17T00:03:11.000Z",
        },
      },
      {
        collection: "runtime_human_gates", path: "runtime-human-gates/run-legacy/gate-runtime-1.json", value: {
          gate_id: "gate-runtime-1", kind: "approval", status: "suspended", transport: "worker_native",
          run_id: "run-legacy", node_run_id: "node-run-legacy", job_id: "job-1", worker_id: "worker-1",
          summary: "Approve deployment", input_schema: { type: "object" }, request_payload: { environment: "test" }, response_payload: null,
          requested_at: "2026-08-17T00:03:12.000Z", suspended_at: "2026-08-17T00:03:13.000Z", resolved_at: null,
          control_id: "control-1", last_error: null,
        },
      },
    ],
  };
}

test("workflow/runtime JSON backfill preserves source identities and is idempotent", () => {
  const database = new DatabaseSync(":memory:") as unknown as WorkflowSqlDatabase & { close(): void; prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined } };
  const input = source();
  const before = structuredClone(input);
  try {
    const first = backfillWorkflowRuntimeFromJson(database, input);
    assert.equal(first.quarantined.length, 0);
    assert.equal(first.migrated.agent_dags, 1);
    assert.equal(first.migrated.agent_dag_nodes, 2);
    assert.equal(first.migrated.agent_dag_edges, 1);
    assert.equal(first.migrated.runtime_jobs, 1);
    assert.equal(first.migrated.worker_leases, 1);
    assert.equal(first.migrated.runtime_event_cursors, 1);
    assert.equal(first.migrated.runtime_human_gates, 1);
    assert.equal(database.prepare("SELECT workflow_run_id FROM relational_workflow_runs WHERE workflow_run_id = 'dag-1'").get()?.workflow_run_id, "dag-1");
    assert.equal(database.prepare("SELECT node_run_id FROM relational_node_runs WHERE node_run_id = 'node-run-legacy'").get()?.node_run_id, "node-run-legacy");
    assert.deepEqual(input, before, "backfill must not mutate JSON source records");

    const second = backfillWorkflowRuntimeFromJson(database, input);
    assert.equal(Object.values(second.migrated).reduce((total, value) => total + value, 0), 0);
    assert.ok(second.alreadyPresent.agent_dags >= 1);
    const parity = checkWorkflowRuntimeJsonParity(database, input);
    assert.equal(parity.ok, true, JSON.stringify(parity));
  } finally {
    database.close();
  }
});

test("workflow/runtime backfill quarantines malformed and orphaned records", () => {
  const database = new DatabaseSync(":memory:") as unknown as WorkflowSqlDatabase & { close(): void };
  try {
    const report = backfillWorkflowRuntimeFromJson(database, {
      records: [
        { collection: "agent_dag_events", path: "bad-event.json", value: { event_id: "bad" } },
        { collection: "runtime_jobs", path: "orphan-job.json", value: { job_id: "job-orphan", run_id: "run-x", node_run_id: "missing", status: "queued" } },
        { collection: "worker_leases", path: "lease.json", value: { lease_id: "lease-1", job_id: "job-orphan", status: "active" } },
      ],
      readFailures: [{ collection: "agent_dags", path: "corrupt.json", error: "Unexpected token" }],
    });
    assert.deepEqual(report.quarantined.map((item) => item.code).sort(), ["malformed", "malformed", "orphan", "source_read_failed"]);
    assert.ok(report.quarantined.some((item) => item.path === "lease.json" && item.code === "malformed"));
  } finally {
    database.close();
  }
});

test("workflow/runtime backfill preserves released filesystem fences and fails closed on active DAG ownership", () => {
  const database = new DatabaseSync(":memory:") as unknown as WorkflowSqlDatabase & { close(): void; prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined } };
  const dag = {
    dag_id: "dag-lease", workspace_id: "workspace-lease", session_id: "session-lease", status: "ready", revision: 1,
    created_at: "2026-08-17T00:00:00.000Z", updated_at: "2026-08-17T00:00:00.000Z", nodes: [], edges: [],
  };
  try {
    const released = backfillWorkflowRuntimeFromJson(database, { records: [
      { collection: "agent_dags", path: "agent-dags/workspace-lease/dag-lease.json", value: dag },
      { collection: "agent_dag_lease_fences", path: "agent-dag-leases/workspace-lease/dag-lease.fence.json", value: { schema_version: 1, fencing_token: 7 } },
      { collection: "agent_dag_execution_leases", path: "agent-dag-leases/workspace-lease/dag-lease.json", value: { schema_version: 1, lease_id: "released-lease", fencing_token: 6, workspace_id: "workspace-lease", dag_id: "dag-lease", owner_id: "runner", status: "released", acquired_at: "2026-08-17T00:00:00.000Z", heartbeat_at: "2026-08-17T00:00:01.000Z", expires_at: "2026-08-17T00:00:02.000Z", cancel_requested_at: null, cancel_reason: null } },
    ] });
    assert.equal(released.quarantined.length, 0);
    assert.equal(database.prepare("SELECT MAX(fencing_token) AS token FROM relational_agent_dag_execution_leases WHERE dag_id='dag-lease'").get()?.token, 7);

    const active = backfillWorkflowRuntimeFromJson(database, { records: [
      { collection: "agent_dags", path: "agent-dags/workspace-lease/dag-active.json", value: { ...dag, dag_id: "dag-active" } },
      { collection: "agent_dag_execution_leases", path: "agent-dag-leases/workspace-lease/dag-active.json", value: { schema_version: 1, lease_id: "active-lease", fencing_token: 1, workspace_id: "workspace-lease", dag_id: "dag-active", owner_id: "runner", status: "active", acquired_at: "2026-08-17T00:00:00.000Z", heartbeat_at: "2026-08-17T00:00:01.000Z", expires_at: "2099-08-17T00:00:02.000Z", cancel_requested_at: null, cancel_reason: null } },
    ] });
    assert.equal(active.quarantined.some((item) => item.collection === "agent_dag_execution_leases" && /blocks relational-primary/u.test(item.detail)), true);
  } finally {
    database.close();
  }
});

test("workflow/runtime parity retains duplicate legacy source paths", () => {
  const database = new DatabaseSync(":memory:") as unknown as WorkflowSqlDatabase & { close(): void };
  const input = source();
  const original = input.records.find((record) => record.collection === "agent_dag_events")!;
  input.records.push({
    ...original,
    path: "agent-dag-events/dag-1/retry-copy.json",
    value: { ...(original.value as Record<string, unknown>), payload: { retry_copy: true } },
  });
  try {
    const report = backfillWorkflowRuntimeFromJson(database, input);
    assert.equal(report.quarantined.length, 0);
    const parity = checkWorkflowRuntimeJsonParity(database, input);
    assert.equal(parity.ok, true, JSON.stringify(parity));
    assert.equal(database.prepare("SELECT count(*) AS count FROM relational_workflow_legacy_sources WHERE collection='agent_dag_events'").get()?.count, 2);
  } finally {
    database.close();
  }
});

test("workflow/runtime parity detects a missing legacy sidecar before simulated repair", () => {
  const database = new DatabaseSync(":memory:") as unknown as WorkflowSqlDatabase & { close(): void; prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined; run(...args: unknown[]): unknown } };
  const input = source();
  try {
    const report = backfillWorkflowRuntimeFromJson(database, input);
    assert.equal(report.quarantined.length, 0);
    database.prepare("DELETE FROM relational_workflow_legacy_sources WHERE collection='agent_dags'").run();
    const parity = checkWorkflowRuntimeJsonParity(database, input);
    assert.equal(parity.ok, false);
    assert.ok(parity.mismatches.some((item) => item.entity === "agent_dags" && item.key.includes("agent-dags")));
  } finally {
    database.close();
  }
});

test("workflow/runtime retains event and worker facts whose envelopes were pruned", () => {
  const database = new DatabaseSync(":memory:") as unknown as WorkflowSqlDatabase & { close(): void; prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined } };
  try {
    const report = backfillWorkflowRuntimeFromJson(database, { records: [
      { collection: "agent_run_events", path: "agent-run-events/pruned/0001.json", value: { event_id: "event-pruned", workspace_id: "default", agent_run_id: "run-pruned", sequence: 1, type: "agent.progress", status: "completed", summary: "retained", payload: {}, created_at: "2026-08-18T00:00:00.000Z" } },
      { collection: "worker_evidence", path: "worker-evidence/pruned/evidence.json", value: { evidence_id: "evidence-pruned", run_id: "run-pruned", node_run_id: "node-pruned", job_id: "job-pruned", worker_id: "worker-pruned", kind: "log", created_at: "2026-08-18T00:00:00.000Z" } },
      { collection: "runtime_event_cursors", path: "runtime-event-cursors/job-pruned.json", value: { job_id: "job-pruned", run_id: "run-pruned", node_run_id: "node-pruned", last_sequence: 1, ignored_event_count: 0, applied_idempotency_keys: [], updated_at: "2026-08-18T00:00:00.000Z" } },
    ] });
    assert.equal(report.quarantined.length, 0, JSON.stringify(report.quarantined));
    assert.equal(database.prepare("SELECT count(*) AS count FROM relational_agent_run_events").get()?.count, 1);
    assert.equal(database.prepare("SELECT count(*) AS count FROM relational_worker_evidence").get()?.count, 1);
    assert.equal(database.prepare("SELECT count(*) AS count FROM relational_runtime_event_cursor_records").get()?.count, 1);
  } finally {
    database.close();
  }
});

test("workflow/runtime marks retained internal parents so primary DTO readers can exclude them", () => {
  const database = new DatabaseSync(":memory:") as unknown as WorkflowSqlDatabase & { close(): void; prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined } };
  const timestamp = "2026-08-18T00:00:00.000Z";
  try {
    const report = backfillWorkflowRuntimeFromJson(database, { records: [
      { collection: "agent_dag_events", path: "agent-dag-events/pruned/0001.json", value: { event_id: "dag-event-pruned", workspace_id: "default", dag_id: "dag-pruned", node_id: "node-pruned", sequence: 1, state_revision: 1, type: "node.completed", payload: {}, created_at: timestamp } },
      { collection: "agent_run_events", path: "agent-run-events/pruned/0001.json", value: { event_id: "run-event-pruned", workspace_id: "default", agent_run_id: "agent-run-pruned", sequence: 1, type: "agent.progress", status: "completed", summary: "retained", payload: {}, created_at: timestamp } },
      { collection: "worker_leases", path: "worker-leases/pruned/lease.json", value: { lease_id: "lease-pruned", job_id: "job-pruned", worker_id: "worker-pruned", run_id: "run-pruned", node_run_id: "node-pruned-runtime", target_kind: "docker", status: "released", acquired_at: timestamp, last_heartbeat_at: timestamp, expires_at: timestamp, released_at: timestamp, release_reason: "retained", metadata: {} } },
    ] });
    assert.equal(report.quarantined.length, 0, JSON.stringify(report.quarantined));
    for (const [table, idColumn, id, envelopeColumn] of [
      ["relational_agent_dags", "dag_id", "dag-pruned", "state_json"],
      ["relational_agent_runs", "agent_run_id", "agent-run-pruned", "metadata_json"],
      ["relational_node_runs", "node_run_id", "node-pruned-runtime", "metadata_json"],
      ["relational_runtime_jobs", "job_id", "job-pruned", "payload_json"],
      ["relational_runtime_workers", "worker_id", "worker-pruned", "metadata_json"],
    ] as const) {
      const row = database.prepare(`SELECT ${envelopeColumn} AS envelope FROM ${table} WHERE ${idColumn}=?`).get(id);
      assert.equal((JSON.parse(String(row?.envelope)) as Record<string, unknown>).legacy_placeholder === true ||
        (JSON.parse(String(row?.envelope)) as Record<string, unknown>).legacy_runtime_topology === true, true, table);
    }
  } finally {
    database.close();
  }
});
