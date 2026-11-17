import assert from "node:assert/strict";
import test from "node:test";
import { projectTaskAttention } from "../src/task-attention-projection.js";

const gate = (category: string, gateType: "approval" | "input" = "approval") => ({
  gate_id: `gate-${category}`,
  workspace_id: "workspace",
  dag_id: "dag",
  node_id: "node",
  task_id: "task",
  gate_type: gateType,
  status: "pending" as const,
  category,
  prompt: `${category} needs attention`,
  input_schema: {},
  response: null,
  auto_resume: true,
  created_at: new Date().toISOString(),
  resolved_at: null,
  resolved_by: null,
});

test("task attention prefers a categorized pending Gate", () => {
  const result = projectTaskAttention({
    sessionStatus: "waiting_human",
    dagStatus: "waiting_human",
    gates: [gate("provider_configuration")],
  });
  assert.deepEqual(result, {
    state: "waiting",
    category: "provider_configuration",
    reason: "provider_configuration",
    actionable: true,
    next_action: "Configure or enable the selected Provider, then approve the Gate.",
    source: "gate",
  });
});

test("task attention does not invent a user wait for active execution", () => {
  const result = projectTaskAttention({ sessionStatus: "running", dagStatus: "running" });
  assert.equal(result.state, "running");
  assert.equal(result.category, "none");
  assert.equal(result.actionable, false);
});

test("DAG budget pause outranks a historical plan approval checkpoint", () => {
  const result = projectTaskAttention({
    sessionStatus: "waiting_human", dagStatus: "waiting_human",
    dagBlockingReason: { code: "budget_exhausted", message: "Token budget exhausted.",
      required_action: "Increase the DAG budget or remove unfinished work, then resume.", retryable: true, resume_token: "dag:6:10", details: {} },
    checkpoint: { status: "waiting_human", reason: "waiting_approval", next_action: "Approve the plan to start.",
      last_error_code: null, last_error_message: null, provider_state: null },
  });
  assert.equal(result.source, "execution");
  assert.equal(result.reason, "budget_exhausted");
  assert.equal(result.category, "loop_limit");
  assert.match(result.next_action || "", /Increase the DAG budget/);
  assert.doesNotMatch(result.next_action || "", /approve/i);
});

test("task attention classifies a resumable completion contract as verification", () => {
  const result = projectTaskAttention({
    checkpoint: {
      status: "resumable",
      reason: "completion_contract_incomplete",
      next_action: "Verify the missing output.",
      last_error_code: null,
      last_error_message: null,
      provider_state: null,
    },
  });
  assert.equal(result.state, "waiting");
  assert.equal(result.category, "completion_contract");
  assert.equal(result.reason, "completion_contract_incomplete");
  assert.equal(result.next_action, "Verify the missing output.");
});

test("current completed DAG acceptance outranks an old failed checkpoint", () => {
  const result = projectTaskAttention({
    sessionStatus: "completed",
    dagStatus: "completed",
    executionContractStatus: "awaiting_acceptance",
    checkpoint: {
      status: "failed",
      reason: "unrecoverable_error",
      next_action: "Review the old provider failure.",
      last_error_code: "conversation_provider_failed",
      last_error_message: "Old attempt failed.",
      provider_state: null,
    },
  });
  assert.deepEqual(result, {
    state: "waiting",
    category: "completion_contract",
    reason: "agent_dag_acceptance_pending",
    actionable: true,
    next_action: "Inspect the completed workflow evidence and verify the outstanding Agent results.",
    source: "execution",
  });
});

test("unknown human gates remain actionable without using a generic reason", () => {
  const result = projectTaskAttention({ gates: [gate("", "input")] });
  assert.equal(result.category, "user_input");
  assert.equal(result.reason, "user_input");
  assert.equal(result.actionable, true);
});

test("missing Artifact Worker environment takes precedence over verifying absent files", () => {
  const checkpoint = {
    status: "waiting_human" as const,
    reason: "completion_contract_incomplete" as const,
    next_action: "Generate and verify the remaining files: report.docx.",
    last_error_code: null,
    last_error_message: null,
    provider_state: null,
  };
  for (const code of ["artifact_worker_image_unavailable", "artifact_worker_docker_unavailable", "artifact_worker_registry_unavailable"]) {
    const result = projectTaskAttention({ sessionStatus: "waiting_human", checkpoint, artifactWorkerErrorCode: code });
    assert.equal(result.category, "workspace_runtime");
    assert.equal(result.reason, code);
    assert.match(result.next_action || "", /then retry generating/u);
    assert.doesNotMatch(result.next_action || "", /verify/iu);
  }
  assert.equal(projectTaskAttention({
    sessionStatus: "completed", artifactWorkerErrorCode: "artifact_worker_image_unavailable",
  }).category, "none", "stale errors must not block completed tasks");
});
