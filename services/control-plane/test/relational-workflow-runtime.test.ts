import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { WorkflowInvariantError, WorkflowRuntimeRepository } from "../src/relational/workflow/index.js";

function fixture(): { database: DatabaseSync; repository: WorkflowRuntimeRepository } {
  const database = new DatabaseSync(":memory:");
  const repository = new WorkflowRuntimeRepository(database);
  repository.createWorkflowRun({ workflowRunId: "workflow-1", workspaceId: "workspace-1", status: "running" });
  repository.createDag({ dagId: "dag-1", workflowRunId: "workflow-1", workspaceId: "workspace-1", status: "running", revision: 1 });
  repository.addDagNode({ dagId: "dag-1", nodeId: "research", ordinal: 0, status: "pending" });
  repository.addDagNode({ dagId: "dag-1", nodeId: "review", ordinal: 1, status: "pending" });
  return { database, repository };
}

test("relational workflow schema enforces DAG ownership, topology and append-only events", () => {
  const { database, repository } = fixture();
  try {
    repository.addDagEdge({ dagId: "dag-1", fromNodeId: "research", toNodeId: "review", edgeKind: "depends_on" });
    assert.throws(
      () => repository.addDagEdge({ dagId: "dag-1", fromNodeId: "research", toNodeId: "missing", edgeKind: "depends_on" }),
      /FOREIGN KEY constraint failed/,
    );

    const first = repository.appendDagEvent({
      eventId: "event-1", dagId: "dag-1", nodeId: "research", stateRevision: 0,
      type: "node.ready", payload: { source: "test" }, idempotencyKey: "ready:research",
    });
    const retried = repository.appendDagEvent({
      eventId: "event-unreachable", dagId: "dag-1", nodeId: "research", stateRevision: 0,
      type: "node.ready", payload: { source: "test" }, idempotencyKey: "ready:research",
    });
    assert.deepEqual(first, { eventId: "event-1", sequence: 1, reused: false });
    assert.deepEqual(retried, { eventId: "event-1", sequence: 1, reused: true });
    assert.equal(repository.listDagEvents("dag-1").length, 1);
    assert.throws(
      () => database.prepare("UPDATE relational_agent_dag_events SET type = 'tampered' WHERE event_id = ?").run("event-1"),
      /append-only/,
    );
  } finally {
    database.close();
  }
});

test("DAG leases fence late writes and terminal checks reject active work", () => {
  const { database, repository } = fixture();
  try {
    const lease = repository.acquireDagNodeLease({
      leaseId: "lease-1", dagId: "dag-1", nodeId: "research", ownerId: "worker-a",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.deepEqual(lease, { leaseId: "lease-1", generation: 1, fencingToken: 1 });
    assert.equal(repository.acquireDagNodeLease({
      dagId: "dag-1", nodeId: "research", ownerId: "worker-b", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }), null);
    assert.throws(() => repository.assertDagCanBecomeTerminal("dag-1"), WorkflowInvariantError);
    assert.throws(
      () => repository.appendDagEvent({
        dagId: "dag-1", nodeId: "research", stateRevision: 1, type: "node.completed", payload: {}, idempotencyKey: "late",
        fence: { leaseId: "lease-1", fencingToken: 2 },
      }),
      (error: unknown) => error instanceof WorkflowInvariantError && error.code === "dag_lease_fenced",
    );
    assert.equal(repository.releaseDagNodeLease({ leaseId: "lease-1", dagId: "dag-1", nodeId: "research", fencingToken: 1 }), true);
    repository.assertDagCanBecomeTerminal("dag-1");
    assert.deepEqual(repository.createDagGate({
      gateId: "dag-gate-1", dagId: "dag-1", nodeId: "review", gateType: "human_review", idempotencyKey: "review:1",
    }), { gateId: "dag-gate-1", reused: false });
    assert.deepEqual(repository.createDagGate({
      gateId: "dag-gate-retry", dagId: "dag-1", nodeId: "review", gateType: "human_review", idempotencyKey: "review:1",
    }), { gateId: "dag-gate-1", reused: true });
    assert.equal(repository.resolveDagGate({ gateId: "dag-gate-1", decision: "approved", resolvedBy: "user-1" }), true);
    assert.equal(repository.resolveDagGate({ gateId: "dag-gate-1", decision: "approved", resolvedBy: "user-1" }), false);
  } finally {
    database.close();
  }
});

test("runtime jobs preserve node/run FKs, job idempotency, worker fence and evidence", () => {
  const { database, repository } = fixture();
  try {
    repository.createAgentRun({
      agentRunId: "agent-run-1", workflowRunId: "workflow-1", dagId: "dag-1", nodeId: "research",
      workspaceId: "workspace-1", kind: "workflow_node", status: "running", attempt: 1,
    });
    repository.createNodeRun({
      nodeRunId: "node-run-1", workflowRunId: "workflow-1", dagId: "dag-1", nodeId: "research", attempt: 1, status: "running",
    });
    repository.registerRuntimeWorker({ workerId: "worker-1", status: "ready", capacity: 2 });
    repository.createRuntimeJob({
      jobId: "job-1", nodeRunId: "node-run-1", workflowRunId: "workflow-1", dagId: "dag-1", nodeId: "research",
      dispatchSequence: 1, status: "queued", externalIdempotencyKey: "external:job-1",
    });
    assert.throws(() => repository.createRuntimeJob({
      jobId: "job-dup", nodeRunId: "node-run-1", workflowRunId: "workflow-1", dagId: "dag-1", nodeId: "research",
      dispatchSequence: 1, status: "queued",
    }), /UNIQUE constraint failed/);
    const lease = repository.acquireWorkerLease({
      leaseId: "worker-lease-1", jobId: "job-1", workerId: "worker-1", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.deepEqual(lease, { leaseId: "worker-lease-1", generation: 1, fencingToken: 1 });
    assert.equal(repository.acquireWorkerLease({
      jobId: "job-1", workerId: "worker-1", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }), null);

    const evidence = repository.appendWorkerEvidence({
      evidenceId: "evidence-1", jobId: "job-1", agentRunId: "agent-run-1", kind: "provider.response",
      digest: "a".repeat(64), payload: { tokens: 123 }, idempotencyKey: "provider-response:1",
    });
    assert.deepEqual(evidence, { evidenceId: "evidence-1", reused: false });
    assert.deepEqual(repository.appendWorkerEvidence({
      jobId: "job-1", kind: "provider.response", idempotencyKey: "provider-response:1",
    }), { evidenceId: "evidence-1", reused: true });
    assert.equal(repository.recordRuntimeSourceEvent({ jobId: "job-1", sourceKind: "worker", sourceEventId: "source-1" }), true);
    assert.equal(repository.recordRuntimeSourceEvent({ jobId: "job-1", sourceKind: "worker", sourceEventId: "source-1" }), false);
    repository.createRuntimeHumanGate({ gateId: "runtime-gate-1", jobId: "job-1" });
    assert.equal(repository.resolveRuntimeHumanGate({ gateId: "runtime-gate-1", decision: "approved", resolvedBy: "user-1" }), true);
    assert.throws(
      () => database.prepare("DELETE FROM relational_worker_evidence WHERE evidence_id = ?").run("evidence-1"),
      /append-only/,
    );
  } finally {
    database.close();
  }
});

test("orchestration schema preserves DAG-scoped leases and lossless task/message/evidence rows", () => {
  const { database, repository } = fixture();
  try {
    const now = new Date().toISOString();
    const lease = repository.acquireDagExecutionLease({
      leaseId: "dag-exec-lease-1", workspaceId: "workspace-1", dagId: "dag-1", ownerId: "runner-a", ttlMs: 60_000, acquiredAt: now,
    });
    assert.equal(lease?.fencingToken, 1);
    assert.equal(repository.acquireDagExecutionLease({
      workspaceId: "workspace-1", dagId: "dag-1", ownerId: "runner-b", ttlMs: 60_000,
    }), null);
    assert.equal(repository.assertDagExecutionLeaseFence({ leaseId: "dag-exec-lease-1", dagId: "dag-1", fencingToken: 1 }), true);

    repository.createAgentRun({
      agentRunId: "agent-run-orchestration", workflowRunId: "workflow-1", dagId: "dag-1", nodeId: "research",
      workspaceId: "workspace-1", kind: "workflow_node", status: "running", attempt: 1,
    });
    assert.deepEqual(repository.appendDagEvidence({
      evidenceId: "dag-evidence-1", workspaceId: "workspace-1", dagId: "dag-1", nodeId: "research", kind: "output",
      captureStatus: "externalized", contentDigest: "sha256:" + "a".repeat(64),
      contentRef: "agent-dag-evidence:sha256:" + "a".repeat(64), serializedValue: '{"result":"ok"}', sizeBytes: 15,
      redactionStatus: "redacted", capturedAt: now,
    }), { evidenceId: "dag-evidence-1", reused: false });
    assert.equal(repository.getDagEvidence("dag-1", "sha256:" + "a".repeat(64))?.serialized_value, '{"result":"ok"}');

    database.prepare(`
      INSERT INTO relational_agent_tasks
        (task_id, workspace_id, dag_id, node_id, depth, status, title, objective, idempotency_key, record_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, 0, 'queued', ?, ?, ?, ?, ?, ?)
    `).run("task-1", "workspace-1", "dag-1", "research", "Research", "Research the topic", "task:1", '{"task_id":"task-1","context":{"full":true}}', now, now);
    database.prepare(`
      INSERT INTO relational_agent_messages
        (message_id, workspace_id, dag_id, task_id, message_type, correlation_id, idempotency_key, payload_json, artifact_refs_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-1", "workspace-1", "dag-1", "task-1", "task.request", "task-1", "message:1", '{"title":"Research"}', '[]', now);
    assert.equal(database.prepare("SELECT json_extract(record_json, '$.context.full') AS full FROM relational_agent_tasks WHERE task_id = ?").get("task-1")?.full, 1);
    assert.throws(() => database.prepare("DELETE FROM relational_agent_messages WHERE message_id = ?").run("message-1"), /append-only/);
    assert.throws(() => database.prepare("DELETE FROM relational_agent_dag_evidence WHERE evidence_id = ?").run("dag-evidence-1"), /append-only/);
  } finally {
    database.close();
  }
});
