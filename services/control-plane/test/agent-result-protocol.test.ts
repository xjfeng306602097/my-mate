import assert from "node:assert/strict";
import test from "node:test";
import { typedDependencyResult } from "../src/agent-dag-runner.js";
import { listAgentResults, saveAgentResult, verifyAgentTaskResult } from "../src/agent-orchestration-store.js";
import { resetTestRoot } from "./helpers.js";
import type { AgentDagNode, AgentResultRecord } from "../src/types.js";

test("AgentResult save emits the typed dependency protocol", () => {
  resetTestRoot();
  const result = saveAgentResult({
    task_id: "task-protocol",
    agent_run_id: "run-protocol",
    producer_node_id: "node-protocol",
    status: "completed",
    summary: "done",
    output: { answer: 42 },
    artifact_refs: [],
    verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} },
    error_code: null,
  });
  assert.equal(result.schema_version, 1);
  assert.equal(result.producer_node_id, "node-protocol");
  assert.equal(result.producer_task_id, "task-protocol");
  assert.equal(result.producer_result_id, result.result_id);
  assert.deepEqual(result.typed_output, { answer: 42 });
  assert.deepEqual(result.evidence_refs, []);
  assert.equal(result.generated_at, result.created_at);
});

test("dependency bundle maps legacy output to typed_output", () => {
  const node = { node_id: "node-a" } as AgentDagNode;
  const legacy: AgentResultRecord = {
    result_id: "legacy-result",
    task_id: "task-a",
    agent_run_id: "legacy-run",
    status: "completed",
    summary: "legacy",
    output: { legacy: true },
    artifact_refs: [],
    verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} },
    error_code: null,
    created_at: "2026-01-01T00:00:00.000Z",
  };
  const typed = typedDependencyResult(legacy, node, "task-a");
  assert.equal(typed.schema_version, 0);
  assert.deepEqual(typed.typed_output, { legacy: true });
  assert.equal(typed.producer_node_id, "node-a");
});

test("JSON fallback retains Reviewer verification evidence for accepted, rejected, and rework verdicts", () => {
  resetTestRoot();
  for (const scenario of [
    { name: "accepted", accepted: true, status: "verified" as const },
    { name: "rejected", accepted: false, status: "rejected" as const },
    { name: "rework", accepted: false, status: "rejected" as const },
  ]) {
    const taskId = `task-json-${scenario.name}`;
    saveAgentResult({
      task_id: taskId,
      agent_run_id: `run-json-${scenario.name}`,
      status: "completed",
      summary: scenario.name,
      output: { scenario: scenario.name },
      artifact_refs: [],
      verification: { status: "unverified", reviewer_agent_run_id: null, evidence: { producer: true } },
      error_code: null,
    });
    const updated = verifyAgentTaskResult(taskId, `reviewer-json-${scenario.name}`, { review: { verdict: scenario.name } }, scenario.accepted);
    assert.equal(updated?.verification.status, scenario.status);
    assert.equal(updated?.verification.reviewer_agent_run_id, `reviewer-json-${scenario.name}`);
    assert.deepEqual(listAgentResults(taskId)[0]?.verification, updated?.verification);
    assert.deepEqual(listAgentResults(taskId)[0]?.verification.evidence, { producer: true, review: { verdict: scenario.name } });
  }
});
