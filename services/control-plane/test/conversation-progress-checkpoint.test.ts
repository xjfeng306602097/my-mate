import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.js";
import { completeConversationAction, createConversationAction, listConversationActions } from "../src/conversation-action-store.js";
import { readClock } from "../src/conversation-tools.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, listTaskCheckpoints } from "../src/task-checkpoint-store.js";
import { resetTestRoot } from "./helpers.js";
import { createConversationTurnCoordinator } from "../src/conversation-turn-coordinator.js";
import { saveSession } from "../src/session-store.js";
import { transitionTaskCheckpoint } from "../src/task-checkpoint-store.js";

test("a delegated deadline fails once without recreating resumable checkpoints", async () => {
  resetTestRoot();
  const model = "deadline-fixture";
  const connection = upsertProviderConnection({ connection_id: model, name: model, agent_runtime: "codex", provider: "fixture",
    protocol: "openai-compatible", base_url: "https://provider.example", models: [model], default_model: model,
    api_key: "fixture-secret", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { model, status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1 });
  const controller = new AbortController();
  let requests = 0;
  const app = createApp({ conversation: { fetchImpl: async () => {
    requests++;
    controller.abort(Object.assign(new Error("Agent Task or DAG runtime budget exceeded."), { code: "agent_task_timeout" }));
    throw new DOMException("The operation was aborted", "AbortError");
  } } });
  const session = createSession({ initial_message: "Explain the saved result", provider_connection_id: connection.connection_id, model, autonomy_mode: "autopilot" });
  await assert.rejects(app.locals.streamConversationTurn({ sessionId: session.session_id, content: "Explain the saved result", signal: controller.signal, onDelta: () => undefined,
  }),
    { code: "agent_task_timeout" });
  assert.equal(requests, 1);
  assert.equal(getSession(session.session_id)?.status, "failed");
  const checkpoints = listTaskCheckpoints(session.session_id);
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0]?.status, "failed");
  assert.equal(checkpoints[0]?.auto_resume_eligible, false);
  assert.equal(checkpoints[0]?.last_error_code, "agent_task_timeout");
  assert.notEqual(checkpoints[0]?.reason, "client_disconnected");
});

test("deadline during retry backoff closes the existing checkpoint without starting a second attempt", async () => {
  resetTestRoot();
  const session = createSession({ title: "Retry deadline", autonomy_mode: "autopilot" });
  const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Explain the result" } });
  const controller = new AbortController();
  let attempts = 0;
  const coordinator = createConversationTurnCoordinator({
    requiredBoundary: () => "control-plane-in-process", workerDispatcher: () => undefined,
    captureCoordination: () => {}, afterTurn: () => {}, consumeCoordination: async () => { throw new Error("Unexpected coordination"); },
    runAttempt: async input => {
      attempts++;
      session.status = "running"; saveSession(session);
      const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: message.message_id });
      transitionTaskCheckpoint(checkpoint, { status: "resumable", reason: "provider_interrupted", autoResumeEligible: true });
      setTimeout(() => controller.abort(Object.assign(new Error("Deadline exceeded during backoff"), { code: "agent_task_timeout" })), 10);
      return { automatic_resume: true, next_input: { ...input, automaticResume: true }, retry_delay_ms: 500 };
    },
  });
  await assert.rejects(coordinator.streamSessionConversationTurn({ sessionId: session.session_id, content: "Explain the result", signal: controller.signal, onDelta: () => {} }), { code: "agent_task_timeout" });
  assert.equal(attempts, 1);
  assert.equal(getSession(session.session_id)?.status, "failed");
  assert.equal(listTaskCheckpoints(session.session_id).length, 1);
  const checkpoint = getLatestTaskCheckpoint(session.session_id)!;
  assert.equal(checkpoint.status, "failed");
  assert.equal(checkpoint.auto_resume_eligible, false);
});

for (const boundary of ["budget", "stalled"] as const) test(`${boundary} saves incomplete work without automatic replay; explicit resume retains cumulative usage`, async () => {
  resetTestRoot();
  const model = "progress-checkpoint";
  const connection = upsertProviderConnection({ connection_id: model, name: model, agent_runtime: "codex", provider: "fixture",
    protocol: "openai-compatible", base_url: "https://provider.example", models: [model], default_model: model,
    api_key: "fixture-secret", status: "active", max_tool_rounds: boundary === "budget" ? 2 : 32 });
  recordProviderConnectionVerification(connection.connection_id, { model, status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1 });
  let requests = 0;
  let executing = 0;
  let resuming = false;
  const app = createApp({ conversation: {
    fetchImpl: async (_url, init) => {
      requests++;
      const body = JSON.parse(String(init?.body));
      const final = resuming || !body.tools?.length;
      const message = final ? { role: "assistant", content: resuming
        ? `广州天气 ${readClock().local_date}：28°C。来源 https://weather.example/saved 。逐小时数据未取得，此处仅报告已核实的当前数据。`
        : "已核实部分天气信息。逐小时数据尚未取得，进度已保存。" }
        : { role: "assistant", content: null, tool_calls: [{ id: `fetch-${requests}`, type: "function", function: {
          name: "web_fetch", arguments: JSON.stringify({ url: `https://weather.example/${requests}` }),
        } }] };
      return new Response(`data: ${JSON.stringify({ model, choices: [{ delta: final ? { content: message.content } : { tool_calls: [{ index: 0, ...message.tool_calls![0] }] },
        finish_reason: final ? "stop" : "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
    toolExecutor: async ({ session, call }) => {
      executing++;
      const action = createConversationAction({ sessionId: session.session_id, workspaceId: session.workspace_id || "default",
        toolCallId: call.id, toolName: call.name, arguments: call.arguments, riskLevel: "T1" });
      const content = { ok: true, url: call.arguments.url,
        content: `广州天气 ${readClock().local_date}：28°C。降水概率${boundary === "budget" ? executing : 20}%。` };
      completeConversationAction({ action, result: content });
      return { tool_call_id: call.id, tool_name: call.name, action_id: action.action_id, is_error: false, content };
    },
  } });
  const prompt = "联网查看广州天气和逐小时信息";
  const session = createSession({ initial_message: prompt, provider_connection_id: connection.connection_id, model, autonomy_mode: "autopilot" });
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: prompt } });
  await app.locals.streamConversationTurn({ sessionId: session.session_id, resumeLatestUser: true, onDelta: () => undefined });
  const paused = getLatestTaskCheckpoint(session.session_id)!;
  assert.equal(paused.status, "resumable");
  assert.equal(paused.auto_resume_eligible, false);
  assert.equal(paused.provider_state?.completion_contract.status, "incomplete");
  assert.equal(executing, boundary === "budget" ? 2 : 6);
  assert.equal(requests, executing + 1, "no hidden automatic retry or critic round");
  assert.equal(listTaskCheckpoints(session.session_id).length, 1);
  assert.throws(() => beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id, resumeFrom: paused, automaticResume: true }),
    /TASK_CHECKPOINT_AUTO_RESUME_FORBIDDEN/u);
  const beforeIds = listConversationActions(session.session_id).map(action => action.action_id);
  const beforeTokens = paused.long_task_runtime.cumulative_total_tokens;
  assert.ok(beforeTokens > 0);
  resuming = true;
  await app.locals.streamConversationTurn({ sessionId: session.session_id, resumeLatestUser: true, onDelta: () => undefined });
  const resumed = getLatestTaskCheckpoint(session.session_id)!;
  assert.equal(resumed.resume_from_checkpoint_id, paused.checkpoint_id);
  assert.equal(resumed.resume_attempts, 1);
  assert.equal(resumed.long_task_runtime.cumulative_total_tokens, beforeTokens + 120);
  assert.equal(resumed.long_task_runtime.cumulative_tool_rounds, executing);
  assert.ok(resumed.long_task_runtime.elapsed_ms >= paused.long_task_runtime.elapsed_ms);
  assert.deepEqual(listConversationActions(session.session_id).map(action => action.action_id), beforeIds, "saved actions must not execute again");
});
