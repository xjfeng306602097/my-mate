import assert from "node:assert/strict";
import test from "node:test";

import { applyHistoricalAgentDagReviewRepair, planHistoricalAgentDagReviewRepair } from "../src/agent-dag-review-repair.js";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, listAgentResults, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, createAgentRun, listAgentRuns, saveAgentRun, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { resetTestRoot } from "./helpers.js";

function fixture() {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "historical-review-provider", name: "Historical review", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://provider.example", models: ["review-model"], default_model: "review-model", api_key: "test-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "review-model" });
  for (const [agentId, role] of [["repair-main", "orchestrator"], ["repair-worker", "worker"], ["repair-reviewer", "reviewer"]] as const) {
    upsertAgentDefinition({ agentId, name: agentId, createdBy: "test", version: { role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "review-model", allow_runtime_override: false }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
  }
  const main = createAgentBindingSnapshot({ agentId: "repair-main" });
  const worker = createAgentBindingSnapshot({ agentId: "repair-worker" });
  const reviewerBinding = createAgentBindingSnapshot({ agentId: "repair-reviewer" });
  const session = createSession({ title: "Historical review", provider_connection_id: connection.connection_id, model: "review-model" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "historical-review", title: "Historical review", objective: "Review durable results", orchestratorBinding: main, policy: { max_total_agent_runs: 4, require_reviewer: true }, createdBy: "test" });
  const work = addAgentDagTask({ dag, name: "Worker", objective: "Produce", binding: worker, idempotencyKey: "repair-work" });
  const review = addAgentDagTask({ dag, name: "Reviewer", objective: "Review", binding: reviewerBinding, role: "reviewer", dependsOn: [work.node.node_id], context: { review_task_id: work.task.task_id }, idempotencyKey: "repair-review" });
  work.node.reviewer_node_id = review.node.node_id;
  work.task.status = "running";
  review.task.status = "running";
  saveAgentTask(work.task);
  saveAgentTask(review.task);
  dag.status = "running";
  work.node.status = "running";
  review.node.status = "running";
  saveAgentDag(dag);
  const durableRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: worker, workflowRunId: dag.dag_id, nodeRunId: work.node.node_id });
  durableRun.status = "completed";
  durableRun.finished_at = new Date().toISOString();
  saveAgentRun(durableRun);
  saveAgentResult({ task_id: work.task.task_id, agent_run_id: durableRun.agent_run_id, producer_node_id: work.node.node_id, producer_task_id: work.task.task_id, status: "completed", summary: "durable", output: {}, artifact_refs: [], verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 1 });
  work.node.status = "completed";
  review.node.status = "completed";
  work.task.status = "completed";
  review.task.status = "completed";
  saveAgentTask(work.task);
  saveAgentTask(review.task);
  const oldParent = createAgentRun({ workspaceId: "default", kind: "conversation", bindingSnapshot: main, sessionId: session.session_id, workflowRunId: dag.dag_id, metadata: { root_orchestrator: true } });
  oldParent.status = "completed";
  oldParent.finished_at = new Date().toISOString();
  saveAgentRun(oldParent);
  const oldReview = createAgentRun({ workspaceId: "default", kind: "review", bindingSnapshot: reviewerBinding, workflowRunId: dag.dag_id, nodeRunId: review.node.node_id, parentAgentRunId: oldParent.agent_run_id });
  oldReview.status = "completed";
  oldReview.finished_at = new Date().toISOString();
  saveAgentRun(oldReview);
  dag.status = "completed";
  saveAgentDag(dag);
  return { dag, work, review, oldParent, oldReview };
}

test("historical review repair queues only its Reviewer and pins the requested durable result", () => {
  const { dag, work, review } = fixture();
  const resultId = listAgentResults(work.task.task_id)[0]!.result_id;
  const plan = planHistoricalAgentDagReviewRepair({ workspaceId: "default", dagId: dag.dag_id, reviewerNodeId: review.node.node_id, resultIds: [resultId] });
  assert.equal(plan.eligible, true);
  applyHistoricalAgentDagReviewRepair({ plan, actor: "test" });
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "ready");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === work.node.node_id)?.status, "completed");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === review.node.node_id)?.status, "queued");
  assert.deepEqual(getAgentTask("default", review.task.task_id)?.context.review_task_ids, [work.task.task_id]);
});

for (const verdict of ["accepted", "rejected"] as const) {
  test(`historical review repair executes only Reviewer and preserves the requested pin (${verdict})`, async () => {
    const { dag, work, review, oldParent, oldReview } = fixture();
    const old = listAgentResults(work.task.task_id)[0]!;
    const replacementRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: createAgentBindingSnapshot({ agentId: "repair-worker" }), workflowRunId: dag.dag_id, nodeRunId: work.node.node_id, attempt: 2 });
    replacementRun.status = "completed";
    replacementRun.finished_at = new Date().toISOString();
    saveAgentRun(replacementRun);
    const replacement = saveAgentResult({ task_id: work.task.task_id, agent_run_id: replacementRun.agent_run_id, producer_node_id: work.node.node_id, producer_task_id: work.task.task_id, status: "completed", summary: "new durable", output: {}, artifact_refs: [], verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 2 });
    review.node.metadata.review_result_bindings = { [work.task.task_id]: { result_id: old.result_id, state_revision: 1, producer_node_id: work.node.node_id, producer_task_id: work.task.task_id, result_digest: "old" } };
    saveAgentDag(dag);
    const plan = planHistoricalAgentDagReviewRepair({ workspaceId: "default", dagId: dag.dag_id, reviewerNodeId: review.node.node_id, resultIds: [replacement.result_id] });
    applyHistoricalAgentDagReviewRepair({ plan, actor: "test" });
    const workerRunsBefore = listAgentRuns("default").filter((run) => run.node_run_id === work.node.node_id).length;
    const reviewerRunsBefore = listAgentRuns("default").filter((run) => run.node_run_id === review.node.node_id).length;
    const runner = new AgentDagRunner({ turnHandler: async ({ sessionId }) => {
      const session = (await import("../src/session-store.js")).getSession(sessionId)!;
      return { session, assistantMessage: createSessionMessage({ session_id: sessionId, role: "orchestrator", kind: "text", content: { text: JSON.stringify({ verdict, criteria: [{ name: "durable", passed: verdict === "accepted", detail: "checked" }], issues: verdict === "accepted" ? [] : ["reject"], required_revisions: verdict === "accepted" ? [] : ["revise"] }) } }) };
    } });
    const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(listAgentRuns("default").filter((run) => run.node_run_id === review.node.node_id).length, reviewerRunsBefore + 1);
    assert.equal(listAgentRuns("default").filter((run) => run.node_run_id === work.node.node_id).length, workerRunsBefore);
    assert.equal(listAgentResults(work.task.task_id).find((result) => result.result_id === old.result_id)?.verification.status, "unverified");
    assert.equal(listAgentResults(work.task.task_id).find((result) => result.result_id === replacement.result_id)?.verification.status, verdict === "accepted" ? "verified" : "rejected");
    assert.equal((getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === review.node.node_id)?.metadata.review_result_bindings as Record<string, { result_id: string }>)[work.task.task_id]?.result_id, replacement.result_id);
    assert.equal((getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === review.node.node_id)?.metadata.dependency_result_bindings as Record<string, { result_id: string }>)[work.node.node_id]?.result_id, replacement.result_id);
    assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === work.node.node_id)?.metadata.completed_result_id, undefined);
    assert.equal(outcome.status, verdict === "accepted" ? "completed" : "waiting_human");
    assert.equal(listAgentRuns("default").find((run) => run.agent_run_id === oldParent.agent_run_id)?.status, "completed");
    assert.equal(listAgentRuns("default").find((run) => run.agent_run_id === oldReview.agent_run_id)?.status, "completed");
    assert.equal(listAgentRuns("default").some((run) => run.metadata.historical_review_repair_parent_run_id === oldParent.agent_run_id), true);
  });
}
