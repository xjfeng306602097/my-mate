import test from "node:test";
import assert from "node:assert/strict";
import { STALLED_AGENT_DAG_AFTER_MS, delegatedAgentLiveness } from "../src/agent-dag-liveness-model.js";

const now = Date.parse("2026-09-26T03:00:00.000Z");
const at = (msAgo) => new Date(now - msAgo).toISOString();

test("a DAG with a running Sub Agent is running", () => {
  const dag = { status: "running", updated_at: at(10 * 60_000), nodes: [{ status: "completed" }, { status: "running" }, { status: "queued" }] };
  assert.equal(delegatedAgentLiveness(dag, now), "running");
});

test("queued work nobody picked up is stalled (medxv4 after the restart)", () => {
  const dag = { status: "ready", updated_at: at(20 * 60_000), nodes: [{ status: "queued" }, { status: "queued" }, { status: "queued" }, { status: "queued" }] };
  assert.equal(delegatedAgentLiveness(dag, now), "stalled");
  assert.equal(delegatedAgentLiveness({ ...dag, status: "running" }, now), "stalled");
  assert.equal(delegatedAgentLiveness({ ...dag, updated_at: "" , created_at: "" }, now), "stalled");
});

test("queued work that was just dispatched is still starting", () => {
  const dag = { status: "ready", updated_at: at(STALLED_AGENT_DAG_AFTER_MS - 1_000), nodes: [{ status: "queued" }] };
  assert.equal(delegatedAgentLiveness(dag, now), "starting");
  assert.equal(delegatedAgentLiveness({ ...dag, updated_at: at(STALLED_AGENT_DAG_AFTER_MS) }, now), "stalled");
});

test("terminal, gated and absent DAGs have no live delegated work", () => {
  for (const status of ["completed", "failed", "cancelled", "waiting_human", "paused", "draft"]) {
    assert.equal(delegatedAgentLiveness({ status, updated_at: at(0), nodes: [{ status: "queued" }] }, now), "none", status);
  }
  assert.equal(delegatedAgentLiveness(null, now), "none");
  assert.equal(delegatedAgentLiveness({ status: "ready", nodes: [{ status: "completed" }] }, now), "none");
  // A running DAG summary without node detail keeps the running wording.
  assert.equal(delegatedAgentLiveness({ status: "running" }, now), "running");
});
