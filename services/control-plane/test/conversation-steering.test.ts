import assert from "node:assert/strict";
import test from "node:test";
import { resetTestRoot } from "./helpers.js";
import { createSession } from "../src/session-store.js";
import { listSessionMessages, saveSessionMessage } from "../src/session-message-store.js";
import { acquireConversationTurnLease, releaseConversationTurnLease } from "../src/conversation-turn-lease-store.js";
import { conversationRequestDigest, enqueueConversationInbox, getConversationInbox } from "../src/conversation-inbox-store.js";
import { consumeConversationSteering } from "../src/conversation-steering.js";
import { resolveTrustedRequestContext } from "../src/request-security.js";
import { upsertWorkspaceMember } from "../src/workspace-store.js";
import { generateProviderConversationReply } from "../src/conversation-provider.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { ConversationWebSocketHub } from "../src/conversation-websocket.js";

function setup() {
  resetTestRoot();
  const auth = resolveTrustedRequestContext({ header: () => undefined }, { allowDevelopmentIdentity: true });
  assert.ok(auth.ok);
  const connection = upsertProviderConnection({ connection_id: "steer", name: "steer", agent_runtime: "codex", provider: "deepseek", protocol: "openai-compatible",
    base_url: "https://steering.example", models: ["deepseek-v4-pro"], default_model: "deepseek-v4-pro", credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "steering-test-secret", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: connection.default_model! });
  const session = createSession({ initial_message: "Summarize the supplied notes.", provider_connection_id: connection.connection_id, model: connection.default_model! });
  const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: session.session_id, ownerId: "test", requestId: "active" })!;
  const command = (id = "adjust") => ({ type: "conversation.send" as const, request_id: id, content: "Use Chinese and preserve all evidence.",
    mode: "steer" as const, target_request_id: "active", provider_connection_id: connection.connection_id, model: connection.default_model! });
  return { session, lease, context: auth.context, command, consume: (signal?: AbortSignal) => consumeConversationSteering({ lease, providerConnectionId: connection.connection_id, model: connection.default_model!, signal }) };
}

test("steering is durable, applied once and retains legacy follow-up request digests", () => {
  const { session, lease, context, command, consume } = setup();
  const entry = enqueueConversationInbox(session.session_id, command(), context);
  assert.equal(entry.lease_id, lease.lease_id);
  assert.equal(consume().length, 1);
  assert.equal(consume().length, 0);
  assert.equal(enqueueConversationInbox(session.session_id, command(), context).status, "completed");
  assert.equal(listSessionMessages(session.session_id).filter(message => message.content.steering_request_id).length, 1);
  const legacy = { ...command(), mode: undefined, target_request_id: undefined };
  assert.equal(conversationRequestDigest(legacy), conversationRequestDigest({ ...legacy, mode: "follow_up" }));
  assert.notEqual(conversationRequestDigest(command()), conversationRequestDigest(legacy));
});

for (const reason of ["revoked", "different_route", "cancelled"]) test(`steering keeps authority and cancellation boundaries: ${reason}`, () => {
  const { session, context, command, consume } = setup();
  enqueueConversationInbox(session.session_id, { ...command(), ...(reason === "different_route" ? { model: "another-model" } : {}) }, context);
  if (reason === "revoked") upsertWorkspaceMember({ workspaceId: "default", principal: context.principal, role: "viewer", status: "active" });
  if (reason === "cancelled") assert.throws(() => consume(AbortSignal.abort()), /abort/iu);
  else {
    assert.equal(consume().length, 0);
    assert.equal(getConversationInbox("default", session.session_id, "adjust")?.status, "recovery_required");
  }
  assert.equal(listSessionMessages(session.session_id).some(message => message.content.steering_request_id), false);
});

test("unapplied steering never drains as an ordinary follow-up after its target turn ends", () => {
  const { session, lease, context, command } = setup();
  enqueueConversationInbox(session.session_id, command(), context);
  releaseConversationTurnLease(lease);
  assert.throws(() => enqueueConversationInbox(session.session_id, command("too-late"), context),
    (error: unknown) => (error as { code?: string }).code === "steering_target_inactive");
  const hub = new ConversationWebSocketHub({ security: {}, turnHandler: async () => { throw new Error("must not dispatch"); } });
  try {
    hub.drainInbox();
    assert.equal(getConversationInbox("default", session.session_id, "adjust")?.status, "recovery_required");
  } finally { hub.close(); }
});

test("a saved steering message reconciles an inbox acknowledgement lost in a crash", () => {
  const { session, context, command, consume } = setup();
  enqueueConversationInbox(session.session_id, command(), context);
  consume();
  const message = listSessionMessages(session.session_id).find(message => message.content.steering_request_id)!;
  // Replay the durable-message-before-ack crash window using another queued request.
  enqueueConversationInbox(session.session_id, command("crash-window"), context);
  saveSessionMessage({ ...message, message_id: "already-saved-steering", content: { ...message.content, steering_request_id: "crash-window" } });
  assert.equal(consume()[0]?.message_id, "already-saved-steering");
  assert.equal(getConversationInbox("default", session.session_id, "crash-window")?.status, "completed");
  assert.equal(listSessionMessages(session.session_id).filter(message => message.content.steering_request_id === "crash-window").length, 1);
  assert.equal(consume().length, 0);
});

for (const duringTool of [false, true]) test(`provider applies steering arriving during ${duringTool ? "tool execution" : "model generation"} at the next boundary`, async () => {
  const { session, context, command } = setup();
  const bodies: Array<Record<string, unknown>> = [];
  const enqueue = () => enqueueConversationInbox(session.session_id, command(), context);
  const result = await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), turnRequestId: "active",
    allowedToolNames: ["system_clock_read"],
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        if (!duringTool) enqueue();
        return Response.json({ model: "deepseek-v4-pro", choices: [{ finish_reason: duringTool ? "tool_calls" : "stop", message: duringTool
          ? { role: "assistant", content: null, tool_calls: [{ id: "clock", type: "function", function: { name: "system_clock_read", arguments: "{}" } }] }
          : { role: "assistant", content: "Original summary." } }] });
      }
      assert.match(JSON.stringify(bodies.at(-1)), /Use Chinese and preserve all evidence/);
      assert.deepEqual(bodies.at(-1)!.tools, bodies[0]!.tools, "steering does not widen tool exposure");
      return Response.json({ model: "deepseek-v4-pro", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "已按要求保留证据。" } }] });
    },
    toolExecutor: async input => { enqueue(); return { tool_call_id: input.call.id, tool_name: input.call.name, action_id: "clock", is_error: false, content: { ok: true } }; },
  });
  assert.equal(bodies.length, 2);
  assert.equal(result.text, "已按要求保留证据。");
  assert.equal(getConversationInbox("default", session.session_id, "adjust")?.status, "completed");
});
