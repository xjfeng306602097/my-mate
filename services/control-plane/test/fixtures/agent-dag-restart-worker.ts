import { AgentDagRunner } from "../../src/agent-dag-runner.js";
import { recoverInterruptedAgentDags, getAgentTask } from "../../src/agent-orchestration-store.js";
import { getSession } from "../../src/session-store.js";
import { createSessionMessage } from "../../src/session-message-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, transitionTaskCheckpoint } from "../../src/task-checkpoint-store.js";
import { completeConversationAction, createConversationAction } from "../../src/conversation-action-store.js";

const mode = process.argv[2];
const dagId = process.argv[3];
if (!dagId || !["run-and-hold", "run-complete-and-hold", "recover-and-finish", "contend"].includes(mode)) {
  throw new Error("Usage: agent-dag-restart-worker.ts <run-and-hold|recover-and-finish> <dagId>");
}

function taskForSession(sessionId: string) {
  const session = getSession(sessionId);
  const taskId = typeof session?.metadata.agent_task_id === "string" ? session.metadata.agent_task_id : "";
  return taskId ? getAgentTask("default", taskId) : null;
}

function result(sessionId: string, text: string) {
  const session = getSession(sessionId);
  if (!session) throw new Error(`Session ${sessionId} was not found.`);
  return { session, assistantMessage: createSessionMessage({
    session_id: sessionId,
    role: "orchestrator",
    kind: "text",
    content: { text },
  }) };
}

if (mode === "run-and-hold" || mode === "run-complete-and-hold") {
  const runner = new AgentDagRunner({
    ownerId: "restart-fixture-primary",
    leaseTtlMs: 3_000,
    turnHandler: async (input) => {
      const task = taskForSession(input.sessionId);
      process.stdout.write(`TURN:${task?.task_id || "unknown"}\n`);
      if (task?.title === "Slow branch") {
        const session = getSession(input.sessionId)!;
        const user = createSessionMessage({ session_id: input.sessionId, role: "user", kind: "text", content: { text: input.content } });
        const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
        if (mode === "run-complete-and-hold") {
          const actionIds = Array.from({ length: 4 }, (_, index) => {
            const action = createConversationAction({
              workspaceId: "default",
              sessionId: input.sessionId,
              toolCallId: `completed-tool-${index}`,
              toolName: "workspace_read_text",
              arguments: { path: `evidence-${index}.txt` },
              riskLevel: "T0",
            });
            return completeConversationAction({ action, result: { ok: true } }).action_id;
          });
          const completed = result(input.sessionId, "completed:Slow branch");
          transitionTaskCheckpoint(checkpoint, {
            status: "completed",
            reason: "turn_completed",
            sourceAssistantMessageId: completed.assistantMessage.message_id,
            providerEvidence: {
              finish_reason: "stop",
              continuation_rounds: 0,
              continuation_limit_reached: false,
              context_compacted: false,
              compaction_count: 0,
              in_loop_compaction_count: 0,
              context_snapshot_id: null,
              context_pressure_peak_tokens: 0,
              active_context_tokens: null,
              pruned_tool_result_count: 0,
              repeated_tool_call_limit_reached: false,
              tool_rounds: 4,
              tool_round_limit_reached: true,
              action_ids: actionIds,
              completion_contract: { status: "satisfied", reason: "Completed at the tool limit.", successful_action_ids: actionIds, failed_action_ids: [] },
            } as never,
            longTaskRuntime: {
              ...checkpoint.long_task_runtime,
              cumulative_input_tokens: 60,
              cumulative_reported_input_tokens: 60,
              cumulative_estimated_input_tokens: 0,
              input_token_accounting: "reported",
              cumulative_output_tokens: 40,
              cumulative_total_tokens: 100,
              cumulative_tool_rounds: 4,
            },
          });
        }
        process.stdout.write(`CHECKPOINT:${checkpoint.checkpoint_id}\n`);
        await new Promise<void>(() => {});
      }
      return result(input.sessionId, `completed:${task?.title || "unknown"}`);
    },
  });
  await runner.run({ workspaceId: "default", dagId });
} else if (mode === "contend") {
  const outcome = await new AgentDagRunner({
    ownerId: "restart-fixture-contender",
    turnHandler: async () => { throw new Error("UNEXPECTED_TURN: lease contender dispatched a node"); },
  }).run({ workspaceId: "default", dagId });
  process.stdout.write(`OUTCOME:${JSON.stringify(outcome)}\n`);
} else {
  const recovered = recoverInterruptedAgentDags("default");
  process.stdout.write(`RECOVERED:${recovered.some((dag) => dag.dag_id === dagId)}\n`);
  const runner = new AgentDagRunner({
    ownerId: "restart-fixture-recovery",
    leaseTtlMs: 2_000,
    turnHandler: async (input) => {
      const task = taskForSession(input.sessionId);
      if (task?.title === "Slow branch") {
        const checkpoint = getLatestTaskCheckpoint(input.sessionId)!;
        if (checkpoint.status === "completed") throw new Error("UNEXPECTED_TURN: completed child replay dispatched a provider turn");
        assert.equal(checkpoint.status, "resumable");
        assert.equal(input.resumeLatestUser, true);
        assert.equal(input.automaticResume, true);
        const resumed = beginTaskCheckpoint({ session: getSession(input.sessionId)!, sourceUserMessageId: checkpoint.source_user_message_id, resumeFrom: checkpoint, automaticResume: true });
        const completed = result(input.sessionId, "recovered:Slow branch");
        transitionTaskCheckpoint(resumed, { status: "completed", reason: "turn_completed", sourceAssistantMessageId: completed.assistantMessage.message_id });
        return completed;
      }
      if (task?.title === "Summary") {
        assert.match(String(input.content), /"typed_output"/);
        assert.match(String(input.content), /"result_binding"/);
        return result(input.sessionId, '{"answer":"Both durable branch results have been compared."}');
      }
      return result(input.sessionId, `recovered:${task?.title || "unknown"}`);
    },
  });
  const outcome = await runner.run({ workspaceId: "default", dagId });
  process.stdout.write(`OUTCOME:${JSON.stringify(outcome)}\n`);
}
import assert from "node:assert/strict";
