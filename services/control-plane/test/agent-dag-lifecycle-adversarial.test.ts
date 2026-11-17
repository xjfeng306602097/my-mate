import assert from "node:assert/strict";
import test from "node:test";

import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { getAgentDagLease } from "../src/agent-dag-lease-store.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, listAgentDagGates, listAgentResults, resolveAgentDagGate, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

function fixture() {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "lifecycle-adversarial-provider", name: "Lifecycle adversarial provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://lifecycle-adversarial.invalid", models: ["lifecycle-adversarial-model"], default_model: "lifecycle-adversarial-model", api_key: "test-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "isolated fixture", duration_ms: 1, model: "lifecycle-adversarial-model" });
  upsertAgentDefinition({
    agentId: "lifecycle-adversarial-agent", name: "Lifecycle adversarial agent", createdBy: "test",
    version: { role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "lifecycle-adversarial-model", allow_runtime_override: false }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } },
  });
  const binding = createAgentBindingSnapshot({ agentId: "lifecycle-adversarial-agent" });
  const session = createSession({ title: "Lifecycle adversarial", provider_connection_id: binding.provider_connection_id, model: binding.model });
  return { binding, session };
}

function completedTurn(input: Parameters<ConstructorParameters<typeof AgentDagRunner>[0]["turnHandler"]>[0], text: string) {
  const session = getSession(input.sessionId)!;
  return {
    session,
    assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text } }),
    providerEvidence: { response_source: "provider" as const, provider: "glm", model: "lifecycle-adversarial-model", usage: { input_tokens: 3, output_tokens: 2 } } as never,
  };
}

test("Human Gate resolution does not replay a completed join dependency or synthesis", { timeout: 10_000 }, async () => {
  const { binding, session } = fixture();
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "lifecycle-gate", title: "Lifecycle gate", objective: "Preserve completed parallel work.", orchestratorBinding: binding, policy: { max_concurrency: 2, max_total_agent_runs: 3, max_total_tool_rounds: 2 }, createdBy: "test" });
  const completed = addAgentDagTask({ dag, name: "Completed branch", objective: "Finish before review.", binding, idempotencyKey: "lifecycle-completed" });
  const gate = addAgentDagTask({ dag, name: "Approval", objective: "Approve the join.", binding, kind: "human_gate", humanGate: { gate_type: "approval", prompt: "Approve.", input_schema: { type: "object" }, auto_resume: false }, idempotencyKey: "lifecycle-gate-node" });
  const synthesis = addAgentDagTask({ dag, name: "Synthesis", objective: "Use the completed branch and approval.", binding, dependsOn: [completed.node.node_id, gate.node.node_id], joinPolicy: "all", idempotencyKey: "lifecycle-synthesis" });
  saveAgentDag(dag);

  const calls = new Map<string, number>();
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const taskId = String(getSession(input.sessionId)!.metadata.agent_task_id);
    calls.set(taskId, (calls.get(taskId) || 0) + 1);
    if (taskId === synthesis.task.task_id) {
      assert.equal(getAgentTask("default", completed.task.task_id)?.status, "completed");
      assert.equal(getAgentTask("default", gate.task.task_id)?.status, "completed");
      assert.equal(listAgentResults(completed.task.task_id).length, 1);
    }
    return completedTurn(input, JSON.stringify({ taskId }));
  } });

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.equal(calls.get(completed.task.task_id), 1);
  assert.equal(calls.get(synthesis.task.task_id) || 0, 0);
  const pending = listAgentDagGates("default", dag.dag_id).find((item) => item.node_id === gate.node.node_id && item.status === "pending");
  assert.ok(pending);
  resolveAgentDagGate({ workspaceId: "default", gateId: pending.gate_id, approved: true, response: { approved: true }, resolvedBy: "test" });

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const final = getAgentDag("default", dag.dag_id)!;
  assert.equal(calls.get(completed.task.task_id), 1, "Gate resume must not replay a completed parallel dependency.");
  assert.equal(calls.get(synthesis.task.task_id), 1);
  assert.equal(final.budget_usage.agent_runs, 2);
  assert.equal(final.budget_usage.tokens, 10);
  assert.equal(listAgentRuns("default").filter((run) => run.workflow_run_id === dag.dag_id && [completed.node.node_id, synthesis.node.node_id].includes(run.node_run_id || "")).length, 2);
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.type === "run.completed").length, 1);
  await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(calls.get(synthesis.task.task_id), 1, "Terminal repair must not dispatch synthesis twice.");
});

test("cancelling two concurrently started children terminates them and prevents join dispatch", { timeout: 10_000 }, async () => {
  const { binding, session } = fixture();
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "lifecycle-cancel", title: "Lifecycle cancellation", objective: "Cancel an active parallel pool.", orchestratorBinding: binding, policy: { max_concurrency: 2, max_total_agent_runs: 3 }, createdBy: "test" });
  const fast = addAgentDagTask({ dag, name: "Fast", objective: "Complete.", binding, idempotencyKey: "lifecycle-cancel-fast" });
  const slow = addAgentDagTask({ dag, name: "Slow", objective: "Wait for cancellation.", binding, idempotencyKey: "lifecycle-cancel-slow" });
  const synthesis = addAgentDagTask({ dag, name: "Synthesis", objective: "Must not run after cancellation.", binding, dependsOn: [fast.node.node_id, slow.node.node_id], joinPolicy: "all", idempotencyKey: "lifecycle-cancel-synthesis" });
  saveAgentDag(dag);

  let bothStarted!: () => void;
  const started = new Promise<void>((resolve) => { bothStarted = resolve; });
  const startedTasks = new Set<string>();
  const abortedTasks = new Set<string>();
  const childSessionIds = new Map<string, string>();
  let synthesisCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const taskId = String(getSession(input.sessionId)!.metadata.agent_task_id);
    if (taskId === synthesis.task.task_id) synthesisCalls += 1;
    if (![fast.task.task_id, slow.task.task_id].includes(taskId)) return completedTurn(input, "unexpected");
    childSessionIds.set(taskId, input.sessionId);
    startedTasks.add(taskId);
    if (startedTasks.size === 2) bothStarted();
    await new Promise<void>((_resolve, reject) => input.signal?.addEventListener("abort", () => {
      abortedTasks.add(taskId);
      reject(input.signal?.reason || Object.assign(new Error("cancelled"), { code: "agent_dag_cancelled" }));
    }, { once: true }));
    throw new Error("unreachable");
  } });

  const run = runner.run({ workspaceId: "default", dagId: dag.dag_id });
  await started;
  runner.cancel({ workspaceId: "default", dagId: dag.dag_id, reason: "adversarial cancellation" });
  const outcome = await run;
  assert.equal(outcome.status, "cancelled");
  const final = getAgentDag("default", dag.dag_id)!;
  assert.deepEqual(startedTasks, new Set([fast.task.task_id, slow.task.task_id]), "Both real child turns must start before cancellation.");
  assert.deepEqual(abortedTasks, new Set([fast.task.task_id, slow.task.task_id]));
  assert.equal(final.status, "cancelled");
  assert.equal(final.nodes.find((node) => node.node_id === fast.node.node_id)?.status, "cancelled");
  assert.equal(final.nodes.find((node) => node.node_id === slow.node.node_id)?.status, "cancelled");
  assert.equal(final.nodes.find((node) => node.node_id === synthesis.node.node_id)?.status, "cancelled");
  assert.equal(synthesisCalls, 0);
  const childRuns = listAgentRuns("default").filter((agentRun) => agentRun.workflow_run_id === dag.dag_id && [fast.node.node_id, slow.node.node_id].includes(agentRun.node_run_id || ""));
  assert.equal(childRuns.length, 2);
  assert.ok(childRuns.every((agentRun) => agentRun.status === "cancelled" && agentRun.finished_at !== null));
  assert.ok([...childSessionIds.values()].every((sessionId) => getSession(sessionId)?.status === "cancelled"));
  assert.equal(getAgentDagLease("default", dag.dag_id)?.status, "released");
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.type === "run.cancelled").length, 1);
  assert.equal(final.budget_usage.agent_runs, 2, "Cancellation retains the two dispatched attempts but never reserves the join.");
});
