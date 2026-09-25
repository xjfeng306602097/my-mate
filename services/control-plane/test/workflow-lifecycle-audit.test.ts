import assert from "node:assert/strict";
import test from "node:test";

import { auditWorkflowLifecycle } from "../src/workflow-lifecycle-audit.js";
import type { AgentDagExecutionLease } from "../src/agent-dag-lease-store.js";
import type { AgentDagGateRecord, AgentDagRecord, AgentRunRecord, TaskCheckpointRecord } from "../src/types.js";
import type { RuntimeWorkspaceChangeSet } from "../src/runtime/workspace-change-set.js";

const binding = { agent_id: "agent", agent_name: "Agent" } as AgentDagRecord["orchestrator_binding"];

function makeDag(status: AgentDagRecord["status"], nodeStatus: AgentDagRecord["nodes"][number]["status"]): AgentDagRecord {
  return {
    schema_version: 1, dag_id: "dag-audit", workspace_id: "default", session_id: "session-audit",
    workspace_binding_id: null, source_message_id: "message-audit", idempotency_key: "audit", team_id: null,
    title: "Audit workflow", objective: "Audit closure.", status, orchestrator_binding: binding, parent_dag_id: null,
    delegation_depth: 0,
    nodes: [{
      node_id: "node-audit", name: "Audit node", task_id: "task-audit", binding_snapshot: binding,
      role: "worker", kind: "agent_task", depends_on: [], join_policy: "all", join_quorum: null,
      condition: null, state_input: {}, state_output: [], human_gate: null, loop: null,
      retry_policy: { max_attempts: 2, backoff_seconds: 0 }, status: nodeStatus, reviewer_node_id: null, metadata: {},
    }],
    edges: [], state_schema: {}, state: {}, state_revision: 1, policy: {} as AgentDagRecord["policy"],
    budget_usage: { agent_runs: 1, tool_rounds: 0, runtime_seconds: 0, tokens: 0, estimated_cost_usd: 0, cost_status: "complete" },
    revision: 1, created_by: "test", created_at: "2026-08-16T08:00:00.000Z", updated_at: "2026-08-16T08:10:00.000Z",
  };
}

function makeRun(status: AgentRunRecord["status"], finishedAt: string | null): AgentRunRecord {
  return {
    agent_run_id: "run-audit", workspace_id: "default", kind: "delegation", status, binding_snapshot: binding,
    session_id: "child-audit", workflow_run_id: "dag-audit", node_run_id: "node-audit", schedule_id: null,
    schedule_run_id: null, parent_agent_run_id: null, attempt: 1, execution_origin: "initial",
    input_digest: null, output_digest: null, error_code: null, error_message: null,
    created_at: "2026-08-16T08:01:00.000Z", started_at: "2026-08-16T08:01:00.000Z", finished_at: finishedAt, metadata: {},
  };
}

test("clean terminal Workflow satisfies lifecycle invariants", () => {
  const report = auditWorkflowLifecycle({
    rootDag: makeDag("completed", "completed"),
    agentRuns: [makeRun("completed", "2026-08-16T08:09:00.000Z")],
    now: "2026-08-16T08:20:00.000Z",
  });
  assert.equal(report.valid, true);
  assert.deepEqual(report.issues, []);
  assert.equal(report.observed.active_attempt_count, 0);
});

test("terminal Workflow reports every live lifecycle residue without auto-mutating it", () => {
  const dag = makeDag("failed", "running");
  const lease = {
    schema_version: 1, lease_id: "lease-audit", fencing_token: 1, workspace_id: "default", dag_id: dag.dag_id,
    owner_id: "test", acquired_at: "2026-08-16T08:00:00.000Z", heartbeat_at: "2026-08-16T08:09:00.000Z",
    expires_at: "2026-08-16T09:00:00.000Z", status: "active", cancel_requested_at: null, cancel_reason: null,
  } satisfies AgentDagExecutionLease;
  const gate = {
    gate_id: "gate-audit", workspace_id: "default", dag_id: dag.dag_id, node_id: "node-audit", task_id: "task-audit",
    gate_type: "approval", status: "pending", prompt: "Approve", input_schema: {}, response: null, auto_resume: true,
    created_at: "2026-08-16T08:05:00.000Z", resolved_at: null, resolved_by: null,
  } satisfies AgentDagGateRecord;
  const changeSet = {
    schema_version: 1, change_set_id: "change-audit", run_id: "run-audit", node_run_id: "node-audit", job_id: "job-audit",
    source_root: "C:/source", sandbox_root: "C:/sandbox", status: "pending", changes: [], blocked_reason: null,
    created_at: "2026-08-16T08:04:00.000Z", resolved_at: null, resolved_by: null, resolution_comment: null,
    apply_idempotency: { idempotency_key: "apply", request_digest: "digest", status: "in_progress", terminal_response: null, updated_at: "2026-08-16T08:09:00.000Z" },
  } satisfies RuntimeWorkspaceChangeSet;
  const checkpoint = {
    checkpoint_id: "checkpoint-audit", status: "resumable", auto_resume_eligible: true, resume_attempts: 0, max_resume_attempts: 2,
  } as TaskCheckpointRecord;

  const report = auditWorkflowLifecycle({
    rootDag: dag,
    agentRuns: [makeRun("running", null)],
    gates: [gate],
    leases: [lease],
    changeSets: [changeSet],
    checkpoints: [checkpoint],
    now: "2026-08-16T08:20:00.000Z",
  });
  const codes = new Set(report.issues.map((issue) => issue.code));
  assert.equal(report.valid, false);
  assert.equal(codes.has("terminal_active_lease"), true);
  assert.equal(codes.has("terminal_nonterminal_node"), true);
  assert.equal(codes.has("terminal_active_attempt"), true);
  assert.equal(codes.has("terminal_pending_gate"), true);
  assert.equal(codes.has("terminal_workspace_apply_in_progress"), true);
  assert.equal(codes.has("terminal_auto_resume_checkpoint"), true);
  assert.equal(report.issues.every((issue) => issue.auto_recoverable === false), true);
});

test("waiting_human must have an explainable blocker", () => {
  const unexplained = auditWorkflowLifecycle({ rootDag: makeDag("waiting_human", "blocked") });
  assert.equal(unexplained.issues.some((issue) => issue.code === "waiting_human_without_blocker"), true);
  const gate = {
    gate_id: "gate-wait", workspace_id: "default", dag_id: "dag-audit", node_id: "node-audit", task_id: "task-audit",
    gate_type: "input", status: "pending", prompt: "Provide input", input_schema: {}, response: null, auto_resume: true,
    created_at: "2026-08-16T08:05:00.000Z", resolved_at: null, resolved_by: null,
  } satisfies AgentDagGateRecord;
  const explained = auditWorkflowLifecycle({ rootDag: makeDag("waiting_human", "blocked"), gates: [gate] });
  assert.equal(explained.issues.some((issue) => issue.code === "waiting_human_without_blocker"), false);
});

test("a finished waiting attempt is historical while an unfinished waiting attempt remains active", () => {
  const gate = {
    gate_id: "gate-finished-wait", workspace_id: "default", dag_id: "dag-audit", node_id: "node-audit", task_id: "task-audit",
    gate_type: "input", status: "pending", prompt: "Provide input", input_schema: {}, response: null, auto_resume: true,
    created_at: "2026-08-16T08:05:00.000Z", resolved_at: null, resolved_by: null,
  } satisfies AgentDagGateRecord;

  const finished = auditWorkflowLifecycle({
    rootDag: makeDag("waiting_human", "blocked"),
    agentRuns: [makeRun("waiting_human", "2026-08-16T08:09:00.000Z")],
    gates: [gate],
  });
  assert.equal(finished.valid, true);
  assert.equal(finished.observed.active_attempt_count, 0);
  assert.equal(finished.issues.some((issue) => issue.code === "active_attempt_has_finished_at"), false);

  const suspended = auditWorkflowLifecycle({
    rootDag: makeDag("waiting_human", "blocked"),
    agentRuns: [makeRun("waiting_human", null)],
    gates: [gate],
  });
  assert.equal(suspended.valid, true);
  assert.equal(suspended.observed.active_attempt_count, 1);
});

test("running attempts cannot carry a finished boundary", () => {
  const report = auditWorkflowLifecycle({
    rootDag: makeDag("running", "running"),
    agentRuns: [makeRun("running", "2026-08-16T08:09:00.000Z")],
  });
  assert.equal(report.valid, false);
  assert.equal(report.issues.some((issue) => issue.code === "active_attempt_has_finished_at"), true);
});
