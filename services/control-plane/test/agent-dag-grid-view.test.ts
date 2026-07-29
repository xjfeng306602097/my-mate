import assert from "node:assert/strict";
import test from "node:test";
import { projectAgentDagRunGrid } from "../src/agent-dag-grid-view.js";
import type {
  AgentBindingSnapshot,
  AgentDagNode,
  AgentDagRecord,
  AgentResultRecord,
  AgentRunRecord,
  AgentTaskRecord,
} from "../src/types.js";

const binding = {
  agent_id: "frontend",
  agent_name: "Frontend Agent",
  model: "test-model",
} as AgentBindingSnapshot;

function node(id: string, definitionId: string, status: AgentDagNode["status"] = "completed"): AgentDagNode {
  return {
    node_id: id,
    name: definitionId === "build" ? "Build UI" : "Review",
    task_id: `task_${id}`,
    binding_snapshot: binding,
    role: "worker",
    kind: definitionId === "review" ? "reviewer" : "agent_task",
    depends_on: [],
    join_policy: "all",
    join_quorum: null,
    condition: null,
    state_input: {},
    state_output: [],
    human_gate: null,
    loop: null,
    retry_policy: { max_attempts: 2, backoff_seconds: 0 },
    status,
    reviewer_node_id: null,
    metadata: { definition_node_id: definitionId },
  };
}

function dag(id: string, nodes: AgentDagNode[], createdAt: string): AgentDagRecord {
  return {
    dag_id: id,
    session_id: `session_${id}`,
    title: "Product delivery",
    status: nodes.some((item) => item.status === "failed") ? "failed" : "completed",
    nodes,
    created_at: createdAt,
    updated_at: createdAt,
    parent_dag_id: null,
    state_revision: 0,
  } as AgentDagRecord;
}

function task(dagId: string, dagNode: AgentDagNode): AgentTaskRecord {
  return {
    task_id: dagNode.task_id,
    dag_id: dagId,
    node_id: dagNode.node_id,
  } as AgentTaskRecord;
}

function run(dagId: string, nodeId: string, attempt: number, origin: AgentRunRecord["execution_origin"], status: AgentRunRecord["status"]): AgentRunRecord {
  return {
    agent_run_id: `${dagId}_${nodeId}_${attempt}`,
    workflow_run_id: dagId,
    node_run_id: nodeId,
    attempt,
    execution_origin: origin,
    status,
    binding_snapshot: binding,
    created_at: `2026-07-28T00:0${attempt}:00.000Z`,
    started_at: `2026-07-28T00:0${attempt}:00.000Z`,
    finished_at: status === "running" ? null : `2026-07-28T00:0${attempt}:30.000Z`,
    error_code: status === "failed" ? "test_failure" : null,
  } as AgentRunRecord;
}

function result(taskId: string, runId: string, verification: AgentResultRecord["verification"]["status"]): AgentResultRecord {
  return {
    result_id: `result_${runId}`,
    task_id: taskId,
    agent_run_id: runId,
    status: "completed",
    summary: "Verified output",
    output: {},
    artifact_refs: [{
      artifact_id: `artifact_${runId}`,
      kind: "file",
      name: "ui.zip",
      uri: "/api/artifacts/ui.zip",
      mime_type: "application/zip",
      sha256: null,
      size_bytes: 42,
      producer_agent_run_id: runId,
      metadata: {},
    }],
    verification: { status: verification, reviewer_agent_run_id: null, evidence: {} },
    error_code: null,
    created_at: "2026-07-28T00:10:00.000Z",
  };
}

test("projects stable rows across runs, preserving removed and newly added nodes as N/A", () => {
  const buildV1 = node("build_v1", "build");
  const reviewV1 = node("review_v1", "review");
  const buildV2 = node("build_v2", "build");
  const deployV2 = node("deploy_v2", "deploy");
  deployV2.name = "Deploy";
  const first = dag("dag_1", [buildV1, reviewV1], "2026-07-28T00:00:00.000Z");
  const second = dag("dag_2", [buildV2, deployV2], "2026-07-28T01:00:00.000Z");
  const grid = projectAgentDagRunGrid({
    workflow: { key: "template:delivery", family_id: "delivery", template_id: "delivery-v2", name: "Delivery" },
    selectedDagId: second.dag_id,
    dags: [first, second],
    tasks: [task(first.dag_id, buildV1), task(first.dag_id, reviewV1), task(second.dag_id, buildV2), task(second.dag_id, deployV2)],
    runs: [],
    results: [],
  });
  assert.deepEqual(grid.rows.map((row) => row.definition_node_id), ["build", "review", "deploy"]);
  assert.equal(grid.rows[1]?.cells[1]?.applicable, false);
  assert.equal(grid.rows[2]?.cells[0]?.status, "not_applicable");
});

test("folds dynamic fanout instances and exposes retry, revision, replay, fork, artifacts, and verification", () => {
  const root = node("build", "build", "failed");
  root.name = "Build UI 1/2";
  root.metadata.dynamic_fanout = { source_node_id: "fanout", template_node_id: "build", item_index: 0, item_count: 2 };
  const clone = node("build__fanout_002", "build");
  clone.name = "Build UI 2/2";
  clone.metadata.dynamic_fanout = { source_node_id: "fanout", template_node_id: "build", item_index: 1, item_count: 2 };
  const current = dag("dag_current", [root, clone], "2026-07-28T02:00:00.000Z");
  const attempts = [
    run(current.dag_id, root.node_id, 1, "initial", "failed"),
    run(current.dag_id, root.node_id, 2, "retry", "completed"),
    run(current.dag_id, clone.node_id, 3, "revision", "completed"),
    run(current.dag_id, clone.node_id, 4, "replay", "completed"),
    run(current.dag_id, clone.node_id, 5, "fork", "completed"),
  ];
  const verified = result(root.task_id, attempts[1]!.agent_run_id, "verified");
  const grid = projectAgentDagRunGrid({
    workflow: { key: "lineage:dag_current", family_id: null, template_id: null, name: "Dynamic run" },
    selectedDagId: current.dag_id,
    dags: [current],
    tasks: [task(current.dag_id, root), task(current.dag_id, clone)],
    runs: attempts,
    results: [verified],
  });
  const cell = grid.rows[0]!.cells[0]!;
  assert.equal(cell.instance_count, 2);
  assert.equal(cell.attempt_count, 5);
  assert.deepEqual(cell.attempts.map((item) => item.execution_origin), ["initial", "retry", "revision", "replay", "fork"]);
  assert.equal(cell.status, "failed");
  assert.equal(cell.artifact_count, 1);
  assert.equal(cell.verification_status, "verified");
  assert.equal(grid.rows[0]?.name, "Build UI");
});
