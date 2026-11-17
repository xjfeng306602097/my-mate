import assert from "node:assert/strict";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentDagRetryPlan, getAgentTask, listAgentDagGates, resolveAgentDagGate, retryAgentDag, saveAgentDag, saveAgentTask, saveAgentResult } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listAgentRuns, upsertAgentDefinition, createAgentRun, saveAgentRun } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, listTaskCheckpoints, transitionTaskCheckpoint, updateTaskCheckpointLongTaskRuntime } from "../src/task-checkpoint-store.js";
import { resetTestRoot } from "./helpers.js";

function fixture(maxTotalToolRounds = 256) {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "route-retry", name: "Route retry", agent_runtime: "glm",
    provider: "fixture", protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["route-model"],
    default_model: "route-model", api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
    detail: "fixture", duration_ms: 1, model: "route-model" });
  for (const role of ["worker", "reviewer"] as const) {
    upsertAgentDefinition({ agentId: `route-retry-${role}`, name: `Route retry ${role}`, createdBy: "test", version: {
      role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "route-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: false, write: false, allowed_project_ids: [] },
    } });
  }
  const main = createAgentBindingSnapshot({ providerConnectionId: connection.connection_id });
  const worker = createAgentBindingSnapshot({ agentId: "route-retry-worker" });
  const reviewer = createAgentBindingSnapshot({ agentId: "route-retry-reviewer" });
  const session = createSession({ title: "Route retry", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "route-retry", title: "Route retry",
    objective: "Preserve completed workers and deliver after review recovery.", orchestratorBinding: main, createdBy: "test",
    policy: { max_total_agent_runs: 16, max_concurrency: 4, max_total_tool_rounds: maxTotalToolRounds } });
  return { dag, worker, reviewer };
}

test("explicit retry renews the failed node runtime without resetting DAG usage or completed siblings", async () => {
  const { dag, worker } = fixture();
  const source = addAgentDagTask({ dag, name: "Source", objective: "Return saved input.", binding: worker, idempotencyKey: "saved-source" });
  const delivery = addAgentDagTask({ dag, name: "Delivery", objective: "Return the final result.", binding: worker,
    dependsOn: [source.node.node_id], maxRuntimeSeconds: 30, idempotencyKey: "retry-delivery" });
  let failing = true;
  let sourceCalls = 0;
  let deliveryCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    if (child.metadata.agent_task_id === source.task.task_id) sourceCalls += 1;
    if (child.metadata.agent_task_id === delivery.task.task_id) {
      deliveryCalls += 1;
      if (failing) throw Object.assign(new Error("Approval wait exhausted the node runtime."), { code: "agent_task_timeout" });
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator",
      kind: "text", content: { text: "Verified result complete." } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  const failed = getAgentDag("default", dag.dag_id)!;
  const sourceBefore = structuredClone(failed.nodes.find(n => n.node_id === source.node.node_id)!);
  failed.nodes.find(n => n.node_id === delivery.node.node_id)!.metadata.completion_runtime_consumed_seconds = delivery.task.budget.max_runtime_seconds;
  saveAgentDag(failed);
  const usageBefore = structuredClone(failed.budget_usage);
  const retried = runner.retry({ workspaceId: "default", dagId: dag.dag_id, reason: "User authorized a fresh delivery attempt." });
  assert.equal(retried.nodes.find(n => n.node_id === delivery.node.node_id)!.metadata.completion_runtime_consumed_seconds, 0);
  assert.deepEqual(retried.budget_usage, usageBefore);
  assert.deepEqual(retried.nodes.find(n => n.node_id === source.node.node_id), sourceBefore);
  failing = false;
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(sourceCalls, 1);
  assert.equal(deliveryCalls, 2);
});

for (const fault of ["none", "other_unfinished_work", "missing_decision", "checkpoint_mismatch"] as const) {
test(`retry revalidates a legacy prose-prefixed business decision with ${fault}`, async () => {
  const { dag, worker } = fixture();
  const review = addAgentDagTask({ dag, name: "Business Review", objective: "Review actual work.", binding: worker,
    expectedOutput: { type: "object", properties: { decision: { enum: ["approved", "revise"] }, revision_node_ids: { type: "array" }, findings: { type: "string" } }, required: ["decision", "revision_node_ids", "findings"] },
    idempotencyKey: "legacy-business-review" });
  review.node.rework = { when: { path: "output.decision", operator: "equals", value: "revise" }, allowed_target_node_ids: [], target_node_ids_path: null, return_to_node_id: review.node.node_id, max_rounds: 3 };
  const child = createSession({ title: "Completed Review", provider_connection_id: worker.provider_connection_id, model: worker.model });
  child.metadata = { ...child.metadata, agent_task_id: review.task.task_id, execution_boundary: "control-plane-in-process" };
  saveSession(child);
  const run = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: worker, workflowRunId: dag.dag_id,
    nodeRunId: review.node.node_id, sessionId: child.session_id, metadata: { execution_generation: 1 } });
  run.status = "failed";
  run.error_code = "agent_completion_contract_blocked";
  saveAgentRun(run, { recovery: true });
  const summary = fault === "missing_decision" ? 'Checks passed. {"findings":"No actual decision"}'
    : 'Five real browser checks passed.用户仍需验收。{"decision":"approved","revision_node_ids":[],"findings":"Checks passed"}';
  const user = createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: "Review the delivered work." } });
  const assistant = createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: fault === "checkpoint_mismatch" ? "A different turn" : summary } });
  transitionTaskCheckpoint(beginTaskCheckpoint({ session: child, sourceUserMessageId: user.message_id }),
    { status: "completed", reason: "turn_completed", sourceAssistantMessageId: assistant.message_id });
  const result = saveAgentResult({ task_id: review.task.task_id, agent_run_id: run.agent_run_id, producer_node_id: review.node.node_id,
    producer_task_id: review.task.task_id, status: "partial", summary, output: { text: summary }, artifact_refs: [],
    verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} }, error_code: "agent_completion_contract_blocked" });
  review.node.metadata = { ...review.node.metadata, execution_generation: 1, completion_decision_result_id: result.result_id,
    completion_contract_issues: ["Business revision decision does not satisfy its contract: $ must have required property 'decision'",
      ...(fault === "other_unfinished_work" ? ["Required artifact is missing"] : [])] };
  saveAgentDag(dag);
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    calls += 1;
    const session = getSession(input.sessionId)!;
    return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text",
      content: { text: '{"decision":"approved","revision_node_ids":[],"findings":"Fresh review completed"}' } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(calls, fault === "none" ? 0 : 1);
  assert.equal(getAgentDag("default", dag.dag_id)!.budget_usage.tool_rounds, 0);
  assert.equal(getLatestTaskCheckpoint(child.session_id)!.status, "completed");
});
}

test("an incomplete node corrects once in its original conversation without rerunning a completed sibling", async () => {
  const { dag, worker } = fixture();
  const stable = addAgentDagTask({ dag, name: "Stable", objective: "Return the supplied stable note.", binding: worker, idempotencyKey: "stable" });
  const repair = addAgentDagTask({ dag, name: "Repair", objective: "Return the supplied second note in full.", binding: worker,
    maxToolRounds: 3, idempotencyKey: "repair" });
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Combine both supplied notes.", binding: worker,
    dependsOn: [stable.node.node_id, repair.node.node_id], purpose: "synthesis", requiresUpstreamEvidence: true, idempotencyKey: "summary" });
  const calls = new Map<string, number>();
  let repairSessionId = "";
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id);
    const count = (calls.get(taskId) || 0) + 1;
    calls.set(taskId, count);
    const isRepair = taskId === repair.task.task_id;
    if (isRepair && count === 1) repairSessionId = child.session_id;
    if (isRepair && count === 2) {
      assert.equal(child.session_id, repairSessionId);
      assert.equal(input.accumulatedToolRounds, 1);
      assert.equal(input.maxToolRounds, 3);
      assert.equal(input.resumeLatestUser, undefined, "correction must add the feedback, not replay an old completed checkpoint");
      assert.match(input.content || "", /Continue only the unfinished work/u);
      assert.match(input.content || "", /2 tool rounds/u);
      assert.ok(listSessionMessages(child.session_id).some(message => message.content.text === "First half of second note."));
    }
    const incomplete = isRepair && count === 1;
    const assistantMessage = createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
      content: { text: incomplete ? "First half of second note." : "Supplied note complete." } });
    if (isRepair) {
      const user = createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: input.content } });
      const started = beginTaskCheckpoint({ session: child, sourceUserMessageId: user.message_id });
      const checkpoint = updateTaskCheckpointLongTaskRuntime(started, { ...started.long_task_runtime, cumulative_tool_rounds: 1 });
      transitionTaskCheckpoint(checkpoint, { status: "completed", reason: "turn_completed", sourceAssistantMessageId: assistantMessage.message_id });
    }
    return { session: child, assistantMessage, toolRoundsUsed: (input.accumulatedToolRounds || 0) + (isRepair ? 1 : 0),
      providerEvidence: { usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: incomplete ? "length" : "stop", completion_contract: { status: incomplete ? "incomplete" : "satisfied",
        reason: incomplete ? "Model output was truncated." : "Complete.", successful_action_ids: [], failed_action_ids: [] } } as never };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed",
    JSON.stringify(listAgentRuns("default").map(run => ({ error: run.error_code, message: run.error_message }))));
  assert.equal(calls.get(repair.task.task_id), 2);
  assert.equal(calls.get(stable.task.task_id), 1);
  assert.equal(calls.get(summary.task.task_id), 1);
  assert.equal(listAgentDagGates("default", dag.dag_id).length, 0);
  assert.equal(getAgentDag("default", dag.dag_id)!.budget_usage.tool_rounds, 2);
});

test("a natural final reply at the last allocated tool round hands off without another completion gate", async () => {
  const { dag, worker } = fixture();
  const producer = addAgentDagTask({ dag, name: "Producer", objective: "Return the supplied note.", binding: worker,
    maxToolRounds: 1, idempotencyKey: "last-round-producer" });
  const consumer = addAgentDagTask({ dag, name: "Consumer", objective: "Use the supplied note.", binding: worker,
    dependsOn: [producer.node.node_id], idempotencyKey: "last-round-consumer" });
  const calls: string[] = [];
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    calls.push(String(child.metadata.agent_task_id));
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator",
      kind: "text", content: { text: "The supplied note is complete." } }), toolRoundsUsed: 1 };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.deepEqual(calls, [producer.task.task_id, consumer.task.task_id]);
  assert.equal(listAgentDagGates("default", dag.dag_id).length, 0);
});

for (const checkpointStatus of ["completed", "resumable", "waiting_human"] as const) test(`extending a tool budget continues the same child from a ${checkpointStatus} checkpoint`, async () => {
  const { dag, worker } = fixture();
  const producer = addAgentDagTask({ dag, name: "Producer", objective: "Return the supplied note in full.", binding: worker,
    maxToolRounds: 1, idempotencyKey: "budget-continue-producer" });
  const consumer = addAgentDagTask({ dag, name: "Consumer", objective: "Use the supplied note.", binding: worker,
    dependsOn: [producer.node.node_id], idempotencyKey: "budget-continue-consumer" });
  let producerCalls = 0;
  let consumerCalls = 0;
  let childSessionId = "";
  let originalCheckpointId = "";
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    if (child.metadata.agent_task_id === consumer.task.task_id) {
      consumerCalls += 1;
      return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator",
        kind: "text", content: { text: "The full supplied note was consumed." } }) };
    }
    producerCalls += 1;
    if (producerCalls === 1) childSessionId = child.session_id;
    else {
      assert.equal(child.session_id, childSessionId);
      assert.equal(input.resumeLatestUser, checkpointStatus !== "completed" ? true : undefined);
      if (checkpointStatus === "waiting_human") assert.equal(input.automaticResume, false);
      assert.equal(input.accumulatedToolRounds, 1);
      assert.equal(getLatestTaskCheckpoint(child.session_id)?.status, checkpointStatus === "waiting_human" ? "resumable" : checkpointStatus);
    }
    const source = input.resumeLatestUser ? getLatestTaskCheckpoint(child.session_id) : null;
    const sourceUserMessageId = source?.source_user_message_id || createSessionMessage({ session_id: child.session_id,
      role: "user", kind: "text", content: { text: input.content } }).message_id;
    const checkpoint = beginTaskCheckpoint({ session: child, sourceUserMessageId, resumeFrom: source, automaticResume: input.automaticResume });
    const assistantMessage = createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
      content: { text: producerCalls === 1 ? "The supplied note is unfinished." : "The supplied note is complete." } });
    if (producerCalls === 1 && checkpointStatus !== "completed") {
      transitionTaskCheckpoint(checkpoint, { status: checkpointStatus,
        reason: checkpointStatus === "waiting_human" ? "waiting_approval" : "completion_contract_incomplete", autoResumeEligible: false });
    } else {
      transitionTaskCheckpoint(checkpoint, { status: "completed", reason: "turn_completed", sourceAssistantMessageId: assistantMessage.message_id });
    }
    if (producerCalls === 1) originalCheckpointId = checkpoint.checkpoint_id;
    return { session: child, assistantMessage, toolRoundsUsed: producerCalls,
      providerEvidence: { finish_reason: producerCalls === 1 ? "length" : "stop", usage: { input_tokens: 1, output_tokens: 1 },
        completion_contract: { status: producerCalls === 1 ? "incomplete" : "satisfied", reason: producerCalls === 1 ? "Unfinished work remains." : "Finished.",
          successful_action_ids: [], failed_action_ids: [] } } as never };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.equal(producerCalls, 1);
  assert.equal(consumerCalls, 0);
  const gate = listAgentDagGates("default", dag.dag_id).find(candidate => candidate.status === "pending")!;
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "continue" }, resolvedBy: "test" });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(producerCalls, 2);
  assert.equal(consumerCalls, 1);
  const checkpoints = listTaskCheckpoints(childSessionId);
  assert.equal(checkpoints.length, 2);
  assert.equal(checkpoints.find(checkpoint => checkpoint.checkpoint_id === originalCheckpointId)?.status,
    checkpointStatus !== "completed" ? "superseded" : "completed");
  if (checkpointStatus !== "completed") {
    assert.equal(checkpoints.find(checkpoint => checkpoint.checkpoint_id !== originalCheckpointId)?.resume_from_checkpoint_id, originalCheckpointId);
  }
  assert.equal(listAgentRuns("default").some(run => run.error_code === "invalid_lifecycle_transition"), false);
});

for (const [checkpointStatus, checkpointReason] of [["resumable", "completion_contract_incomplete"], ["waiting_human", "waiting_approval"], ["waiting_human", "completion_contract_incomplete"]] as const) test(`an explicit retry manually resumes a ${checkpointStatus}/${checkpointReason} child checkpoint without replacing its conversation`, async () => {
  const { dag, worker } = fixture();
  addAgentDagTask({ dag, name: "Recover", objective: "Return the supplied note.", binding: worker, idempotencyKey: "recover" });
  let calls = 0;
  let childSessionId = "";
  const runner = new AgentDagRunner({ turnHandler: async input => {
    calls += 1;
    const child = getSession(input.sessionId)!;
    if (calls === 1) {
      childSessionId = child.session_id;
      const user = createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: input.content } });
      transitionTaskCheckpoint(beginTaskCheckpoint({ session: child, sourceUserMessageId: user.message_id }), {
        status: checkpointStatus, reason: checkpointReason, detail: "Review before retry.", autoResumeEligible: false,
      });
      throw new Error("Interrupted child execution.");
    }
    assert.equal(child.session_id, childSessionId);
    assert.equal(input.resumeLatestUser, true);
    assert.equal(input.automaticResume, false);
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "The supplied note is complete." } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  assert.equal(calls, 1);
  retryAgentDag("default", dag.dag_id, "Explicit retry from the user.");
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(calls, 2);
});

for (const boundary of ["attempts", "tools", "dag-tools", "runtime", "explicit"] as const) test(`node correction respects its ${boundary} boundary`, async () => {
  const { dag, worker } = fixture(boundary === "dag-tools" ? 3 : 256);
  const earlier = boundary === "dag-tools" ? addAgentDagTask({ dag, name: "Earlier", objective: "Return the first supplied note.",
    binding: worker, maxToolRounds: 2, idempotencyKey: "earlier" }) : null;
  const repair = addAgentDagTask({ dag, name: "Repair", objective: "Return the supplied note in full.", binding: worker,
    maxToolRounds: boundary === "tools" ? 1 : 3, dependsOn: earlier ? [earlier.node.node_id] : [], idempotencyKey: "repair" });
  if (boundary === "explicit") {
    repair.node.metadata.max_completion_attempts = 1;
    saveAgentDag(dag);
  }
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    if (child.metadata.agent_task_id === earlier?.task.task_id) return { session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "First note complete." } }),
      toolRoundsUsed: 2, providerEvidence: { usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop",
        completion_contract: { status: "satisfied", reason: "Complete.", successful_action_ids: [], failed_action_ids: [] } } as never };
    calls += 1;
    if (boundary === "dag-tools") assert.equal(input.maxToolRounds, 1, "the dispatch cannot exceed its global budget allocation");
    // Spend the node runtime before the turn dispatch, without a real wait.
    if (boundary === "runtime") {
      await new Promise<void>((resolve, reject) => {
        const fail = () => reject(input.signal!.reason);
        if (input.signal?.aborted) fail();
        else input.signal?.addEventListener("abort", fail, { once: true });
      });
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
      content: { text: "Partial supplied note." } }), toolRoundsUsed: (input.accumulatedToolRounds || 0) + 1,
      providerEvidence: { usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "length", completion_contract: { status: "incomplete", reason: "Model output was truncated.",
        successful_action_ids: [], failed_action_ids: [] } } as never };
  } });
  if (boundary === "runtime") {
    repair.node.metadata.completion_runtime_consumed_seconds = repair.task.budget.max_runtime_seconds;
    repair.node.retry_policy = { max_attempts: 3, backoff_seconds: 0 };
    saveAgentDag(dag);
  }
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "waiting_human",
    JSON.stringify(listAgentRuns("default").map(run => ({ error: run.error_code, message: run.error_message }))));
  assert.equal(calls, boundary === "attempts" ? 2 : 1);
  const node = getAgentDag("default", dag.dag_id)!.nodes.find(node => node.node_id === repair.node.node_id)!;
  if (boundary === "tools") assert.equal(node.metadata.completion_limit_reason, "tool_budget");
  if (boundary === "dag-tools") {
    const control = getAgentDag("default", dag.dag_id)!.state._control as { budget_limit?: { reason?: string } };
    assert.match(control.budget_limit?.reason || "", /tool.round budget/iu, "the shared DAG budget owns this pause");
    assert.equal(getAgentDag("default", dag.dag_id)!.budget_usage.tool_rounds, dag.policy.max_total_tool_rounds);
  }
  if (boundary === "runtime") assert.equal(listAgentRuns("default").find(run => run.node_run_id === node.node_id)?.error_code, "agent_task_runtime_budget");
  assert.equal(getAgentDag("default", dag.dag_id)!.budget_usage.tool_rounds, boundary === "runtime" ? 0 : boundary === "dag-tools" ? 3 : calls);
  await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(calls, boundary === "attempts" ? 2 : 1, "scheduler ticks cannot bypass the node boundary");
});

test("retrying a failed Reviewer restores its routed summary without rerunning four completed workers", async () => {
  const { dag, worker, reviewer } = fixture();
  const workers = Array.from({ length: 4 }, (_, index) => addAgentDagTask({ dag, name: `Worker ${index + 1}`,
    objective: `Return supplied note ${index + 1}.`, binding: worker, idempotencyKey: `worker-${index}` }));
  const review = addAgentDagTask({ dag, name: "Review", objective: "Review all four supplied notes.", binding: reviewer,
    role: "reviewer", kind: "reviewer", dependsOn: workers.map((item) => item.node.node_id),
    context: { review_task_ids: workers.map((item) => item.task.task_id) }, idempotencyKey: "review" });
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Summarize the accepted review.", binding: worker,
    dependsOn: [review.node.node_id], purpose: "synthesis", requiresUpstreamEvidence: true, idempotencyKey: "summary" });
  dag.edges = [...workers.map((item) => [item.node.node_id, review.node.node_id]), [review.node.node_id, summary.node.node_id]]
    .map(([source, target], index) => ({ edge_id: `edge-${index}`, from_node_id: source!, from_port: "success", to_node_id: target!,
      to_port: "input", condition: null, label: null, priority: index, metadata: {} }));
  saveAgentDag(dag);
  const calls = new Map<string, number>();
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id);
    calls.set(taskId, (calls.get(taskId) || 0) + 1);
    if (taskId === review.task.task_id && calls.get(taskId) === 1) {
      throw Object.assign(new Error("Reviewer input exceeds its budget."), { code: "input_budget_exceeded" });
    }
    const text = taskId === review.task.task_id
      ? JSON.stringify({ verdict: "accepted", criteria: [{ name: "notes", passed: true, detail: "All notes verified." }], issues: [], required_revisions: [] })
      : taskId === summary.task.task_id ? "Accepted notes summarized." : "Supplied note complete.";
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  const failed = getAgentDag("default", dag.dag_id)!;
  const skipped = failed.nodes.find((node) => node.node_id === summary.node.node_id)!;
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.metadata.skipped_reason, "dependency_not_satisfied");
  assert.notEqual(skipped.metadata.route_failure, true);
  assert.equal(listAgentRuns("default").find((run) => run.node_run_id === review.node.node_id)?.error_code, "input_budget_exceeded");
  assert.deepEqual(getAgentDagRetryPlan("default", dag.dag_id).recovery_node_ids, [review.node.node_id, summary.node.node_id]);
  const retried = retryAgentDag("default", dag.dag_id, "Reviewer budget fixed.");
  const queuedSummary = retried.nodes.find((node) => node.node_id === summary.node.node_id)!;
  assert.equal(queuedSummary.status, "queued");
  for (const key of ["skipped_reason", "skipped_at", "route_failure", "route_source_node_ids", "route_event_ids"]) {
    assert.equal(queuedSummary.metadata[key], undefined, key);
  }
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(getAgentTask("default", summary.task.task_id)?.status, "completed");
  assert.equal(calls.get(summary.task.task_id), 1);
  assert.equal(calls.get(review.task.task_id), 2);
  for (const item of workers) {
    assert.equal(calls.get(item.task.task_id), 1);
    assert.equal(getAgentTask("default", item.task.task_id)?.status, "completed");
    assert.equal(listAgentRuns("default").filter((run) => run.node_run_id === item.node.node_id).length, 1);
  }
});

test("retry closure preserves successful unselected routes and unrelated skips", () => {
  const { dag, worker } = fixture();
  const failed = addAgentDagTask({ dag, name: "Failed source", objective: "Retry this source.", binding: worker, idempotencyKey: "failed" });
  const successful = addAgentDagTask({ dag, name: "Successful source", objective: "Preserve its route.", binding: worker, idempotencyKey: "successful" });
  successful.task.status = "running";
  saveAgentTask(successful.task);
  successful.node.status = "running";
  saveAgentDag(dag);
  successful.task.status = "completed";
  saveAgentTask(successful.task);
  successful.node.status = "completed";
  failed.task.status = "failed";
  saveAgentTask(failed.task);
  failed.node.status = "failed";
  saveAgentDag(dag);
  const routed = addAgentDagTask({ dag, name: "Failed route", objective: "Recover this branch.", binding: worker,
    dependsOn: [failed.node.node_id], idempotencyKey: "routed" });
  const cascading = addAgentDagTask({ dag, name: "Cascade", objective: "Recover transitively.", binding: worker,
    dependsOn: [routed.node.node_id], idempotencyKey: "cascade" });
  const cases = [
    { name: "Success route", sourceIds: [successful.node.node_id], reason: "upstream_route_not_selected", routeFailure: true },
    { name: "Mixed routes", sourceIds: [failed.node.node_id, successful.node.node_id], reason: "upstream_route_not_selected", routeFailure: true },
    { name: "No route evidence", sourceIds: [failed.node.node_id], reason: "upstream_route_not_selected", routeFailure: false },
    { name: "Condition false", sourceIds: [failed.node.node_id], reason: "condition_false", routeFailure: true },
  ].map((input) => ({ input, added: addAgentDagTask({ dag, name: input.name, objective: "Keep the original skip.", binding: worker,
    dependsOn: input.sourceIds, idempotencyKey: input.name }) }));
  for (const { input, added } of [{ input: { sourceIds: [failed.node.node_id], reason: "upstream_route_not_selected", routeFailure: true }, added: routed },
    { input: { sourceIds: [routed.node.node_id], reason: "dependency_not_satisfied", routeFailure: false }, added: cascading }, ...cases]) {
    added.task.status = "skipped";
    saveAgentTask(added.task);
    added.node.status = "skipped";
    added.node.metadata = { ...added.node.metadata, skipped_reason: input.reason, route_failure: input.routeFailure, route_source_node_ids: input.sourceIds };
  }
  dag.status = "running";
  saveAgentDag(dag);
  dag.status = "failed";
  saveAgentDag(dag);
  assert.deepEqual(getAgentDagRetryPlan("default", dag.dag_id).recovery_node_ids, [failed.node.node_id, routed.node.node_id, cascading.node.node_id]);
  const retried = retryAgentDag("default", dag.dag_id, "Fix failed source.");
  assert.equal(retried.nodes.find((node) => node.node_id === successful.node.node_id)?.status, "completed");
  for (const { added } of cases) assert.equal(retried.nodes.find((node) => node.node_id === added.node.node_id)?.status, "skipped");
});
