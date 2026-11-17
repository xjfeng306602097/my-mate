import assert from "node:assert/strict";
import test from "node:test";

import {
  buildConversationExecutionCards,
  buildTaskWorkflowGraph,
  normalizeGuideSteps,
} from "../src/task-workspace-model.js";

function node(nodeId, status = "completed") {
  return {
    node_id: nodeId,
    task_id: `task-${nodeId}`,
    name: nodeId,
    kind: "agent_task",
    status,
    depends_on: [],
    binding_snapshot: { agent_name: `${nodeId} Agent`, model: "test-model" },
  };
}

test("historical DAGs stay out of the current Conversation progress projection", () => {
  const historical = {
    dag_id: "dag-old",
    parent_dag_id: null,
    status: "completed",
    nodes: [node("old-build")],
    edges: [],
  };
  const current = {
    dag_id: "dag-current",
    parent_dag_id: null,
    status: "running",
    nodes: [node("current-build", "running")],
    edges: [],
  };
  const child = {
    dag_id: "dag-child",
    parent_dag_id: "dag-current",
    status: "running",
    nodes: [node("current-review", "queued")],
    edges: [],
  };
  const detail = {
    agent_dag: current,
    agent_dags: [historical, current, child],
    task_guide: [
      { dag_id: "dag-old", step_id: "old-build", title: "Old build", status: "completed" },
      { dag_id: "dag-current", step_id: "current-build", title: "Current build", status: "working" },
      { dag_id: "dag-child", step_id: "current-review", title: "Current review", status: "queued" },
    ],
    agent_delegations: [
      { dag_id: "dag-old", node_id: "old-build", agent_run_id: "run-old", status: "completed" },
      { dag_id: "dag-current", node_id: "current-build", agent_run_id: "run-current", status: "running" },
      { dag_id: "dag-child", node_id: "current-review", agent_run_id: "run-review", status: "queued" },
    ],
  };

  const steps = normalizeGuideSteps(detail);
  assert.deepEqual(steps.map((step) => step.step_id), ["current-build", "current-review"]);
  const graph = buildTaskWorkflowGraph(detail);
  assert.deepEqual(graph.steps.map((step) => step.step_id), ["current-build", "current-review"]);
  const cards = buildConversationExecutionCards(detail);
  assert.deepEqual(cards.map((card) => card.key), [
    "dag-current:current-build",
    "dag-child:current-review",
  ]);
});
