import assert from "node:assert/strict";
import test from "node:test";

import {
  agentActivityDisplayStatus,
  agentActivityWasRecovered,
  agentDelegationStatusFromEvent,
  isAgentDelegationRunning,
} from "../src/agent-run-status-model.js";

test("Agent delegation becomes active when execution emits real work", () => {
  assert.equal(agentDelegationStatusFromEvent("accepted", { type: "agent.started", status: "running" }), "running");
  assert.equal(agentDelegationStatusFromEvent("running", { type: "tool.started", status: "running" }), "running");
  assert.equal(agentDelegationStatusFromEvent("running", { type: "tool.failed", status: "failed" }), "running");
  assert.equal(agentDelegationStatusFromEvent("running", { type: "agent.reasoning.delta", status: "running" }), "running");
  assert.equal(isAgentDelegationRunning("running"), true);
  assert.equal(isAgentDelegationRunning("waiting_human"), false);
});

test("Agent delegation stops breathing for approval and terminal states", () => {
  assert.equal(agentDelegationStatusFromEvent("running", { type: "tool.waiting_approval", status: "waiting" }), "waiting_human");
  assert.equal(agentDelegationStatusFromEvent("running", { type: "agent.completed", status: "succeeded" }), "completed");
  assert.equal(agentDelegationStatusFromEvent("running", { type: "agent.completed", status: "waiting" }), "blocked");
  assert.equal(agentDelegationStatusFromEvent("running", { type: "agent.failed", status: "failed" }), "failed");
  assert.equal(agentDelegationStatusFromEvent("running", { type: "agent.cancelled", status: "cancelled" }), "cancelled");
});

test("Assignment alone does not claim that the Agent is already working", () => {
  assert.equal(agentDelegationStatusFromEvent("queued", { type: "task.assigned", status: "info" }), "accepted");
  assert.equal(agentDelegationStatusFromEvent("waiting_human", { type: "task.assigned", status: "info" }), "waiting_human");
});

test("historical Agent start events stop presenting as active work", () => {
  assert.equal(agentActivityDisplayStatus("started", "running"), "running");
  assert.equal(agentActivityDisplayStatus("started", "completed"), "started");
  assert.equal(agentActivityDisplayStatus("started", "failed"), "started");
  assert.equal(agentActivityDisplayStatus("completed", "completed"), "completed");
});

test("recovery labels require a later completion of the same current DAG node", () => {
  const failed = { kind: "agent_activity", created_at: "2026-10-18T01:00:00Z",
    content: { event: "failed", agent_dag_id: "dag", node_id: "node" } };
  const completed = { ...failed, created_at: "2026-10-18T02:00:00Z", content: { ...failed.content, event: "completed" } };
  const detail = { agent_dag: { dag_id: "dag", nodes: [{ node_id: "node", status: "completed" }] }, messages: [failed, completed] };
  assert.equal(agentActivityWasRecovered(failed, detail), true);
  assert.equal(failed.content.event, "failed");
  assert.equal(agentActivityWasRecovered(failed, { ...detail, messages: [failed] }), false);
  assert.equal(agentActivityWasRecovered({ ...failed, created_at: "invalid" }, detail), false);
  assert.equal(agentActivityWasRecovered(failed, { ...detail, messages: [{ ...completed, created_at: "2026-10-18T00:00:00Z" }] }), false);
  for (const status of ["running", "failed", "blocked", "queued"]) {
    assert.equal(agentActivityWasRecovered(failed, { ...detail, agent_dag: { dag_id: "dag", nodes: [{ node_id: "node", status }] } }), false);
  }
  assert.equal(agentActivityWasRecovered(failed, { ...detail, agent_dag: { ...detail.agent_dag, dag_id: "other" } }), false);
  assert.equal(agentActivityWasRecovered(failed, { ...detail, messages: [{ ...completed, content: { ...completed.content, node_id: "other" } }] }), false);
});
