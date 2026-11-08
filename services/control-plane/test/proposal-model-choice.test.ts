import assert from "node:assert/strict";
import test from "node:test";
import { modelRequirementForAssignmentEdit } from "../src/proposal-model-choice.js";
import { normalizeModelRequirement } from "../src/provider-model-resolution.js";
import type { ModelRequirement, ResolvedModelRoute } from "../src/types.js";

const exact = (model: string, extra: Partial<ModelRequirement> = {}): ModelRequirement =>
  normalizeModelRequirement({ mode: "exact", model, ...extra })!;
const route = (provider: string, model: string) =>
  ({ provider_connection_id: provider, model } as unknown as ResolvedModelRoute);

test("the compiler rejects a reviewed model that disagrees with the node's own requirement", () => {
  // Why the route must write onto the node: this is what confirmation would hit otherwise.
  assert.throws(() => normalizeModelRequirement(exact("model-a"), "model-b"), /Legacy model conflicts/);
});

test("a changed model replaces the node's requirement and keeps the step's needs", () => {
  const node = { model_requirement: exact("model-a", { required_capabilities: ["tool_continuation"], minimum_context_window: 64_000 }) };
  const next = modelRequirementForAssignmentEdit({
    node,
    incoming: { provider: "conn-b", model: "model-b" },
    previous: { provider: "conn-a", model: "model-a", resolved_route: null },
  })!;
  assert.equal(next.mode, "exact");
  assert.equal(next.model, "model-b");
  assert.equal(next.provider_connection_id, "conn-b");
  assert.deepEqual(next.required_capabilities, ["tool_continuation"]);
  assert.equal(next.minimum_context_window, 64_000);
  assert.doesNotThrow(() => normalizeModelRequirement(next, "model-b"), "node and assignment now agree");
});

test("an echoed route is not a choice, so an inherited node is not pinned by an unrelated edit", () => {
  const node = { model_requirement: null };
  const previous = { provider: null, model: null, resolved_route: route("conn-a", "model-a") };
  assert.equal(modelRequirementForAssignmentEdit({ node, incoming: { provider: "conn-a", model: "model-a" }, previous }), undefined);
  assert.equal(modelRequirementForAssignmentEdit({ node, incoming: { provider: null, model: "model-a" }, previous }), undefined, "provider omitted still matches");
});

test("no model sent leaves the node alone, and a different model on an inherited node pins only that node", () => {
  assert.equal(modelRequirementForAssignmentEdit({ node: { model_requirement: exact("model-a") }, incoming: { provider: null, model: null } }), undefined);
  const pinned = modelRequirementForAssignmentEdit({
    node: { model_requirement: null },
    incoming: { provider: "conn-b", model: "model-b" },
    previous: { provider: null, model: null, resolved_route: route("conn-a", "model-a") },
  })!;
  assert.equal(pinned.model, "model-b");
  assert.deepEqual(pinned.required_capabilities, []);
});
