import test from "node:test";
import assert from "node:assert/strict";
import { createTaskComposerController } from "../src/task-composer-controller.js";

test("composer controller persists route selection and delegates session update", async () => {
  let composer = { routeMenuOpen: true };
  let planner = { executionRouteMode: "auto", templateId: "", templateLocked: false };
  const calls = [];
  const controller = createTaskComposerController({
    getComposer: () => composer,
    setComposer: (next) => { composer = next; },
    getPlanner: () => planner,
    setPlanner: (next) => { planner = next; },
    getTemplates: () => [{ template_id: "flow-1", name: "Flow", version: 2 }],
    getSessionId: () => "session-1",
    request: async (path, options) => { calls.push({ path, options }); },
    loadSessionWorkspace: async () => {},
    render: () => {},
  });
  await controller.selectExecutionRoute("template", "flow-1");
  assert.equal(planner.templateId, "flow-1");
  assert.equal(composer.routeMenuOpen, false);
  assert.equal(calls[0].path, "/api/sessions/session-1/execution-route");
  assert.match(calls[0].options.body, /flow-1/);
});

test("an old route save cannot refresh, close, or report into a newly selected task", async () => {
  let selectedSessionId = "task-a";
  let selectionGeneration = 0;
  let composer = { routeMenuOpen: true };
  let planner = { executionRouteMode: "auto", templateId: "", templateLocked: false };
  let resolveRequest;
  const loads = [];
  let renders = 0;
  const controller = createTaskComposerController({
    getComposer: () => composer,
    setComposer: (next) => { composer = next; },
    getPlanner: () => planner,
    setPlanner: (next) => { planner = next; },
    getTemplates: () => [],
    getSessionId: () => selectedSessionId,
    getSelectionGeneration: () => selectionGeneration,
    ownsSessionSelection: (sessionId, generation) => selectedSessionId === sessionId && selectionGeneration === generation,
    request: () => new Promise((resolve) => { resolveRequest = resolve; }),
    loadSessionWorkspace: async (...args) => { loads.push(args); },
    render: () => { renders += 1; },
  });

  const pending = controller.selectExecutionRoute("direct");
  selectedSessionId = "task-b";
  selectionGeneration = 1;
  composer = { routeMenuOpen: true };
  planner = { executionRouteMode: "template", templateId: "b-flow", templateLocked: true, error: "B error" };
  resolveRequest({});
  await pending;

  assert.deepEqual(loads, []);
  assert.deepEqual(composer, { routeMenuOpen: true });
  assert.equal(planner.error, "B error");
  assert.equal(renders, 1);
});
