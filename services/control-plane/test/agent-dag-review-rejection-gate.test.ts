// A rejected review must leave the person something to answer instead of a
// waiting DAG with no Gate (agent_dag_b231daaa).
import assert from "node:assert/strict";
import test from "node:test";

import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { addAgentDagTask, createAgentDag, getAgentDag, listAgentDagGates, resolveAgentDagGate, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

function fixture() {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "review-gate-provider", name: "Review gate provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://review-gate.invalid", models: ["review-gate-model"], default_model: "review-gate-model", api_key: "test-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "isolated fixture", duration_ms: 1, model: "review-gate-model" });
  for (const [agentId, role] of [["review-gate-worker", "worker"], ["review-gate-reviewer", "reviewer"]] as const) {
    upsertAgentDefinition({
      agentId, name: agentId, createdBy: "test",
      version: { role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "review-gate-model", allow_runtime_override: false }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } },
    });
  }
  const worker = createAgentBindingSnapshot({ agentId: "review-gate-worker" });
  const reviewer = createAgentBindingSnapshot({ agentId: "review-gate-reviewer" });
  const session = createSession({ title: "Review gate", provider_connection_id: worker.provider_connection_id, model: worker.model });
  return { worker, reviewer, session };
}

type TurnInput = Parameters<ConstructorParameters<typeof AgentDagRunner>[0]["turnHandler"]>[0];
const taskIdOf = (input: TurnInput) => String(getSession(input.sessionId)!.metadata.agent_task_id);
function reply(input: TurnInput, value: unknown) {
  const session = getSession(input.sessionId)!;
  return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: JSON.stringify(value) } }) };
}
const nodeOf = (dagId: string, nodeId: string) => getAgentDag("default", dagId)!.nodes.find((node) => node.node_id === nodeId)!;

function reviewedDag(key: string) {
  const { worker, reviewer, session } = fixture();
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: key, title: "Reviewed work", objective: "Produce a reviewed result.", orchestratorBinding: worker, createdBy: "test",
    policy: { require_reviewer: true, max_concurrency: 1, max_total_agent_runs: 8 } });
  const work = addAgentDagTask({ dag, name: "Draft", objective: "Write the draft.", binding: worker, idempotencyKey: `${key}-draft` });
  const review = addAgentDagTask({ dag, name: "Review", objective: "Review the draft.", binding: reviewer, role: "reviewer", dependsOn: [work.node.node_id], context: { review_task_id: work.task.task_id }, idempotencyKey: `${key}-review` });
  saveAgentDag(dag);
  const calls = new Map<string, number>();
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const taskId = taskIdOf(input);
    const attempt = (calls.get(taskId) || 0) + 1;
    calls.set(taskId, attempt);
    if (taskId !== review.task.task_id) return reply(input, { draft: `version ${attempt}` });
    const rejected = attempt === 1;
    return reply(input, { verdict: rejected ? "rejected" : "accepted", criteria: [{ name: "quality", passed: !rejected, detail: "Checked" }],
      issues: rejected ? ["The draft misses the summary."] : [], required_revisions: rejected ? ["Add a summary."] : [] });
  } });
  return { dag, work, review, calls, runner };
}

async function runToRejectionGate(input: ReturnType<typeof reviewedDag>) {
  const { dag, review, runner } = input;
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "waiting_human");
  const gate = listAgentDagGates("default", dag.dag_id).find((item) => item.node_id === review.node.node_id && item.status === "pending");
  assert.ok(gate, "A rejected review must open a Gate the person can answer.");
  assert.equal(gate.category, "review_rejection");
  assert.match(gate.prompt, /Add a summary/u);
  const waiting = getAgentDag("default", dag.dag_id)!;
  assert.equal((waiting.blocking_reason?.details as { pending_gate_id?: string | null }).pending_gate_id, gate.gate_id);
  assert.notEqual(waiting.blocking_reason?.code, "runtime_unavailable");
  return gate;
}

test("a rejected review opens a Gate; choosing rework reruns the work and the review", { timeout: 15_000 }, async () => {
  const context = reviewedDag("review-gate-rework");
  const gate = await runToRejectionGate(context);
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "continue" }, resolvedBy: "test" });
  const outcome = await context.runner.run({ workspaceId: "default", dagId: context.dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(context.calls.get(context.work.task.task_id), 2);
  assert.equal(context.calls.get(context.review.task.task_id), 2);
  assert.equal(nodeOf(context.dag.dag_id, context.review.node.node_id).metadata.review_verdict, "accepted");
});

test("a rejected review can be overridden: the result is used as it is and nothing reruns", { timeout: 15_000 }, async () => {
  const context = reviewedDag("review-gate-accept");
  const gate = await runToRejectionGate(context);
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "accept_partial" }, resolvedBy: "test" });
  const outcome = await context.runner.run({ workspaceId: "default", dagId: context.dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(context.calls.get(context.work.task.task_id), 1);
  assert.equal(context.calls.get(context.review.task.task_id), 1);
  const review = nodeOf(context.dag.dag_id, context.review.node.node_id);
  assert.equal(review.status, "completed");
  assert.deepEqual(review.metadata.review_rejection_decision, { decision: "accept_partial", gate_id: gate.gate_id, original_verdict: "rejected" });
});

test("stopping at a rejected review fails the DAG", { timeout: 15_000 }, async () => {
  const context = reviewedDag("review-gate-stop");
  const gate = await runToRejectionGate(context);
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: false, response: { decision: "stop" }, resolvedBy: "test" });
  const outcome = await context.runner.run({ workspaceId: "default", dagId: context.dag.dag_id });
  assert.equal(outcome.status, "failed");
  assert.equal(nodeOf(context.dag.dag_id, context.review.node.node_id).metadata.error_code, "review_rejection_stopped");
  assert.equal(context.calls.get(context.work.task.task_id), 1);
});
