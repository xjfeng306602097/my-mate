import assert from "node:assert/strict";
import test from "node:test";

import {
  collectWorkflowDags,
  collectWorkflowDagsByRoot,
  decodeWorkflowRunCursor,
  paginateWorkflowRunRoots,
  projectTaskActivityEvents,
  projectWorkflowRunSummary,
  workflowNodeStatus,
  workflowRunStatus,
} from "../src/workflow-run-projection.js";
import type {
  AgentDagEventRecord,
  AgentDagGateRecord,
  AgentDagRecord,
  AgentResultRecord,
  AgentRunRecord,
} from "../src/types.js";

const binding = {
  agent_id: "worker",
  agent_name: "Worker",
} as AgentDagRecord["orchestrator_binding"];

function dag(input: {
  id: string;
  status?: AgentDagRecord["status"];
  parentId?: string | null;
  updatedAt?: string;
  nodeStatus?: AgentDagRecord["nodes"][number]["status"];
  title?: string;
}): AgentDagRecord {
  return {
    schema_version: 1,
    dag_id: input.id,
    workspace_id: "default",
    session_id: "session-1",
    workspace_binding_id: null,
    source_message_id: "message-1",
    idempotency_key: input.id,
    team_id: null,
    title: input.title || "Release workflow",
    objective: "Ship the release.",
    status: input.status || "running",
    orchestrator_binding: binding,
    parent_dag_id: input.parentId || null,
    delegation_depth: input.parentId ? 1 : 0,
    nodes: [{
      node_id: "build",
      name: input.parentId ? "Child build" : "Build",
      task_id: `task-${input.id}`,
      binding_snapshot: binding,
      role: "worker",
      kind: "agent_task",
      depends_on: [],
      join_policy: "all",
      join_quorum: null,
      condition: null,
      state_input: {},
      state_output: [],
      human_gate: null,
      loop: null,
      retry_policy: { max_attempts: 3, backoff_seconds: 0 },
      status: input.nodeStatus || "running",
      reviewer_node_id: null,
      metadata: {},
    }],
    edges: [],
    state_schema: {},
    state: {},
    state_revision: 1,
    policy: {} as AgentDagRecord["policy"],
    budget_usage: { agent_runs: 0, tool_rounds: 0, runtime_seconds: 0, tokens: 0, estimated_cost_usd: 0, cost_status: "complete" },
    revision: 1,
    created_by: "test",
    created_at: "2026-08-16T08:00:00.000Z",
    updated_at: input.updatedAt || "2026-08-16T08:10:00.000Z",
  };
}

function run(input: { id: string; dagId: string; attempt: number; status?: AgentRunRecord["status"]; finishedAt?: string | null }): AgentRunRecord {
  return {
    agent_run_id: input.id,
    workspace_id: "default",
    kind: "delegation",
    status: input.status || "running",
    binding_snapshot: binding,
    session_id: "child-session",
    workflow_run_id: input.dagId,
    node_run_id: "build",
    schedule_id: null,
    schedule_run_id: null,
    parent_agent_run_id: null,
    attempt: input.attempt,
    execution_origin: input.attempt > 1 ? "retry" : "initial",
    input_digest: null,
    output_digest: null,
    error_code: null,
    error_message: null,
    created_at: `2026-08-16T08:0${input.attempt}:00.000Z`,
    started_at: `2026-08-16T08:0${input.attempt}:00.000Z`,
    finished_at: input.finishedAt === undefined ? null : input.finishedAt,
    metadata: {},
  };
}

test("Workflow Run projection is a bounded view over one root DAG and keeps retries as attempts", () => {
  const root = dag({ id: "dag-root", status: "waiting_human", nodeStatus: "blocked" });
  const child = dag({ id: "dag-child", parentId: root.dag_id, status: "completed", nodeStatus: "completed" });
  const attempts = [
    run({ id: "run-1", dagId: root.dag_id, attempt: 1, status: "failed", finishedAt: "2026-08-16T08:02:00.000Z" }),
    run({ id: "run-2", dagId: root.dag_id, attempt: 2 }),
    run({ id: "run-child", dagId: child.dag_id, attempt: 1, status: "completed", finishedAt: "2026-08-16T08:04:00.000Z" }),
  ];
  const gate = {
    gate_id: "gate-1", workspace_id: "default", dag_id: root.dag_id, node_id: "build", task_id: "task-dag-root",
    gate_type: "input", status: "pending", prompt: "Choose whether to accept the partial result.", input_schema: {}, response: null,
    auto_resume: true, created_at: "2026-08-16T08:09:00.000Z", resolved_at: null, resolved_by: null,
  } satisfies AgentDagGateRecord;
  const result = {
    result_id: "result-child", task_id: "task-dag-child", agent_run_id: "run-child", status: "completed",
    summary: "The child build completed.", output: {}, artifact_refs: [],
    verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null,
    created_at: "2026-08-16T08:04:00.000Z",
  } satisfies AgentResultRecord;

  const projected = projectWorkflowRunSummary({
    rootDag: root,
    dags: [root, child],
    proposalId: "proposal-1",
    agentRuns: attempts,
    gates: [gate],
    results: [result],
  });

  assert.equal(projected.workflow_run_id, root.dag_id);
  assert.equal(projected.status, "waiting_human");
  assert.equal(projected.child_dag_count, 1);
  assert.equal(projected.node_summaries.length, 2);
  assert.equal(projected.node_summaries.find((node) => node.dag_id === root.dag_id)?.attempt_count, 2);
  assert.equal(projected.attempt_count, 3);
  assert.equal(projected.progress.total, 2);
  assert.equal(projected.progress.queued, 0);
  assert.equal(projected.progress.running, 0);
  assert.equal(projected.progress.waiting, 1);
  assert.equal(projected.progress.completed, 1);
  assert.equal(projected.progress.failed, 0);
  assert.equal(projected.progress.cancelled, 0);
  assert.equal(projected.progress.skipped, 0);
  assert.equal(projected.current_blocker, gate.prompt);
  assert.equal(projected.next_action, "Provide the requested input.");
  assert.equal(projected.result_summary, result.summary);
  assert.match(projected.endpoints.detail, /\/sessions\/session-1\/workflow-runs\/dag-root$/);
});

test("status mapping has one product vocabulary without changing runtime status", () => {
  assert.equal(workflowRunStatus("completed"), "completed");
  assert.equal(workflowRunStatus("paused"), "waiting_human");
  assert.equal(workflowNodeStatus("completed"), "completed");
  assert.equal(workflowNodeStatus("blocked"), "waiting_human");
  assert.equal(workflowNodeStatus("skipped"), "skipped");
});

test("Task Activity events have monotonic sequence and stable node lifecycle keys across retries", () => {
  const root = dag({ id: "dag-root", status: "completed", nodeStatus: "completed" });
  const attempts = [
    run({ id: "run-1", dagId: root.dag_id, attempt: 1, status: "failed", finishedAt: "2026-08-16T08:02:00.000Z" }),
    run({ id: "run-2", dagId: root.dag_id, attempt: 2, status: "completed", finishedAt: "2026-08-16T08:05:00.000Z" }),
  ];
  const dagEvent = {
    event_id: "dag-event-1", workspace_id: "default", dag_id: root.dag_id, sequence: 1, type: "node.completed", node_id: "build",
    state_revision: 1, payload: {}, idempotency_key: "node.completed:build", created_at: "2026-08-16T08:05:00.000Z",
  } satisfies AgentDagEventRecord;

  const events = projectTaskActivityEvents({ rootDag: root, agentRuns: attempts, dagEvents: [dagEvent] });
  assert.deepEqual(events.map((event) => event.sequence), events.map((_event, index) => index + 1));
  const attemptEvents = events.filter((event) => event.attempt_id);
  assert.deepEqual(new Set(attemptEvents.map((event) => event.lifecycle_key)), new Set([`node:${root.dag_id}:build`]));
  assert.equal(attemptEvents.some((event) => event.event_type === "attempt.retried"), true);
  assert.equal(events.filter((event) => event.event_id === "dag_event:dag-event-1").length, 1);
  assert.equal(events.at(-1)?.terminal, true);
});

test("Task Activity exposes checkpoint continuation provenance", () => {
  const root = dag({ id: "dag-root", status: "running" });
  const checkpoint = {
    checkpoint_id: "checkpoint-replay",
    workspace_id: root.workspace_id,
    session_id: root.session_id,
    status: "resumable",
    reason: "provider_interrupted",
    version: 2,
    progress_summary: "Provider stopped after the first tool round.",
    last_error_message: null,
    updated_at: "2026-08-16T08:11:00.000Z",
    created_at: "2026-08-16T08:10:00.000Z",
    continuation_mode: "synthetic_replay",
    reused_action_ids: ["action-a", "action-b"],
    continuation_source_checkpoint_id: "checkpoint-source",
    resume_from_checkpoint_id: "checkpoint-source",
    provider_message_format_version: 1,
  } as unknown as import("../src/types.js").TaskCheckpointRecord;
  const events = projectTaskActivityEvents({ rootDag: root, checkpoints: [checkpoint] });
  const event = events.find((item) => item.source_id === checkpoint.checkpoint_id);
  assert.ok(event);
  assert.equal(event?.checkpoint_continuation?.continuation_mode, "synthetic_replay");
  assert.deepEqual(event?.checkpoint_continuation?.reused_action_ids, ["action-a", "action-b"]);
  assert.equal(event?.checkpoint_continuation?.source_checkpoint_id, "checkpoint-source");
  assert.equal(event?.checkpoint_continuation?.provider_message_format_version, 1);
  assert.match(event?.summary || "", /Synthetic replay reused 2 completed actions/u);
});

test("Workflow Run cursor keeps active roots first and never collapses equal titles", () => {
  const completed = dag({ id: "dag-completed", status: "completed", nodeStatus: "completed", updatedAt: "2026-08-16T10:00:00.000Z" });
  const running = dag({ id: "dag-running", status: "running", updatedAt: "2026-08-16T09:00:00.000Z" });
  const failed = dag({ id: "dag-failed", status: "failed", nodeStatus: "failed", updatedAt: "2026-08-16T08:00:00.000Z" });
  const first = paginateWorkflowRunRoots({ roots: [completed, failed, running], limit: 2 });
  assert.deepEqual(first.items.map((item) => item.dag_id), [running.dag_id, completed.dag_id]);
  assert.equal(first.has_more, true);
  assert.ok(first.next_before);
  assert.equal(decodeWorkflowRunCursor(first.next_before!).workflow_run_id, completed.dag_id);
  const second = paginateWorkflowRunRoots({ roots: [completed, failed, running], limit: 2, before: first.next_before! });
  assert.deepEqual(second.items.map((item) => item.dag_id), [failed.dag_id]);
});

test("Workflow Run root collection reuses one parent index without changing each root tree", () => {
  const first = dag({ id: "dag-first" });
  const firstChild = dag({ id: "dag-first-child", parentId: first.dag_id });
  const second = dag({ id: "dag-second" });
  const secondChild = dag({ id: "dag-second-child", parentId: second.dag_id });
  const sessionDags = [first, firstChild, second, secondChild];

  const collected = collectWorkflowDagsByRoot([first, second], sessionDags);
  assert.deepEqual(collected.get(first.dag_id)?.map((item) => item.dag_id), collectWorkflowDags(first, sessionDags).map((item) => item.dag_id));
  assert.deepEqual(collected.get(second.dag_id)?.map((item) => item.dag_id), collectWorkflowDags(second, sessionDags).map((item) => item.dag_id));
});
