import assert from "node:assert/strict";
import test from "node:test";
import { taskResultPresentation } from "../src/task-workspace-model.js";

function detail(delivery) {
  return {
    agent_dag: { dag_id: "current", status: "completed", nodes: [{ node_id: "work", name: "Work", kind: "agent_task", status: "completed" }] },
    agent_delegations: [{ node_id: "work", status: "completed", result_status: "completed", acceptance_result: { status: "verified" } }],
    session: { status: "completed", metadata: { agent_dag_delivery: delivery } },
  };
}

test("accepted partial delivery stays separate from full verification and Apply", () => {
  const partial = detail({ dag_id: "current", status: "partial", partial_accepted: true, verification_status: "unverified" });
  partial.workspace_change_set = { status: "pending", can_apply: true };
  const result = taskResultPresentation(partial);
  assert.equal(result.status, "partial");
  assert.equal(result.partialAccepted, true);
  assert.equal(result.verificationStatus, "unverified");
  assert.equal(result.acceptancePassed, false);
  assert.equal(result.canApplyChangeSet, false);
  assert.match(result.detail, /known gaps/);
});

test("a rejected partial result preserves its verification status", () => {
  assert.equal(taskResultPresentation(detail({ dag_id: "current", status: "partial", partial_accepted: true, verification_status: "rejected" })).verificationStatus, "rejected");
});

test("an older DAG partial projection cannot replace the current verified result", () => {
  const result = taskResultPresentation(detail({ dag_id: "older", status: "partial", partial_accepted: true }));
  assert.equal(result.status, "succeeded");
  assert.equal(result.acceptancePassed, true);
});

test("legacy verified partial evidence cannot accidentally pass acceptance", () => {
  const partial = detail(null);
  partial.agent_delegations[0].result_status = "partial";
  partial.workspace_change_set = { status: "pending" };
  const result = taskResultPresentation(partial);
  assert.equal(result.acceptancePassed, false);
  assert.equal(result.canApplyChangeSet, false);
});

test("readonly full delivery completes without a change review", () => {
  const result = taskResultPresentation(detail({ dag_id: "current", status: "full", verification_status: "verified" }));
  assert.equal(result.status, "succeeded");
  assert.equal(result.acceptancePassed, true);
  assert.equal(result.canApplyChangeSet, false);
});

test("unknown Main lifecycle dispatch remains an explicit review boundary", () => {
  const recovery = detail(null);
  recovery.agent_dag.aggregation = { coordination: { status: "recovery_required", reason: "Control dispatch may have completed." } };
  recovery.workspace_change_set = { status: "pending", can_apply: true };
  const result = taskResultPresentation(recovery);
  assert.equal(result.status, "blocked");
  assert.equal(result.label, "Main coordination needs review");
  assert.equal(result.canApplyChangeSet, false);
  assert.equal(result.detail, "Control dispatch may have completed.");
});
