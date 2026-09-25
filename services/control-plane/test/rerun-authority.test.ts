import assert from "node:assert/strict";
import test from "node:test";
import { acquireWorkflowAuthorityClaim, releaseWorkflowAuthorityClaim } from "../src/workflow-authority-store.js";

test("workflow authority rejects a rerun creation while another scheduler owns the source workflow", () => {
  const claim = acquireWorkflowAuthorityClaim({
    workspaceId: "rerun-authority-test",
    workflowKey: "session:rerun-authority-test",
    authority: "agent-dag-orchestrator",
    targetId: "dag-running",
    ownerId: "test-scheduler",
    ttlMs: 5_000,
  });
  assert.ok(claim);
  try {
    const competing = acquireWorkflowAuthorityClaim({
      workspaceId: "rerun-authority-test",
      workflowKey: "session:rerun-authority-test",
      authority: "runtime-worker-dispatch",
      targetId: "rerun-create:source",
      ownerId: "rerun-test",
      ttlMs: 5_000,
    });
    assert.equal(competing, null);
  } finally {
    releaseWorkflowAuthorityClaim(claim, "test_cleanup");
  }
});
