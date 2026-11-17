import assert from "node:assert/strict";
import test from "node:test";
import type { ControlPlaneSchema } from "@my-mate/shared-types/control-plane";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, listAgentDagGates, listAgentResults, resolveAgentDagGate, saveAgentDag, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { taskToolRoundAllocation } from "../src/agent-task-execution-policy.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, transitionTaskCheckpoint, updateTaskCheckpointLongTaskRuntime } from "../src/task-checkpoint-store.js";
import { resetTestRoot } from "./helpers.js";

function fixture(maxToolRounds?: number, research = false) {
  resetTestRoot();
  if (research) {
    getCapabilityPluginHost().resetForTests();
    getCapabilityRegistry().clear();
    getCapabilityPluginHost().discover();
  }
  const connection = upsertProviderConnection({ connection_id: "slice-provider", name: "Slice provider", agent_runtime: "glm",
    protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: ["slice-model"], default_model: "slice-model",
    api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
    model: "slice-model", duration_ms: 1, detail: "fixture" });
  upsertAgentDefinition({ agentId: "slice-worker", name: "Slice worker", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "slice-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: research ? ["web_search", "web_fetch"] : [], denied_tools: [], max_tool_rounds: 24 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  } });
  const binding = createAgentBindingSnapshot({ agentId: "slice-worker" });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "slice-model",
    ...(research ? { initial_message: "调研北京当前招聘岗位薪酬，使用公开、可核查来源。" } : {}) });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Slices", objective: "Finish the complete task",
    idempotencyKey: "slices", orchestratorBinding: binding, createdBy: "test",
    ...(research ? { policy: { max_total_tool_rounds: 24 } } : {}) });
  const { task, node } = addAgentDagTask({ dag, name: research ? "北京薪酬调研" : "Worker",
    objective: research ? "调研北京当前招聘岗位薪酬，至少提供 1 条带数值的薪酬记录和可核查来源。" : `Keep all required source material: ${"source requirement; ".repeat(500)}`,
    binding, ...(research ? { allowedTools: ["web_search", "web_fetch"] } : {}), maxToolRounds, idempotencyKey: "slice-task" });
  if (research) {
    node.metadata = { ...node.metadata, evidence_mode: "live_verified", requires_live_verification: true };
    saveAgentDag(dag);
  }
  return { dag, task, node };
}

test("new default dispatch slices retain the binding ceiling; legacy and explicit budgets remain hard", () => {
  const { task } = fixture();
  assert.equal(task.budget.max_tool_rounds, 24);
  assert.equal(task.budget.tool_round_slice, 8);
  assert.equal(taskToolRoundAllocation(task), 8);
  assert.equal(taskToolRoundAllocation(task, 21), 3);
  assert.equal(taskToolRoundAllocation(task, 24), 0);
  delete task.budget.tool_round_slice;
  task.budget.max_tool_rounds = 8;
  assert.equal(taskToolRoundAllocation(task), 8);
  assert.equal(taskToolRoundAllocation(task, 6), 2);
  const explicit = fixture(4).task;
  assert.equal(explicit.budget.max_tool_rounds, 4);
  assert.equal(explicit.budget.tool_round_slice, undefined);
});

test("an ineligible research checkpoint creates one durable decision before another dispatch, and explicit retry reuses its receipts", async () => {
  const { dag, node, task } = fixture(16, true);
  let calls = 0;
  let sessionId = "";
  let checkpointId = "";
  const runner = new AgentDagRunner({ turnHandler: async input => {
    calls++;
    const child = getSession(input.sessionId)!;
    if (calls === 1) sessionId = child.session_id;
    else assert.equal(child.session_id, sessionId);
    const source = createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: input.content } });
    const previous = getLatestTaskCheckpoint(child.session_id);
    if (previous) assert.equal(input.automaticResume, false, "only the explicit gate decision authorizes this resume");
    const checkpoint = beginTaskCheckpoint({ session: child, sourceUserMessageId: source.message_id,
      ...(previous ? { resumeFrom: previous, automaticResume: input.automaticResume } : {}) });
    checkpointId = calls === 1 ? checkpoint.checkpoint_id : checkpointId;
    transitionTaskCheckpoint(checkpoint, calls === 1
      ? { status: "resumable", reason: "completion_contract_incomplete", autoResumeEligible: false }
      : { status: "completed", reason: "turn_completed" });
    const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: `source-${calls}`,
      toolName: "web_fetch", arguments: { url: `https://example.com/${calls}` }, riskLevel: "T0" });
    completeConversationAction({ action, result: calls === 1 ? { ok: false, code: "web_document_unreadable" } : {
      ok: true, url: "https://example.com/2", title: "Beijing engineering position",
      content: "Example Software is recruiting a backend engineer in Beijing. This current position lists monthly pay of CNY 20,000 to 30,000 and describes backend engineering responsibilities for its hiring team.",
    }, ...(calls === 1 ? { errorCode: "web_document_unreadable" } : {}) });
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
      content: { text: calls === 1 ? "取证尚未完成，来源无法读取。" : "北京 Example Software 后端工程师月薪 CNY 20,000-30,000，来源 https://example.com/2。" } }),
      toolRoundsUsed: 1, providerEvidence: { response_source: "provider", provider: "test", model: "slice-model",
        usage: { input_tokens: 10, output_tokens: 5 }, finish_reason: "stop", completion_contract: calls === 1
          ? { status: "incomplete", reason: "Required salary evidence is missing", successful_action_ids: [], failed_action_ids: [action.action_id], auto_resume_eligible: false }
          : { status: "satisfied", reason: "Completed", successful_action_ids: [action.action_id], failed_action_ids: [] } } as never };
  } });
  const first = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(first.status, "waiting_human", JSON.stringify(getAgentDag("default", dag.dag_id)!.nodes.map(node => node.metadata)));
  assert.equal(calls, 1);
  const blocked = getAgentDag("default", dag.dag_id)!.nodes.find(item => item.node_id === node.node_id)!;
  assert.equal(blocked.status, "blocked");
  assert.equal(getAgentTask("default", task.task_id)!.status, "blocked");
  assert.equal(getLatestTaskCheckpoint(sessionId)!.checkpoint_id, checkpointId);
  assert.equal(getLatestTaskCheckpoint(sessionId)!.auto_resume_eligible, false);
  for (let tick = 0; tick < 3; tick++) await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(calls, 1);
  const pending = listAgentDagGates("default", dag.dag_id).filter(gate => gate.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(listAgentResults(task.task_id).length, 1);
  assert.equal(listAgentRuns("default").filter(run => run.node_run_id === node.node_id).length, 1);
  resolveAgentDagGate({ workspaceId: "default", gateId: pending[0]!.gate_id, approved: true, response: { decision: "continue" }, resolvedBy: "test-user" });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(calls, 2);
});

for (const mode of ["sliced", "resumable", "updated", "explicit", "legacy"] as const) {
  test(`${mode}: only an authorized scheduling slice continues automatically in the same child conversation`, async () => {
    const { dag, task, node } = fixture(mode === "explicit" ? 8 : undefined);
    if (mode === "legacy") {
      task.budget.max_tool_rounds = 8;
      delete task.budget.tool_round_slice;
      saveAgentTask(task);
    }
    const inputs: Array<{ sessionId: string; content: string }> = [];
    const runner = new AgentDagRunner({ turnHandler: async (input) => {
      inputs.push({ sessionId: input.sessionId, content: input.content || "" });
      const continued = inputs.length > 1;
      assert.equal(input.maxToolRounds, continued ? 16 : 8);
      assert.equal(input.accumulatedToolRounds, continued ? 8 : 0);
      const child = getSession(input.sessionId)!;
      assert.deepEqual(child.metadata.agent_binding_snapshot, task.binding_snapshot);
      if (mode === "updated" && !continued) {
        const current = getAgentTask("default", task.task_id)!;
        current.context.pending_followups = [{ instruction: "ADDED_REQUIREMENT: Include the latest user correction.",
          idempotency_key: "user-correction", received_at: new Date().toISOString() }];
        saveAgentTask(current, { recovery: true });
      }
      const source = createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: input.content } });
      const resume = mode === "resumable" && continued ? getLatestTaskCheckpoint(child.session_id) : null;
      const checkpoint = beginTaskCheckpoint({ session: child, sourceUserMessageId: source.message_id,
        ...(resume ? { resumeFrom: resume, automaticResume: input.automaticResume } : {}) });
      const measuredCheckpoint = updateTaskCheckpointLongTaskRuntime(checkpoint, { ...checkpoint.long_task_runtime,
        cumulative_tool_rounds: continued ? resume ? 10 : 2 : 8, cumulative_total_tokens: 15, cumulative_input_tokens: 10, cumulative_output_tokens: 5 });
      transitionTaskCheckpoint(measuredCheckpoint, mode === "resumable" && !continued
        ? { status: "resumable", reason: "tool_round_limit", autoResumeEligible: false }
        : { status: "completed", reason: "turn_completed" });
      assert.equal(input.resumeLatestUser, resume ? true : undefined);
      if (resume) assert.equal(input.automaticResume, false, "the DAG authorizes only this bounded scheduling continuation");
      return { session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
          content: { text: continued ? "All assigned work is complete." : "Work saved; continuing the remaining implementation." } }),
        toolRoundsUsed: continued ? 10 : 8,
        providerEvidence: { response_source: "provider", provider: "test", model: "slice-model", usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "stop", tool_round_limit_reached: !continued,
          // Mirror the real Provider: a tool-round ceiling is always reported as
          // a non-auto-resumable incomplete contract (completionContractForReply).
          completion_contract: continued
            ? { status: "satisfied", reason: "Completed", successful_action_ids: [], failed_action_ids: [] }
            : { status: "incomplete", reason: "The explicit tool budget was exhausted. Progress and remaining work were saved; this is not a completed task.",
              successful_action_ids: [], failed_action_ids: [], auto_resume_eligible: false } } as never,
      };
    } });
    const result = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    const saved = getAgentDag("default", dag.dag_id)!;
    const pending = listAgentDagGates("default", dag.dag_id).filter(gate => gate.status === "pending");
    if (mode === "explicit" || mode === "legacy") {
      assert.equal(result.status, "waiting_human", JSON.stringify(saved.nodes.map(candidate => candidate.metadata.error_message)));
      assert.equal(inputs.length, 1);
      assert.equal(pending.length, 1);
      assert.equal(saved.budget_usage.tool_rounds, 8);
      return;
    }
    assert.equal(result.status, "completed", JSON.stringify(saved.nodes.map(candidate => candidate.metadata.error_message)));
    assert.equal(inputs.length, 2);
    assert.equal(inputs[0]!.sessionId, inputs[1]!.sessionId);
    assert.match(inputs[0]!.content, /source requirement/);
    if (mode === "sliced" || mode === "resumable") {
      assert.doesNotMatch(inputs[1]!.content, /source requirement/);
      assert.ok(inputs[1]!.content.length < inputs[0]!.content.length / 2);
    } else {
      assert.match(inputs[1]!.content, /source requirement/);
      assert.match(inputs[1]!.content, /ADDED_REQUIREMENT/);
    }
    assert.equal(saved.budget_usage.tool_rounds, 10);
    assert.equal(saved.nodes.find(candidate => candidate.node_id === node.node_id)?.metadata.completion_attempts, 1);
    assert.equal(pending.length, 0);
    const runs = listAgentRuns("default").filter(run => run.node_run_id === node.node_id);
    assert.equal(runs.length, 2);
    assert.equal(runs.filter(run => run.metadata.assignment_reused).length, mode === "sliced" || mode === "resumable" ? 1 : 0);
    const sliceEventType = "node.execution.slice_completed" satisfies ControlPlaneSchema<"AgentDagEvent">["type"];
    assert.ok(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some(event => event.type === sliceEventType));
  });
}

test("automatic slices stop at the frozen binding ceiling and preserve every partial result", async () => {
  const { dag, task } = fixture();
  let calls = 0;
  const sessions = new Set<string>();
  const runner = new AgentDagRunner({ turnHandler: async input => {
    calls += 1;
    sessions.add(input.sessionId);
    assert.equal(input.maxToolRounds, calls * 8);
    const child = getSession(input.sessionId)!;
    return { session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: `Saved work from dispatch ${calls}.` } }),
      toolRoundsUsed: calls * 8,
      providerEvidence: { response_source: "provider", provider: "test", model: "slice-model", usage: { input_tokens: 10, output_tokens: 5 }, tool_round_limit_reached: true,
        completion_contract: { status: "incomplete", reason: "Required work remains", successful_action_ids: [], failed_action_ids: [],
          auto_resume_eligible: false } } as never,
    };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.equal(calls, 3);
  assert.equal(sessions.size, 1);
  assert.equal(listAgentResults(task.task_id).length, 3);
  assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.tool_rounds, task.budget.max_tool_rounds);
  assert.equal(listAgentDagGates("default", dag.dag_id).filter(gate => gate.status === "pending").length, 1);
});

for (const failedRead of [false, true]) test(`strict salary evidence gaps keep a correction allowance after a scheduling slice (${failedRead})`, async () => {
  const { dag, node } = fixture(undefined, true);
  const inputs: string[] = [];
  const runner = new AgentDagRunner({ turnHandler: async input => {
    inputs.push(input.sessionId);
    assert.equal(input.completionContext?.requires_web_evidence, true);
    assert.ok(input.allowedToolNames?.includes("web_fetch"));
    assert.equal(input.maxToolRounds, inputs.length * 8);
    assert.equal(input.accumulatedToolRounds, (inputs.length - 1) * 8);
    const child = getSession(input.sessionId)!;
    const failedIds: string[] = [];
    if (inputs.length === 1 && failedRead) {
      const failed = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "blocked-source",
        toolName: "web_fetch", arguments: { url: "https://fixture.test/blocked" }, riskLevel: "T0" });
      completeConversationAction({ action: failed, result: { ok: false, code: "web_fetch_access_denied" }, errorCode: "web_fetch_access_denied" });
      failedIds.push(failed.action_id);
    }
    if (inputs.length > 1) {
      const previousNode = getAgentDag("default", dag.dag_id)!.nodes.find(candidate => candidate.node_id === node.node_id)!;
      assert.equal(previousNode.metadata.completion_scheduling_slice, true);
      assert.equal(previousNode.metadata.max_completion_attempts, 2, "failed read observations in a slice must not freeze the completion limit at one");
      assert.ok((previousNode.metadata.completion_contract_issues as string[]).some(issue => issue.includes("Salary research has no numeric salary evidence")));
      const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "salary-source",
        toolName: "web_fetch", arguments: { url: "https://fixture.test/beijing-job" }, riskLevel: "T0" });
      completeConversationAction({ action, result: { ok: true, url: "https://fixture.test/beijing-job", title: "Beijing backend engineer role",
        content: "Example Software publishes this current Beijing backend engineer position for its hiring team. The active role is based in Beijing and lists a monthly salary range of CNY 20,000 to 30,000. The posting describes backend engineering responsibilities and is accepting applications." } });
    }
    return { session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
        content: { text: inputs.length > 1 ? "北京 Example Software 后端工程师，月薪 CNY 20,000-30,000，来源 https://fixture.test/beijing-job。" : "已开始调研，仍需取得可核验的岗位薪酬来源。" } }),
      toolRoundsUsed: 8,
      providerEvidence: { response_source: "provider", provider: "test", model: "slice-model", usage: { input_tokens: 10, output_tokens: 5 },
        finish_reason: "stop", tool_round_limit_reached: inputs.length === 1,
        completion_contract: inputs.length > 1
          ? { status: "satisfied", reason: "Completed", successful_action_ids: [], failed_action_ids: [] }
          : { status: "incomplete", reason: "Required salary evidence is missing", successful_action_ids: [], failed_action_ids: failedIds, auto_resume_eligible: false } } as never,
    };
  } });

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0], inputs[1], "the continuation must reuse the research conversation and receipts");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find(candidate => candidate.node_id === node.node_id)?.status, "completed");
  assert.equal(listAgentDagGates("default", dag.dag_id).filter(gate => gate.status === "pending").length, 0);
});

for (const hardStop of ["repeated_tool_call_limit", "content_filter"] as const) {
  test(`strict salary evidence gaps still stop for ${hardStop}`, async () => {
    const { dag } = fixture(undefined, true);
    let calls = 0;
    const runner = new AgentDagRunner({ turnHandler: async input => {
      calls += 1;
      assert.ok(input.allowedToolNames?.includes("web_fetch"), JSON.stringify(input.allowedToolNames));
      assert.equal(input.maxToolRounds, calls * 8);
      assert.equal(input.accumulatedToolRounds, (calls - 1) * 8);
      const child = getSession(input.sessionId)!;
      return { session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "仍缺少可核验的岗位薪酬来源。" } }),
        toolRoundsUsed: 8,
        providerEvidence: { response_source: "provider", provider: "test", model: "slice-model", usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: hardStop === "content_filter" ? "content_filter" : "stop", tool_round_limit_reached: true,
          ...(hardStop === "repeated_tool_call_limit" ? { repeated_tool_call_limit_reached: true } : {}),
          completion_contract: { status: "incomplete", reason: "Required salary evidence is missing", successful_action_ids: [], failed_action_ids: [], auto_resume_eligible: false } } as never,
      };
    } });

    assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
    assert.equal(calls, 1);
    assert.equal(listAgentDagGates("default", dag.dag_id).filter(gate => gate.status === "pending").length, 1);
  });
}
