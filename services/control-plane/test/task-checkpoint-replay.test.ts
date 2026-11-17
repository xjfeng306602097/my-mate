import assert from "node:assert/strict";
import test from "node:test";
import { checkpointResumeToolHistory } from "../src/app.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

test("DeepSeek checkpoint replay groups multiple completed actions into one reasoning turn", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Resume multiple completed actions.", created_by: "checkpoint-user" });
  const createCompletedAction = (toolName: string, toolCallId: string, result: Record<string, unknown>) => completeConversationAction({
    action: createConversationAction({
      workspaceId: "default",
      sessionId: session.session_id,
      toolCallId,
      toolName,
      arguments: {},
      riskLevel: "T0",
    }),
    result,
  });
  const history = checkpointResumeToolHistory([
    createCompletedAction("system_host_info", "checkpoint-host", { ok: true, platform: "test" }),
    createCompletedAction("agent_list", "checkpoint-agents", { ok: true, agents: [] }),
  ], "persisted DeepSeek reasoning");
  assert.equal(history.length, 2);
  assert.equal(history[0]?.role, "assistant");
  assert.equal(history[1]?.role, "tool_results");
  if (history[0]?.role !== "assistant" || !("toolCalls" in history[0])) throw new Error("Expected grouped assistant replay");
  if (history[1]?.role !== "tool_results") throw new Error("Expected grouped tool replay");
  assert.equal(history[0].toolCalls.length, 2);
  assert.equal(history[0].reasoningContent, "persisted DeepSeek reasoning");
  assert.equal(history[1].results.length, 2);
  assert.deepEqual(history[0].toolCalls.map((call) => call.id), history[1].results.map((result) => result.tool_call_id));
});
