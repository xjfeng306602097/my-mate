import assert from "node:assert/strict";
import vm from "node:vm";
import test from "node:test";
import { indexAppFunctions, readAppSource } from "./helpers/app-render-harness.mjs";
import { captureWorkflowGateDraft, readWorkflowGateResponse } from "../src/workflow-gate-view.js";

const functions = indexAppFunctions(readAppSource());

for (const gateType of ["approval", "input"]) {
  test(`${gateType} gate preserves its decision and reads feedback before render`, async () => {
    const field = { dataset: { agentGateResponse: "gate" }, value: gateType === "approval" ? "Fix backend validation" : '{"decision":"continue"}' };
    const requests = [];
    const state = { agentOrchestration: { detail: { dag: { dag_id: "dag" }, gates: [{ gate_id: "gate", gate_type: gateType }], tasks: [] } } };
    const resolve = vm.runInNewContext(`(${functions.get("resolveAgentDagGateFromStudio").source})`, {
      state, captureWorkflowGateDraft, readWorkflowGateResponse, document: { querySelectorAll: () => [field] }, CSS: { escape: value => value },
      render: () => { field.value = ""; }, refreshAgentOrchestration: async () => {},
      request: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); },
    });
    await resolve("dag", "gate", gateType === "input");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.response.decision, gateType === "approval" ? "rejected" : "continue");
    if (gateType === "approval") assert.equal(requests[0].body.response.feedback, "Fix backend validation");
    assert.equal(state.agentOrchestration.error, null);
  });
}
