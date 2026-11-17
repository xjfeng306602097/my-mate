import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyExecution,
  effectivenessRouteFromExecutionShape,
  executionShapeFromDecisionParts,
  executionShapeFromEffectivenessRoute,
} from "../src/execution-classification.js";

test("classification protocol preserves explicit per-turn shapes over legacy modes", () => {
  assert.equal(executionShapeFromDecisionParts({ mode: "dynamic" }), "durable_dag");
  assert.equal(executionShapeFromDecisionParts({ mode: "dynamic", turn_execution_shape: "delegated" }), "delegated");
  assert.deepEqual(classifyExecution({ mode: "template", turn_execution_shape: "direct" }), {
    orchestration_mode: "template",
    execution_shape: "direct",
    effectiveness_route: "direct",
  });
});

test("classification protocol maps durable DAGs to the workflow observation bucket", () => {
  assert.equal(effectivenessRouteFromExecutionShape("durable_dag"), "workflow");
  assert.equal(executionShapeFromEffectivenessRoute("workflow"), "durable_dag");
  assert.equal(executionShapeFromEffectivenessRoute("delegated"), "delegated");
});
