import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTaskExecutionRouteModel,
  parseWorkflowCommand,
  taskExecutionRouteLabel,
} from "../src/task-execution-route-model.js";

const workflows = [
  { template_id: "software-delivery", name: "Software Delivery", version: 3, status: "published" },
  { template_id: "content-research", name: "Content Research", version: 1, status: "published" },
];

test("Task route defaults to Auto and remains changeable before execution", () => {
  const model = buildTaskExecutionRouteModel({ templates: workflows });
  assert.equal(model.actualMode, "pending");
  assert.equal(model.canChange, true);
  assert.equal(taskExecutionRouteLabel(model), "Auto");
});

test("Task route projects a pinned published Workflow and locks after confirmation", () => {
  const model = buildTaskExecutionRouteModel({
    templates: workflows,
    detail: {
      session: {
        confirmed_proposal_id: "proposal-1",
        metadata: { task_execution_route: { mode: "template", template_id: "software-delivery", source: "user" } },
      },
    },
  });
  assert.equal(model.actualMode, "template");
  assert.equal(model.selectedTemplateVersion, 3);
  assert.equal(model.locked, true);
  assert.equal(taskExecutionRouteLabel(model), "Workflow: Software Delivery v3");
});

test("workflow commands select auto, direct, and a published Workflow", () => {
  assert.deepEqual(parseWorkflowCommand("/workflow", workflows), { kind: "open_picker" });
  assert.deepEqual(parseWorkflowCommand("/workflow auto", workflows), { kind: "select", mode: "auto", templateId: null });
  assert.deepEqual(parseWorkflowCommand("/workflow none", workflows), { kind: "select", mode: "direct", templateId: null });
  assert.deepEqual(parseWorkflowCommand("/workflow Software Delivery", workflows), { kind: "select", mode: "template", templateId: "software-delivery" });
});
