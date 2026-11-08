import test from "node:test";
import assert from "node:assert/strict";
import { stepModelChange, applyModelRouteSelection, assignmentModelRoute, decodeModelRoute, encodeModelRoute, renderModelChoice } from "../src/proposal-model-choice-model.js";

const targets = [
  { connection: { connection_id: "conn-a", name: "Provider A" }, model: "model-a" },
  { connection: { connection_id: "conn:b", name: "Provider B" }, model: "llama3:8b|special" },
];

test("a connection and model survive the round trip even with separators in their names", () => {
  for (const [connection, model] of [["conn-a", "model-a"], ["conn:b", "llama3:8b|special"], ["c/d e", "m é"]]) {
    assert.deepEqual(decodeModelRoute(encodeModelRoute(connection, model)), { provider: connection, model });
  }
  for (const bad of ["", "no-separator", "|model", "conn|", "%E0%A4%A|x"]) assert.equal(decodeModelRoute(bad), null, JSON.stringify(bad));
});

test("a step sends a model only after the person picked one", () => {
  const untouched = { provider: "conn-a", model: "model-a", modelChosen: false };
  assert.deepEqual(assignmentModelRoute(untouched), { provider: null, model: null }, "the echoed current route is not a choice");
  assert.deepEqual(assignmentModelRoute({ provider: "", model: "", modelChosen: false }), { provider: null, model: null });
  assert.deepEqual(assignmentModelRoute({ provider: "conn-b", model: "model-b", modelChosen: true }), { provider: "conn-b", model: "model-b" });
  assert.deepEqual(assignmentModelRoute({ provider: "", model: "model-b", modelChosen: true }), { provider: null, model: "model-b" });
  assert.deepEqual(assignmentModelRoute({ provider: "x", model: "", modelChosen: true }), { provider: null, model: null }, "chosen but empty sends nothing");
  assert.deepEqual(assignmentModelRoute(null), { provider: null, model: null });
});

test("picking a model records the choice, and choosing 'keep' withdraws it without touching other fields", () => {
  const before = { agentId: "writer", model: "model-a", provider: "conn-a" };
  const picked = applyModelRouteSelection(before, encodeModelRoute("conn-b", "model-b"));
  assert.deepEqual(picked, { agentId: "writer", provider: "conn-b", model: "model-b", modelChosen: true });
  assert.equal(before.modelChosen, undefined, "input is not mutated");
  const withdrawn = applyModelRouteSelection(picked, "");
  assert.equal(withdrawn.modelChosen, false);
  assert.equal(withdrawn.agentId, "writer");
  assert.equal(applyModelRouteSelection({}, "garbage").modelChosen, false);
});

test("the control lists verified models, keeps the current one selected by default and escapes names", () => {
  const draft = { key: "step-1", name: "Research <b>", provider: "conn-a", model: "model-a", modelChosen: false };
  const html = renderModelChoice({ draft, targets, connections: [{ connection_id: "conn-a", name: "Provider A" }] });
  assert.match(html, /data-field="proposal\.model_route" data-key="step-1"/);
  assert.match(html, /<option value="" selected>Keep current \(model-a · Provider A\)<\/option>/);
  assert.equal((html.match(/<option /g) || []).length, 3, "keep + two targets");
  assert.match(html, /Model for Research &lt;b&gt;/);
  assert.doesNotMatch(html, /Research <b>/);
  assert.match(html, new RegExp(`value="${encodeModelRoute("conn:b", "llama3:8b|special").replace(/[|]/g, "\|")}"`));
});

test("an inherited step is labelled as such, a chosen model is shown selected, and no models means no control", () => {
  assert.match(renderModelChoice({ draft: { key: "k", name: "n", provider: "", model: "" }, targets }), /Keep current \(Task model \(inherited\)\)/);
  const chosen = renderModelChoice({ draft: { key: "k", name: "n", provider: "conn-a", model: "model-a", modelChosen: true }, targets });
  assert.match(chosen, /<option value="conn-a\|model-a" selected>/);
  assert.match(chosen, /<option value="" >Keep the plan&#039;s model<\/option>/);
  assert.equal(renderModelChoice({ draft: { key: "k", name: "n" }, targets: [] }), "");
  assert.equal(renderModelChoice({ draft: { key: "k", name: "n" } }), "");
});

const option = (model_policy) => ({ definition: { agent_id: "a" }, version: { model_policy } });

test("only an Agent that is not pinned may have its step's model changed", () => {
  assert.equal(stepModelChange({ agentOption: option({ routing_mode: "preferred", model: "m", provider_connection_id: "c" }) }).allowed, true);
  assert.equal(stepModelChange({ agentOption: option({ routing_mode: "inherit" }) }).allowed, true);
  assert.equal(stepModelChange({ agentOption: option({ routing_mode: "pinned", model: "m", provider_connection_id: "c" }) }).allowed, false);
  // Older Agents have no routing_mode; the server derives it from allow_runtime_override, so must we.
  assert.equal(stepModelChange({ agentOption: option({ model: "m", provider_connection_id: "c", allow_runtime_override: false }) }).allowed, false);
  assert.equal(stepModelChange({ agentOption: option({ model: "m", provider_connection_id: "c", allow_runtime_override: true }) }).allowed, true);
  assert.equal(stepModelChange({ agentOption: option({ allow_runtime_override: false }) }).allowed, true, "nothing is pinned without a model or connection");
  for (const unknown of [{}, { agentOption: null }, { agentOption: { definition: {}, version: null } }]) {
    const result = stepModelChange(unknown);
    assert.equal(result.allowed, false);
    assert.match(result.reason, /could not be checked/);
  }
  const scoped = stepModelChange({ agentOption: option({ routing_mode: "preferred" }), taskScoped: true });
  assert.equal(scoped.allowed, false);
  assert.match(scoped.reason, /made for this task/);
});

test("a fixed step shows only its reason, escaped, and never a select", () => {
  const html = renderModelChoice({ draft: { key: "k", name: "n" }, targets, change: { allowed: false, reason: "no <b>" } });
  assert.match(html, /no &lt;b&gt;/);
  assert.doesNotMatch(html, /<select|<details/);
  assert.equal(renderModelChoice({ draft: { key: "k", name: "n" }, targets, change: { allowed: false, reason: "" } }), "");
});
