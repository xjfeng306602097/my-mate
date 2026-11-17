import assert from "node:assert/strict";
import test from "node:test";
import { applyHistoricalDagRepairBatch, historicalDagRepairPlanKey, scanHistoricalDagRepairBatch } from "../src/historical-dag-repair-batch.js";
import { resetTestRoot } from "./helpers.js";
import { addAgentDagTask, createAgentDag, getAgentDag, listAgentResults, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, createAgentRun, saveAgentRun, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";

test("historical batch defaults to a bounded read-only scan", () => {
  resetTestRoot();
  const report = scanHistoricalDagRepairBatch({ limit: 1 });
  assert.equal(report.scanned, 0);
  assert.deepEqual(report.candidates, []);
});

test("historical batch rejects a checksummed plan outside the default scope", () => {
  resetTestRoot();
  const unsigned = {
    workspace_id: "other", dag_id: "other-dag", dag_revision: 1, node_id: null,
    disposition: "needs_review" as const, reasons: ["missing_terminal_event"], repair_plan: null,
  };
  const items = applyHistoricalDagRepairBatch({
    actor: "test",
    plan: { scanned: 1, limited: false, candidates: [{ ...unsigned, plan_key: historicalDagRepairPlanKey(unsigned) }] },
  });
  assert.deepEqual(items.map((item) => item.error), ["plan_scope_denied"]);
});

test("historical batch rejects malformed, duplicate and undercounted imported plans", () => {
  resetTestRoot();
  for (const limit of [NaN, 0, -1, 501, 1.5]) assert.throws(() => scanHistoricalDagRepairBatch({ limit }), /limit/);
  assert.throws(() => applyHistoricalDagRepairBatch({ actor: "test", plan: {} as never }), /invalid_batch_plan/);
  const unsigned = { workspace_id: "default", dag_id: "missing", dag_revision: 1, node_id: null, disposition: "needs_review" as const, reasons: [], repair_plan: null };
  const candidate = { ...unsigned, plan_key: historicalDagRepairPlanKey(unsigned) };
  assert.throws(() => applyHistoricalDagRepairBatch({ actor: "test", plan: { scanned: 0, limited: false, candidates: [candidate] } }), /invalid_batch_plan_count/);
  assert.throws(() => applyHistoricalDagRepairBatch({ actor: "test", plan: { scanned: 1, limited: false, candidates: [candidate, candidate] } }), /invalid_batch_plan/);
});

test("historical batch applies one grouped Reviewer repair and is idempotent", () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "batch-review", name: "Batch", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://batch.invalid", models: ["m"], default_model: "m", api_key: "test-secret-key", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "m" });
  for (const [id, role] of [["batch-main", "orchestrator"], ["batch-worker", "worker"], ["batch-reviewer", "reviewer"]] as const) upsertAgentDefinition({ agentId: id, name: id, createdBy: "test", version: { role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "m", allow_runtime_override: false }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
  const main = createAgentBindingSnapshot({ agentId: "batch-main" }); const worker = createAgentBindingSnapshot({ agentId: "batch-worker" }); const reviewer = createAgentBindingSnapshot({ agentId: "batch-reviewer" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: "batch-session", idempotencyKey: "batch", title: "Batch", objective: "Batch", orchestratorBinding: main, policy: { max_total_agent_runs: 8 }, createdBy: "test" });
  const one = addAgentDagTask({ dag, name: "One", objective: "One", binding: worker, idempotencyKey: "one" }); const two = addAgentDagTask({ dag, name: "Two", objective: "Two", binding: worker, idempotencyKey: "two" });
  const review = addAgentDagTask({ dag, name: "Review", objective: "Review", binding: reviewer, role: "reviewer", dependsOn: [one.node.node_id, two.node.node_id], context: { review_task_ids: [one.task.task_id, two.task.task_id] }, idempotencyKey: "review" });
  for (const item of [one, two, review]) { item.node.status = "running"; item.task.status = "running"; saveAgentTask(item.task); }
  dag.status = "running"; saveAgentDag(dag);
  for (const item of [one, two]) { item.node.reviewer_node_id = review.node.node_id; item.node.status = "completed"; item.task.status = "completed"; saveAgentTask(item.task); const run = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: worker, workflowRunId: dag.dag_id, nodeRunId: item.node.node_id }); run.status = "completed"; saveAgentRun(run); saveAgentResult({ task_id: item.task.task_id, agent_run_id: run.agent_run_id, status: "completed", summary: item.node.name, output: { ok: true }, artifact_refs: [], verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} }, error_code: null }); }
  review.node.status = "completed"; review.task.status = "completed"; saveAgentTask(review.task); dag.status = "completed"; saveAgentDag(dag);
  const plan = scanHistoricalDagRepairBatch({ dagId: dag.dag_id });
  const safe = plan.candidates.filter((item) => item.disposition === "safe_review_repair");
  assert.equal(safe.length, 1); assert.equal(safe[0]?.repair_plan?.targets.length, 2);
  const applied = applyHistoricalDagRepairBatch({ dagId: dag.dag_id, actor: "test", plan });
  assert.equal(applied.filter((item) => item.outcome === "applied").length, 1);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === review.node.node_id)?.status, "queued");
  assert.equal(scanHistoricalDagRepairBatch({ dagId: dag.dag_id }).candidates.filter((item) => item.disposition === "safe_review_repair").length, 0);
  assert.equal(listAgentResults(one.task.task_id).length, 1);
});

test("historical batch rejects a tampered plan before any repair attempt", () => {
  resetTestRoot();
  const items = applyHistoricalDagRepairBatch({
    actor: "test",
    plan: {
      scanned: 1,
      limited: false,
      candidates: [{
        workspace_id: "default", dag_id: "missing", dag_revision: 1, node_id: null,
        disposition: "safe_review_repair", reasons: ["completed_result_unverified"], repair_plan: null,
        plan_key: "tampered",
      }],
    },
  });
  assert.deepEqual(items.map((item) => ({ outcome: item.outcome, error: item.error })), [{ outcome: "failed", error: "tampered_plan" }]);
});
