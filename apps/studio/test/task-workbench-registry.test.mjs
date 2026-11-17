import assert from "node:assert/strict";
import test from "node:test";

import { createTaskWorkbenchRegistry } from "../src/task-workbench-registry.js";

test("workbench registry exposes the four primary views and reduced Workspace children", () => {
  const registry = createTaskWorkbenchRegistry();
  assert.deepEqual(registry.listViews().map((view) => view.id), ["workflow", "outputs", "workspace", "preview"]);
  assert.deepEqual(registry.listWorkspaceViews().map((view) => view.id), ["explorer", "changes"]);
  assert.deepEqual(registry.resolveRoute("workspace/processes"), { viewId: "workspace", workspaceViewId: "explorer" });
  assert.equal(registry.getWorkspaceView("processes"), null);
  assert.deepEqual(registry.resolveRoute("unknown"), { viewId: "workflow", workspaceViewId: "" });
});

test("registry caches successful lazy modules and gives duplicate registration a deterministic error", async () => {
  let loads = 0;
  let disposals = 0;
  const registry = createTaskWorkbenchRegistry({
    views: [{ id: "workflow", loader: async () => ({ dispose() { disposals += 1; } }) }],
  });
  assert.equal(await registry.load("workflow"), await registry.load("workflow"));
  assert.equal(loads, 0, "replacement loader does not run until requested");
  // Use a distinct registration to prove the cache runs only once.
  registry.register({ id: "details", loader: async () => { loads += 1; return { id: "details" }; } });
  await Promise.all([registry.load("details"), registry.load("details")]);
  assert.equal(loads, 1);
  assert.throws(() => registry.register({ id: "details" }), /already registered/);
  assert.throws(() => registry.register({ id: "workflow" }, { replace: true }), /loaded and cannot be replaced/);
  assert.equal((await registry.dispose()).errors.length, 0);
  assert.equal(disposals, 1);
});
