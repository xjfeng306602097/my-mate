import assert from "node:assert/strict";
import test from "node:test";
import { claimedOrchestrationRecordIds } from "../src/conversation-orchestration-claim.js";

test("orchestration tool names are not treated as durable record ids", () => {
  assert.deepEqual(
    claimedOrchestrationRecordIds("Create a DAG Proposal, then call dag_run and dag_status after confirmation."),
    [],
  );
});

test("durable orchestration ids are still extracted for verification", () => {
  assert.deepEqual(
    claimedOrchestrationRecordIds(
      "Started agent_dag_123e4567-e89b-12d3-a456-426614174000 with agent_run_abcd_123 and run_20260802T010203Z_001.",
    ),
    [
      "agent_dag_123e4567-e89b-12d3-a456-426614174000",
      "agent_run_abcd_123",
      "run_20260802T010203Z_001",
    ],
  );
});
