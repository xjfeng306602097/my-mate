import assert from "node:assert/strict";
import test from "node:test";

import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { addAgentDagTask, createAgentDag, createAgentDagGate, getAgentDag, getAgentDagRetryPlan, getAgentTask, listAgentDagGates, recoverInterruptedAgentDags, resolveAgentDagGate, retryAgentDag, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, createAgentRun, getAgentRun, listAgentRuns, upsertAgentDefinition, saveAgentRun } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { beginTaskCheckpoint, transitionTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { createConversationAction, listConversationActions, saveConversationAction } from "../src/conversation-action-store.js";
import { acquireAgentDagLease, releaseAgentDagLease } from "../src/agent-dag-lease-store.js";
import { AgentDagSupervisor } from "../src/agent-dag-supervisor.js";
import { resetTestRoot } from "./helpers.js";

function setupBinding(agentId = "historical-recovery-agent", role: "worker" | "reviewer" = "worker") {
  const connection = upsertProviderConnection({
    connection_id: "historical-recovery-provider", name: "Historical recovery provider", agent_runtime: "glm",
    provider: "fixture", protocol: "openai-compatible", base_url: "https://fixture.invalid",
    models: ["fixture-model"], default_model: "fixture-model", api_key: "fixture-key",
    credential_source: "managed", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "fixture-model",
  });
  upsertAgentDefinition({
    agentId, name: "Historical recovery agent", createdBy: "test", version: {
      role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return createAgentBindingSnapshot({ agentId });
}

function saveRecoveryResult(taskId: string, runId: string, nodeId: string, satisfied: boolean) {
  return saveAgentResult({ task_id: taskId, agent_run_id: runId, producer_node_id: nodeId, producer_task_id: taskId,
    status: satisfied ? "completed" : "blocked", summary: "Bounded attempt finished.", output: {}, artifact_refs: [],
    verification: { status: satisfied ? "verified" : "rejected", reviewer_agent_run_id: null,
      evidence: { completion_contract: { satisfied } } }, error_code: satisfied ? null : "agent_task_incomplete", state_revision: 0 });
}

for (const accepted of [false, true]) {
  test(`terminal DAG reconciles a ghost run only from its accepted receipt: ${accepted}`, () => {
    resetTestRoot();
    const binding = setupBinding();
    const parent = createSession({ title: "Terminal mirror", provider_connection_id: binding.provider_connection_id, model: binding.model });
    const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "terminal-mirror",
      title: "Terminal mirror", objective: "Never redispatch finished work.", orchestratorBinding: binding, createdBy: "test" });
    const added = addAgentDagTask({ dag, name: "Done", objective: "Return the result.", binding, idempotencyKey: "terminal-mirror-task" });
    const run = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id,
      nodeRunId: added.node.node_id, metadata: { execution_generation: 1 } });
    added.task.status = "running";
    added.task.assigned_agent_run_id = run.agent_run_id;
    saveAgentTask(added.task);
    dag.nodes[0]!.status = "running";
    dag.nodes[0]!.metadata.execution_generation = 1;
    dag.status = "running";
    saveAgentDag(dag);
    const receipt = saveRecoveryResult(added.task.task_id, run.agent_run_id, added.node.node_id, accepted);
    added.task.status = "completed";
    saveAgentTask(added.task);
    dag.nodes[0]!.status = "completed";
    dag.status = "completed";
    saveAgentDag(dag);
    const lease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "still-live" })!;
    recoverInterruptedAgentDags("default");
    assert.equal(getAgentRun(run.agent_run_id)?.status, "running");
    releaseAgentDagLease(lease);
    recoverInterruptedAgentDags("default");
    assert.equal(getAgentRun(run.agent_run_id)?.status, accepted ? "completed" : "running");
    if (accepted) assert.equal(getAgentRun(run.agent_run_id)?.finished_at, receipt.created_at);
    assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
    assert.equal(listAgentRuns("default").length, 1);
    assert.equal(recoverInterruptedAgentDags("default").length, 0);
  });
}

test("recovery reconciles a split historical DAG without replaying terminal or receipt-unknown attempts", () => {
  resetTestRoot();
  const binding = setupBinding();
  const parent = createSession({ title: "Historical recovery", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "historical-recovery", title: "Historical recovery", objective: "Repair only durable projection drift.", orchestratorBinding: binding, createdBy: "test" });
  const failed = addAgentDagTask({ dag, name: "Failed branch", objective: "Preserve a real failure.", binding, idempotencyKey: "historical-failed" });
  const uncertain = addAgentDagTask({ dag, name: "Uncertain branch", objective: "Do not replay an ambiguous attempt.", binding, idempotencyKey: "historical-uncertain" });
  const cancelled = addAgentDagTask({ dag, name: "Cancelled branch", objective: "Preserve user cancellation.", binding, idempotencyKey: "historical-cancelled" });
  const completed = addAgentDagTask({ dag, name: "Completed branch", objective: "Preserve completed work.", binding, idempotencyKey: "historical-completed" });
  const failedRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: failed.node.node_id, metadata: { execution_generation: 2 } });
  const uncertainRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: uncertain.node.node_id, metadata: { execution_generation: 2 } });
  const cancelledRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: cancelled.node.node_id, metadata: { execution_generation: 2 } });
  const completedRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: completed.node.node_id, metadata: { execution_generation: 2 } });

  const failedTask = getAgentTask("default", failed.task.task_id)!;
  failedTask.status = "running";
  failedTask.assigned_agent_run_id = failedRun.agent_run_id;
  saveAgentTask(failedTask);
  const uncertainTask = getAgentTask("default", uncertain.task.task_id)!;
  uncertainTask.assigned_agent_run_id = uncertainRun.agent_run_id;
  const cancelledTask = getAgentTask("default", cancelled.task.task_id)!;
  cancelledTask.status = "running";
  cancelledTask.assigned_agent_run_id = cancelledRun.agent_run_id;
  saveAgentTask(cancelledTask);
  const completedTask = getAgentTask("default", completed.task.task_id)!;
  completedTask.status = "running";
  completedTask.assigned_agent_run_id = completedRun.agent_run_id;
  saveAgentTask(completedTask);
  const failedNode = dag.nodes.find((node) => node.node_id === failed.node.node_id)!;
  failedNode.status = "running";
  failedNode.metadata = { ...failedNode.metadata, execution_generation: 2 };
  const uncertainNode = dag.nodes.find((node) => node.node_id === uncertain.node.node_id)!;
  uncertainNode.metadata = { ...uncertainNode.metadata, execution_generation: 2 };
  const cancelledNode = dag.nodes.find((node) => node.node_id === cancelled.node.node_id)!;
  cancelledNode.status = "running";
  cancelledNode.metadata = { ...cancelledNode.metadata, execution_generation: 2 };
  const completedNode = dag.nodes.find((node) => node.node_id === completed.node.node_id)!;
  completedNode.status = "running";
  completedNode.metadata = { ...completedNode.metadata, execution_generation: 2 };
  dag.status = "running";
  saveAgentDag(dag);

  failedRun.status = "failed";
  failedRun.error_code = "historical_failure";
  failedRun.finished_at = new Date().toISOString();
  saveAgentRun(failedRun);
  failedTask.status = "failed";
  saveAgentTask(failedTask);
  uncertainTask.status = "running";
  saveAgentTask(uncertainTask);
  cancelledRun.status = "cancelled";
  cancelledRun.finished_at = new Date().toISOString();
  saveAgentRun(cancelledRun);
  cancelledTask.status = "cancelled";
  saveAgentTask(cancelledTask);
  completedRun.status = "completed";
  completedRun.finished_at = new Date().toISOString();
  saveAgentRun(completedRun);
  saveRecoveryResult(completedTask.task_id, completedRun.agent_run_id, completedNode.node_id, true);
  completedTask.status = "completed";
  saveAgentTask(completedTask);

  assert.ok(recoverInterruptedAgentDags("default").some((item) => item.dag_id === dag.dag_id));
  const recovered = getAgentDag("default", dag.dag_id)!;
  assert.equal(recovered.nodes.find((node) => node.node_id === failed.node.node_id)?.status, "failed");
  assert.equal(getAgentTask("default", failed.task.task_id)?.status, "failed");
  assert.equal(getAgentRun(failedRun.agent_run_id)?.status, "failed");
  assert.equal(recovered.nodes.find((node) => node.node_id === uncertain.node.node_id)?.status, "blocked");
  assert.equal(getAgentTask("default", uncertain.task.task_id)?.status, "blocked");
  assert.equal(getAgentRun(uncertainRun.agent_run_id)?.status, "running");
  assert.ok(listAgentDagGates("default", dag.dag_id).some((gate) => gate.node_id === uncertain.node.node_id && gate.category === "dispatch_receipt" && gate.status === "pending"));
  assert.equal(recovered.nodes.find((node) => node.node_id === cancelled.node.node_id)?.status, "cancelled");
  assert.equal(recovered.nodes.find((node) => node.node_id === completed.node.node_id)?.status, "completed");
  assert.equal(recovered.status, "waiting_human");
  const retry = getAgentDagRetryPlan("default", dag.dag_id);
  assert.equal(retry.retryable, false);
  assert.equal(retry.reason_code, "agent_dag_dispatch_receipt_pending");
});

test("recovery accepts queued projections only with a pinned completed node result", () => {
  resetTestRoot();
  const binding = setupBinding("queued-terminal-recovery-agent");
  const parent = createSession({ title: "Queued terminal recovery", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "queued-terminal-recovery", title: "Queued terminal recovery", objective: "Reconcile a durable completed attempt.", orchestratorBinding: binding, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Completed worker", objective: "Use the already completed attempt.", binding, idempotencyKey: "queued-terminal-worker" });
  const run = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id, metadata: { execution_generation: 1 } });
  run.status = "completed";
  run.finished_at = new Date().toISOString();
  saveAgentRun(run);
  const task = getAgentTask("default", added.task.task_id)!;
  task.assigned_agent_run_id = run.agent_run_id;
  saveAgentTask(task);
  const node = dag.nodes.find((candidate) => candidate.node_id === added.node.node_id)!;
  const result = saveRecoveryResult(task.task_id, run.agent_run_id, node.node_id, true);
  node.metadata = { ...node.metadata, execution_generation: 1, completed_result_id: result.result_id };
  dag.status = "running";
  saveAgentDag(dag);

  assert.doesNotThrow(() => recoverInterruptedAgentDags("default"));
  assert.equal(getAgentTask("default", task.task_id)?.status, "completed");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((candidate) => candidate.node_id === node.node_id)?.status, "completed");
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
});

for (const status of ["queued", "accepted", "running"] as const) {
  for (const satisfied of [false, true]) {
    test(`a completed attempt cannot complete an unaccepted ${status} task with satisfied=${satisfied}`, () => {
      resetTestRoot();
      const binding = setupBinding();
      const parent = createSession({ title: "Attempt is not node completion", provider_connection_id: binding.provider_connection_id, model: binding.model });
      const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "attempt-not-completion", title: "Attempt recovery", objective: "Keep unfinished work unfinished.", orchestratorBinding: binding, createdBy: "test" });
      const added = addAgentDagTask({ dag, name: "Unfinished worker", objective: "Continue until accepted.", binding, idempotencyKey: "unfinished-worker" });
      const run = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id, metadata: { execution_generation: 1 } });
      run.status = "completed";
      run.finished_at = new Date().toISOString();
      saveAgentRun(run);
      saveRecoveryResult(added.task.task_id, run.agent_run_id, added.node.node_id, satisfied);
      const task = getAgentTask("default", added.task.task_id)!;
      task.status = status;
      task.assigned_agent_run_id = run.agent_run_id;
      saveAgentTask(task);
      added.node.status = status;
      added.node.metadata = { ...added.node.metadata, execution_generation: 1 };
      dag.status = "running";
      saveAgentDag(dag);

      recoverInterruptedAgentDags("default");

      const recovered = getAgentDag("default", dag.dag_id)!;
      assert.equal(recovered.nodes[0]?.status, status === "queued" ? "queued" : "blocked");
      assert.equal(getAgentTask("default", task.task_id)?.status, status === "queued" ? "queued" : "blocked");
      assert.notEqual(recovered.status, "completed");
      assert.equal(getAgentRun(run.agent_run_id)?.status, "completed");
    });
  }
}

for (const status of ["running", "accepted"] as const) {
  for (const unknownWrite of [false, true]) {
    test(`waiting DAG recovers orphaned ${status} node with unknownWrite=${unknownWrite} and preserves its Gate`, async () => {
      resetTestRoot();
      const binding = setupBinding();
      const parent = createSession({ title: "Mixed waiting recovery", provider_connection_id: binding.provider_connection_id, model: binding.model });
      const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "mixed-waiting", title: "Mixed waiting", objective: "Recover orphaned work without resolving human decisions.", orchestratorBinding: binding, createdBy: "test" });
      const waiting = addAgentDagTask({ dag, name: "Waiting branch", objective: "Wait for approval.", binding, idempotencyKey: "waiting-branch" });
      waiting.task.status = "blocked";
      saveAgentTask(waiting.task);
      waiting.node.status = "blocked";
      const gate = createAgentDagGate({ dag, node: waiting.node, task: waiting.task,
        config: { gate_type: "approval", category: "completion_contract", prompt: "Review evidence.", input_schema: {}, auto_resume: true } });
      const added = addAgentDagTask({ dag, name: "Orphaned branch", objective: "Recover persisted progress.", binding, idempotencyKey: "orphaned-branch" });
      const child = createSession({ title: "Orphaned child", provider_connection_id: binding.provider_connection_id, model: binding.model });
      const message = createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: "Persisted progress" } });
      const checkpoint = beginTaskCheckpoint({ session: child, sourceUserMessageId: message.message_id });
      transitionTaskCheckpoint(checkpoint, { status: "resumable", reason: "server_restart", detail: "Interrupted child." });
      const run = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id,
        sessionId: child.session_id, metadata: { execution_generation: 3, execution_boundary: "control-plane-in-process" } });
      const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "unknown-action",
        toolName: unknownWrite ? "workspace_apply_operations" : "web_fetch",
        arguments: unknownWrite ? { operations: [{ kind: "write_file", path: "result.txt", content: "unknown" }] } : { url: "https://fixture.invalid" },
        riskLevel: unknownWrite ? "T2" : "T0", checkpointReadOnly: !unknownWrite });
      action.status = "unknown";
      saveConversationAction(action);
      added.task.status = status;
      added.task.assigned_agent_run_id = run.agent_run_id;
      saveAgentTask(added.task);
      added.node.status = status;
      added.node.metadata = { ...added.node.metadata, execution_generation: 3 };
      dag.status = "running";
      saveAgentDag(dag);
      dag.status = "waiting_human";
      saveAgentDag(dag);
      const lease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "still-live" });
      assert.ok(lease);
      assert.equal(recoverInterruptedAgentDags("default").length, 0);
      assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === added.node.node_id)?.status, status);
      releaseAgentDagLease(lease);
      let dispatches = 0;
      const supervisor = new AgentDagSupervisor({ listDags: () => [getAgentDag("default", dag.dag_id)!],
        recoverInterrupted: () => recoverInterruptedAgentDags("default"), run: async () => { dispatches += 1; } });
      assert.deepEqual(supervisor.superviseOnce().recovered, [dag.dag_id]);
      await supervisor.waitForIdle();

      const recovered = getAgentDag("default", dag.dag_id)!;
      assert.equal(recovered.status, "waiting_human");
      assert.equal(recovered.nodes.find((node) => node.node_id === added.node.node_id)?.status, unknownWrite ? "blocked" : "queued");
      assert.equal(getAgentTask("default", added.task.task_id)?.assigned_agent_run_id, run.agent_run_id);
      assert.equal(getAgentRun(run.agent_run_id)?.status, "running");
      assert.equal(listAgentDagGates("default", dag.dag_id).find((item) => item.gate_id === gate.gate_id)?.status, "pending");
      assert.equal(listAgentDagGates("default", dag.dag_id).filter((item) => item.category === "dispatch_receipt" && item.status === "pending").length, unknownWrite ? 1 : 0);
      assert.equal(dispatches, 0);
      assert.equal(listAgentRuns("default").filter((item) => item.node_run_id === added.node.node_id).length, 1);
      assert.equal(listConversationActions(child.session_id)[0]?.status, "unknown");
      assert.equal(recoverInterruptedAgentDags("default").length, 0);
    });
  }
}

test("queued to terminal remains invalid without terminal recovery evidence", () => {
  resetTestRoot();
  const binding = setupBinding("queued-terminal-no-evidence-agent");
  const parent = createSession({ title: "Queued terminal without evidence", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "queued-terminal-no-evidence", title: "Queued terminal without evidence", objective: "Reject unsupported projection repair.", orchestratorBinding: binding, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Unproven worker", objective: "Must remain queued.", binding, idempotencyKey: "queued-terminal-unproven" });
  const task = getAgentTask("default", added.task.task_id)!;
  task.status = "completed";
  assert.throws(() => saveAgentTask(task, { recovery: true }), { code: "invalid_lifecycle_transition" });
});

test("a historical receipt can only be abandoned explicitly before a new generation runs", async () => {
  resetTestRoot();
  const binding = setupBinding();
  const parent = createSession({ title: "Historical receipt abandon", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "historical-receipt-abandon", title: "Historical receipt abandon", objective: "Explicitly abandon the unknown attempt.", orchestratorBinding: binding, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Historical dispatch", objective: "Produce a durable result.", binding, idempotencyKey: "historical-receipt-node" });
  const historicalRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id, metadata: { execution_generation: 2 } });
  const task = getAgentTask("default", added.task.task_id)!;
  task.status = "running";
  task.assigned_agent_run_id = historicalRun.agent_run_id;
  saveAgentTask(task);
  const node = dag.nodes.find((candidate) => candidate.node_id === added.node.node_id)!;
  node.status = "running";
  node.metadata = { ...node.metadata, execution_generation: 2 };
  dag.status = "running";
  saveAgentDag(dag);

  recoverInterruptedAgentDags("default");
  const gate = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.category === "dispatch_receipt" && candidate.status === "pending");
  assert.ok(gate, "Historical attempt without a receipt must require review.");
  assert.equal(getAgentDagRetryPlan("default", dag.dag_id).reason_code, "agent_dag_dispatch_receipt_pending");
  assert.throws(() => retryAgentDag("default", dag.dag_id, "bypass receipt review"), { code: "agent_dag_dispatch_receipt_pending" });
  for (const input of [
    { approved: true, response: { decision: "inspect" } },
    { approved: true, response: {} },
    { approved: false, response: { decision: "abandon" } },
  ]) {
    assert.throws(() => resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, resolvedBy: "test", ...input }), { code: "agent_dag_dispatch_receipt_decision_invalid" });
    assert.equal(listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.gate_id === gate.gate_id)?.status, "pending");
  }

  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "abandon" }, resolvedBy: "test" });
  let calls = 0;
  const outcome = await new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Replacement attempt completed." } }) };
  } }).run({ workspaceId: "default", dagId: dag.dag_id });

  assert.equal(outcome.status, "completed");
  assert.equal(calls, 1);
  assert.equal(getAgentRun(historicalRun.agent_run_id)?.status, "cancelled");
  assert.equal(getAgentRun(historicalRun.agent_run_id)?.error_code, "agent_dag_dispatch_receipt_abandoned");
  const runs = listAgentRuns("default").filter((candidate) => candidate.workflow_run_id === dag.dag_id && candidate.node_run_id === added.node.node_id);
  assert.equal(runs.length, 2);
  const replacement = runs.find((candidate) => candidate.agent_run_id !== historicalRun.agent_run_id)!;
  assert.equal(replacement.status, "completed");
  assert.equal(replacement.metadata.execution_generation, 3);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((candidate) => candidate.node_id === added.node.node_id)?.status, "completed");
  assert.ok(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.node_id === added.node.node_id && event.type === "node.dispatch_receipt_abandoned"));
});

test("recovery does not replay an unknown boundary even when its child checkpoint is durable", () => {
  resetTestRoot();
  const binding = setupBinding();
  const parent = createSession({ title: "Unknown boundary recovery", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "unknown-boundary-recovery", title: "Unknown boundary recovery", objective: "Require receipt review.", orchestratorBinding: binding, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Unknown worker", objective: "Never replay an unclassified dispatch.", binding, idempotencyKey: "unknown-boundary-worker" });
  const child = createSession({ title: "Unknown child", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const sourceMessage = createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: "Interrupted work" } });
  beginTaskCheckpoint({ session: child, sourceUserMessageId: sourceMessage.message_id });
  const run = createAgentRun({
    workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id,
    sessionId: child.session_id, metadata: { execution_generation: 1, execution_boundary: "unknown-boundary" },
  });
  const task = getAgentTask("default", added.task.task_id)!;
  task.status = "running";
  task.assigned_agent_run_id = run.agent_run_id;
  saveAgentTask(task);
  const node = dag.nodes.find((candidate) => candidate.node_id === added.node.node_id)!;
  node.status = "running";
  node.metadata = { ...node.metadata, execution_generation: 1 };
  dag.status = "running";
  saveAgentDag(dag);

  recoverInterruptedAgentDags("default");

  const recovered = getAgentDag("default", dag.dag_id)!;
  assert.equal(recovered.nodes[0]?.status, "blocked");
  assert.equal(getAgentTask("default", task.task_id)?.status, "blocked");
  assert.ok(listAgentDagGates("default", dag.dag_id).some((gate) => gate.category === "dispatch_receipt" && gate.status === "pending"));
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "run.resumed"), false);
});

test("a stale-generation failure cannot replace a current-generation active node", () => {
  resetTestRoot();
  const binding = setupBinding();
  const parent = createSession({ title: "Generation fence", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "generation-fence", title: "Generation fence", objective: "Ignore stale terminal evidence.", orchestratorBinding: binding, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Current generation", objective: "Keep generation two authoritative.", binding, idempotencyKey: "generation-node" });
  const stale = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id, metadata: { execution_generation: 1 } });
  stale.status = "failed";
  stale.finished_at = new Date().toISOString();
  saveAgentRun(stale);
  const current = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id, metadata: { execution_generation: 2 } });
  const task = getAgentTask("default", added.task.task_id)!;
  task.status = "running";
  task.assigned_agent_run_id = current.agent_run_id;
  saveAgentTask(task);
  const node = dag.nodes.find((candidate) => candidate.node_id === added.node.node_id)!;
  node.status = "running";
  node.metadata = { ...node.metadata, execution_generation: 2 };
  dag.status = "running";
  saveAgentDag(dag);

  recoverInterruptedAgentDags("default");
  const recovered = getAgentDag("default", dag.dag_id)!;
  assert.equal(recovered.nodes[0]?.status, "blocked");
  assert.notEqual(recovered.nodes[0]?.status, "failed");
  assert.equal(getAgentRun(stale.agent_run_id)?.status, "failed");
  assert.equal(getAgentRun(current.agent_run_id)?.status, "running");
});

test("recovery does not let an old terminal attempt replace a queued revision or reviewer rework", () => {
  resetTestRoot();
  const binding = setupBinding();
  const reviewerBinding = setupBinding("historical-recovery-reviewer", "reviewer");
  const parent = createSession({ title: "Revision generation fence", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "revision-generation-fence", title: "Revision generation fence", objective: "Keep new revision work authoritative.", orchestratorBinding: binding, createdBy: "test" });
  const synthesis = addAgentDagTask({ dag, name: "Synthesis", objective: "Revise the synthesis.", binding, idempotencyKey: "revision-synthesis" });
  const reviewer = addAgentDagTask({ dag, name: "Reviewer", objective: "Review the revision.", binding: reviewerBinding, role: "reviewer", kind: "reviewer", dependsOn: [synthesis.node.node_id], idempotencyKey: "revision-reviewer" });
  const oldSynthesis = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: synthesis.node.node_id, metadata: { execution_generation: 1 } });
  oldSynthesis.status = "completed";
  oldSynthesis.finished_at = new Date().toISOString();
  saveAgentRun(oldSynthesis);
  const newSynthesis = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: synthesis.node.node_id, metadata: { execution_generation: 2 } });
  const oldReviewer = createAgentRun({ workspaceId: "default", kind: "review", bindingSnapshot: reviewerBinding, workflowRunId: dag.dag_id, nodeRunId: reviewer.node.node_id, metadata: { execution_generation: 1 } });
  oldReviewer.status = "completed";
  oldReviewer.finished_at = new Date().toISOString();
  saveAgentRun(oldReviewer);
  const synthesisNode = dag.nodes.find((candidate) => candidate.node_id === synthesis.node.node_id)!;
  synthesisNode.status = "queued";
  synthesisNode.metadata = { ...synthesisNode.metadata, execution_generation: 1, next_execution_origin: "revision", dependency_bindings: {} };
  const reviewerNode = dag.nodes.find((candidate) => candidate.node_id === reviewer.node.node_id)!;
  reviewerNode.status = "queued";
  reviewerNode.metadata = { ...reviewerNode.metadata, execution_generation: 1, review_verdict: "rework", auto_rework_round: 1 };
  dag.status = "running";
  saveAgentDag(dag);
  const synthesisTask = getAgentTask("default", synthesis.task.task_id)!;
  synthesisTask.status = "running";
  synthesisTask.assigned_agent_run_id = newSynthesis.agent_run_id;
  saveAgentTask(synthesisTask);

  recoverInterruptedAgentDags("default");
  const recovered = getAgentDag("default", dag.dag_id)!;
  const recoveredSynthesis = recovered.nodes.find((candidate) => candidate.node_id === synthesis.node.node_id)!;
  const recoveredReviewer = recovered.nodes.find((candidate) => candidate.node_id === reviewer.node.node_id)!;
  assert.equal(recoveredSynthesis.status, "blocked");
  assert.equal(recoveredSynthesis.metadata.execution_generation, 2);
  assert.equal(recoveredReviewer.status, "queued");
  assert.equal(recoveredReviewer.metadata.review_verdict, "rework");
  assert.equal(getAgentRun(oldSynthesis.agent_run_id)?.status, "completed");
  assert.equal(getAgentRun(oldReviewer.agent_run_id)?.status, "completed");
  assert.ok(listAgentDagGates("default", dag.dag_id).some((gate) => gate.node_id === synthesis.node.node_id && gate.category === "dispatch_receipt" && gate.status === "pending"));
});
