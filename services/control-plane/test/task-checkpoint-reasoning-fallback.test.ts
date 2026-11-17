import assert from "node:assert/strict";
import test from "node:test";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { streamProviderConversationReply } from "../src/conversation-provider.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { checkpointResumeToolHistory } from "../src/app.js";
import { resetTestRoot } from "./helpers.js";

test("DeepSeek reasoning continuation 400 falls back to evidence without replaying actions", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "checkpoint-reasoning-fallback-provider",
    name: "Checkpoint Reasoning Fallback Provider",
    agent_runtime: "codex",
    provider: "openai-compatible",
    protocol: "openai-compatible",
    base_url: "https://checkpoint-reasoning-fallback.example",
    models: ["deepseek-v4-pro"],
    default_model: "deepseek-v4-pro",
    credential_source: "managed",
    api_key: "checkpoint-reasoning-fallback-secret",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "deepseek-v4-pro",
  });
  const session = createSession({
    initial_message: "Resume the checkpoint without rerunning the completed action.",
    provider_connection_id: connection.connection_id,
    model: "deepseek-v4-pro",
  });
  const userMessage = createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "Resume the checkpoint without rerunning the completed action." },
  });
  const completedAction = completeConversationAction({
    action: createConversationAction({
      workspaceId: "default",
      sessionId: session.session_id,
      toolCallId: "original-checkpoint-call",
      toolName: "system_host_info",
      arguments: {},
      riskLevel: "T0",
    }),
    result: { ok: true, platform: "test" },
  });
  const requests: Array<Record<string, unknown>> = [];
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    requests.push(body);
    if (requests.length === 1) {
      return Response.json({
        error: {
          type: "invalid_request_error",
          code: "invalid_request_error",
          message: "The `reasoning_content` in the thinking mode must be passed back to the API.",
        },
      }, { status: 400 });
    }
    return new Response([
      'data: {"model":"deepseek-v4-pro","choices":[{"delta":{"content":"Checkpoint resumed from persisted evidence."},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  const reply = await streamProviderConversationReply({
    session,
    messages: [userMessage],
    fetchImpl: providerFetch,
    resumeToolHistory: checkpointResumeToolHistory([completedAction], "persisted DeepSeek reasoning"),
    onDelta: () => {},
  });
  const firstMessages = (requests[0]?.messages || []) as Array<Record<string, unknown>>;
  const secondMessages = (requests[1]?.messages || []) as Array<Record<string, unknown>>;
  assert.equal(reply.text, "Checkpoint resumed from persisted evidence.");
  assert.equal(requests.length, 2);
  assert.ok(firstMessages.some((message) => message.role === "assistant" && message.reasoning_content === "persisted DeepSeek reasoning"));
  assert.ok(secondMessages.some((message) => message.role === "user" && String(message.content).includes("Persisted checkpoint evidence")));
  assert.equal(secondMessages.some((message) => message.role === "assistant" && message.reasoning_content), false);
});
