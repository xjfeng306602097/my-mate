import assert from "node:assert/strict";
import test from "node:test";
import type { ControlPlaneSchema } from "@my-mate/shared-types/control-plane";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, listAgentDagGates, listAgentResults, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { taskToolRoundAllocation } from "../src/agent-task-execution-policy.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { beginTaskCheckpoint, transitionTaskCheckpoint, updateTaskCheckpointLongTaskRuntime } from "../src/task-checkpoint-store.js";
import { resetTestRoot } from "./helpers.js";

function fixture(maxToolRounds?: number) {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "slice-provider", name: "Slice provider", agent_runtime: "glm",
    protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: ["slice-model"], default_model: "slice-model",
    api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
    model: "slice-model", duration_ms: 1, detail: "fixture" });
  upsertAgentDefinition({ agentId: "slice-worker", name: "Slice worker", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "slice-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 24 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  } });
  const binding = createAgentBindingSnapshot({ agentId: "slice-worker" });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "slice-model" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Slices", objective: "Finish the complete task",
    idempotencyKey: "slices", orchestratorBinding: binding, createdBy: "test" });
  const { task, node } = addAgentDagTask({ dag, name: "Worker", objective: `Keep all required source material: ${"source requirement; ".repeat(500)}`,
    binding, maxToolRounds, idempotencyKey: "slice-task" });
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

for (const mode of ["sliced", "updated", "explicit", "legacy"] as const) {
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
      const checkpoint = beginTaskCheckpoint({ session: child, sourceUserMessageId: source.message_id });
      const measuredCheckpoint = updateTaskCheckpointLongTaskRuntime(checkpoint, { ...checkpoint.long_task_runtime,
        cumulative_tool_rounds: continued ? 2 : 8, cumulative_total_tokens: 15, cumulative_input_tokens: 10, cumulative_output_tokens: 5 });
      transitionTaskCheckpoint(measuredCheckpoint, { status: "completed", reason: "turn_completed" });
      assert.equal(input.resumeLatestUser, undefined);
      return { session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
          content: { text: continued ? "All assigned work is complete." : "Work saved; continuing the remaining implementation." } }),
        toolRoundsUsed: continued ? 10 : 8,
        providerEvidence: { response_source: "provider", provider: "test", model: "slice-model", usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "stop", tool_round_limit_reached: !continued,
          completion_contract: { status: continued ? "satisfied" : "incomplete", reason: continued ? "Completed" : "Tool dispatch boundary",
            successful_action_ids: [], failed_action_ids: [] } } as never,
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
    if (mode === "sliced") {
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
    assert.equal(runs.filter(run => run.metadata.assignment_reused).length, mode === "sliced" ? 1 : 0);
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
        completion_contract: { status: "incomplete", reason: "Required work remains", successful_action_ids: [], failed_action_ids: [] } } as never,
    };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.equal(calls, 3);
  assert.equal(sessions.size, 1);
  assert.equal(listAgentResults(task.task_id).length, 3);
  assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.tool_rounds, task.budget.max_tool_rounds);
  assert.equal(listAgentDagGates("default", dag.dag_id).filter(gate => gate.status === "pending").length, 1);
});
