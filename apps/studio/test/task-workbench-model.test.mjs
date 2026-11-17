import assert from "node:assert/strict";
import test from "node:test";

import { createTaskWorkbenchModel, projectTaskWorkbenchProcesses } from "../src/task-workbench-model.js";
import { createTaskWorkbenchRegistry } from "../src/task-workbench-registry.js";

test("workbench state is isolated per task session and unknown views do not mutate it", () => {
  const model = createTaskWorkbenchModel({ registry: createTaskWorkbenchRegistry() });
  model.setActiveSession("task-a");
  assert.equal(model.selectWorkspaceView("task-a", "changes"), true);
  assert.equal(model.patchViewState("task-a", "workspace/changes", { selectedChangeId: "c1" }), true);
  model.setActiveSession("task-b");
  assert.equal(model.selectView("task-b", "outputs"), true);
  assert.equal(model.selectView("task-b", "not-a-view"), false);
  assert.equal(model.selectWorkspaceView("task-b", "not-a-workspace-view"), false);
  assert.equal(model.selectView("task-b", "workspace/processes"), false);
  assert.equal(model.selectWorkspaceView("task-b", "processes"), false);
  assert.equal(model.patchViewState("task-b", "not-a-view", { shouldNot: "exist" }), false);
  assert.deepEqual(model.getSession("task-a"), {
    sessionId: "task-a", activeViewId: "workspace", workspaceViewId: "changes",
    viewState: { "workspace/changes": { selectedChangeId: "c1" } },
  });
  assert.equal(model.getSession("task-b").activeViewId, "outputs");
  assert.equal(model.getSession("task-b").viewState["workflow"], undefined);
});

test("workbench lazily creates one resource per session/view and disposes it with its session", async () => {
  let creates = 0;
  let disposals = 0;
  const registry = createTaskWorkbenchRegistry({
    views: [{ id: "workflow", loader: async () => ({ create({ sessionId }) {
      creates += 1;
      return { sessionId, dispose() { disposals += 1; } };
    } }) }],
  });
  const model = createTaskWorkbenchModel({ registry });
  const first = await model.openView("task-a", "workflow");
  const again = await model.openView("task-a", "workflow");
  const second = await model.openView("task-b", "workflow");
  assert.equal(first.instance, again.instance);
  assert.notEqual(first.instance, second.instance);
  assert.equal(creates, 2);
  assert.equal((await model.disposeSession("task-a")).errors.length, 0);
  assert.equal(disposals, 1);
  await model.dispose();
  assert.equal(disposals, 2);
  await registry.dispose();
});

test("a pending view uses its requested route and releases an instance created after session disposal", async () => {
  let releaseLoader;
  let disposed = 0;
  let createdRoute;
  const registry = createTaskWorkbenchRegistry({
    views: [{ id: "workflow", loader: () => new Promise((resolve) => { releaseLoader = () => resolve({ create({ route }) {
      createdRoute = route;
      return { dispose() { disposed += 1; } };
    } }); }) }],
  });
  const model = createTaskWorkbenchModel({ registry });
  const pending = model.openView("task-a", "workflow");
  model.selectView("task-a", "outputs");
  await model.disposeSession("task-a");
  releaseLoader();
  await assert.rejects(pending, /was disposed while its view loaded/);
  assert.deepEqual(createdRoute, { viewId: "workflow", workspaceViewId: "" });
  assert.equal(disposed, 1);
  await model.dispose();
  await registry.dispose();
});

test("Workflow process summary is a read-only durable DAG and AgentRun projection", () => {
  const processes = projectTaskWorkbenchProcesses({
    agent_dag: { dag_id: "dag-1", nodes: [
      { node_id: "design", name: "Design", status: "completed", agent_run_id: "run-1" },
      { node_id: "build", name: "Build" },
    ] },
    agent_delegations: [
      { dag_id: "dag-1", node_id: "design", agent_run_id: "run-1", status: "running", latest_summary: "Old event" },
      { dag_id: "dag-1", node_id: "build", status: "queued" },
    ],
    agent_runs: [{ agent_run_id: "run-1", status: "running" }, { agent_run_id: "orphan", status: "failed" }],
  });
  assert.deepEqual(processes.map((item) => [item.id, item.status, item.statusSource]), [
    ["run:run-1", "completed", "dag_node"],
    ["dag:dag-1:node:build", "queued", "agent_delegation"],
    ["run:orphan", "failed", "agent_run"],
  ]);
  assert.equal(processes[0].rawStatus, "completed");
  assert.equal(processes[1].dagStatus, "", "the projection does not invent a DAG node status");
});
