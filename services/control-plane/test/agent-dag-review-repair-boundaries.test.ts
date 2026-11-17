import assert from "node:assert/strict";
import test from "node:test";

import { listAuditEvents } from "../src/audit-store.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { acquireAgentDagLease, releaseAgentDagLease } from "../src/agent-dag-lease-store.js";
import { applyHistoricalAgentDagReviewRepair, planHistoricalAgentDagReviewRepair } from "../src/agent-dag-review-repair.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, listAgentResults, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { resetTestRoot } from "./helpers.js";

function fixture() {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "review-repair-boundary-provider", name: "Review repair", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://provider.example", models: ["review-model"], default_model: "review-model", api_key: "test-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "review-model" });
  for (const [agentId, role] of [["repair-boundary-worker", "worker"], ["repair-boundary-reviewer", "reviewer"]] as const) {
    upsertAgentDefinition({ agentId, name: agentId, createdBy: "test", version: { role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "review-model", allow_runtime_override: false }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
  }
  const worker = createAgentBindingSnapshot({ agentId: "repair-boundary-worker" });
  const reviewerBinding = createAgentBindingSnapshot({ agentId: "repair-boundary-reviewer" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: "repair-boundary-session", idempotencyKey: "review-repair-boundaries", title: "Review repair boundaries", objective: "Validate repair limits", orchestratorBinding: worker, policy: { max_total_agent_runs: 4, max_total_tool_rounds: 4, max_runtime_seconds: 240 }, createdBy: "test" });
  const reviewed = addAgentDagTask({ dag, name: "Reviewed work", objective: "Produce", binding: worker, idempotencyKey: "repair-boundary-reviewed" });
  const unrelated = addAgentDagTask({ dag, name: "Unrelated work", objective: "Do not review", binding: worker, idempotencyKey: "repair-boundary-unrelated" });
  const reviewer = addAgentDagTask({ dag, name: "Reviewer", objective: "Review", binding: reviewerBinding, role: "reviewer", dependsOn: [reviewed.node.node_id], context: { review_task_id: reviewed.task.task_id }, idempotencyKey: "repair-boundary-reviewer" });
  reviewed.node.reviewer_node_id = reviewer.node.node_id;
  for (const task of [reviewed.task, unrelated.task, reviewer.task]) {
    task.status = "running";
    saveAgentTask(task);
  }
  dag.status = "running";
  for (const node of dag.nodes) node.status = "running";
  saveAgentDag(dag);
  for (const task of [reviewed.task, unrelated.task, reviewer.task]) {
    task.status = "completed";
    saveAgentTask(task);
  }
  for (const node of dag.nodes) node.status = "completed";
  dag.status = "completed";
  saveAgentDag(dag);
  for (const [task, node, agentRunId] of [[reviewed.task, reviewed.node, "reviewed-run"], [unrelated.task, unrelated.node, "unrelated-run"]] as const) {
    saveAgentResult({ task_id: task.task_id, agent_run_id: agentRunId, producer_node_id: node.node_id, producer_task_id: task.task_id, status: "completed", summary: "durable", output: {}, artifact_refs: [], verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 1 });
  }
  const resultId = listAgentResults(reviewed.task.task_id)[0]!.result_id;
  const unrelatedResultId = listAgentResults(unrelated.task.task_id)[0]!.result_id;
  return { dag, reviewed, unrelated, reviewer, resultId, unrelatedResultId };
}

function errorCode(code: string) {
  return (error: unknown) => (error as { code?: string }).code === code;
}

test("historical review repair dry-run is read-only and stale plans cannot apply", () => {
  const { dag, reviewer, resultId } = fixture();
  const before = getAgentDag("default", dag.dag_id)!;
  const auditsBefore = listAuditEvents({ workspaceId: "default", action: "agent_dag.historical_review_repair.prepared" }).length;
  const plan = planHistoricalAgentDagReviewRepair({ workspaceId: "default", dagId: dag.dag_id, reviewerNodeId: reviewer.node.node_id, resultIds: [resultId] });
  assert.equal(getAgentDag("default", dag.dag_id)?.revision, before.revision);
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
  assert.equal(listAuditEvents({ workspaceId: "default", action: "agent_dag.historical_review_repair.prepared" }).length, auditsBefore);
  const current = getAgentDag("default", dag.dag_id)!;
  current.revision += 1;
  saveAgentDag(current);
  assert.throws(() => applyHistoricalAgentDagReviewRepair({ plan, actor: "test" }), errorCode("agent_historical_review_repair_stale_plan"));
});

test("historical review repair rejects unrelated targets and every exhausted budget dimension", () => {
  const unauthorized = fixture();
  assert.throws(
    () => planHistoricalAgentDagReviewRepair({ workspaceId: "default", dagId: unauthorized.dag.dag_id, reviewerNodeId: unauthorized.reviewer.node.node_id, resultIds: [unauthorized.unrelatedResultId] }),
    errorCode("agent_historical_review_repair_target_unauthorized"),
  );
  for (const field of ["agent_runs", "tool_rounds", "runtime_seconds"] as const) {
    const { dag, reviewer, resultId } = fixture();
    dag.budget_usage[field] = dag.policy[field === "agent_runs" ? "max_total_agent_runs" : field === "tool_rounds" ? "max_total_tool_rounds" : "max_runtime_seconds"];
    saveAgentDag(dag);
    const plan = planHistoricalAgentDagReviewRepair({ workspaceId: "default", dagId: dag.dag_id, reviewerNodeId: reviewer.node.node_id, resultIds: [resultId] });
    assert.equal(plan.eligible, false, field);
    assert.throws(() => applyHistoricalAgentDagReviewRepair({ plan, actor: "test" }), errorCode("agent_historical_review_repair_budget_exhausted"));
  }
});

test("historical review repair is lease-exclusive and repeated apply is event and audit idempotent", () => {
  const { dag, reviewer, resultId } = fixture();
  const plan = planHistoricalAgentDagReviewRepair({ workspaceId: "default", dagId: dag.dag_id, reviewerNodeId: reviewer.node.node_id, resultIds: [resultId] });
  const held = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "test-holder", ttlMs: 10_000 });
  assert.ok(held);
  assert.throws(() => applyHistoricalAgentDagReviewRepair({ plan, actor: "test" }), errorCode("agent_historical_review_repair_lease_unavailable"));
  releaseAgentDagLease(held);
  applyHistoricalAgentDagReviewRepair({ plan, actor: "test" });
  const events = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.type === "run.resumed").length;
  const audits = listAuditEvents({ workspaceId: "default", action: "agent_dag.historical_review_repair.prepared" }).length;
  const changedPlan = structuredClone(plan);
  changedPlan.targets[0]!.result_digest = "different-result-content";
  assert.throws(() => applyHistoricalAgentDagReviewRepair({ plan: changedPlan, actor: "test" }), errorCode("agent_historical_review_repair_stale_plan"));
  applyHistoricalAgentDagReviewRepair({ plan, actor: "test" });
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.type === "run.resumed").length, events);
  assert.equal(listAuditEvents({ workspaceId: "default", action: "agent_dag.historical_review_repair.prepared" }).length, audits);
});

test("historical review task transition requires the completed Reviewer's active fence", () => {
  const { dag, reviewed, reviewer } = fixture();
  const workerTask = getAgentTask("default", reviewed.task.task_id)!;
  workerTask.status = "queued";
  assert.throws(() => saveAgentTask(workerTask, { historicalReviewRepair: { lease_id: "invalid", fencing_token: 1 } }));
  const reviewerTask = getAgentTask("default", reviewer.task.task_id)!;
  reviewerTask.status = "queued";
  assert.throws(() => saveAgentTask(reviewerTask, { historicalReviewRepair: { lease_id: "invalid", fencing_token: 1 } }));
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
  assert.equal(getAgentTask("default", reviewed.task.task_id)?.status, "completed");
  assert.equal(getAgentTask("default", reviewer.task.task_id)?.status, "completed");
});

test("historical review DAG transition cannot use a bare repair flag without a live fence", () => {
  const { dag, reviewer } = fixture();
  const lease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "test-review-repair" });
  assert.ok(lease);
  const task = getAgentTask("default", reviewer.task.task_id)!;
  task.status = "queued";
  saveAgentTask(task, { historicalReviewRepair: { lease_id: lease.lease_id, fencing_token: lease.fencing_token } });
  releaseAgentDagLease(lease);
  dag.status = "ready";
  dag.nodes.find((node) => node.node_id === reviewer.node.node_id)!.status = "queued";
  assert.throws(() => saveAgentDag(dag, { historicalReviewRepair: true }), /Invalid AgentDag transition/);
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
});
