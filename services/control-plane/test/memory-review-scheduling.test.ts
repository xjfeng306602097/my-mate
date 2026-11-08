import assert from "node:assert/strict";
import test from "node:test";
import { scheduleBackgroundMemoryReview } from "../src/memory-background-review.js";
import { updateMemorySettings } from "../src/memory-settings-store.js";
import { listMemories } from "../src/memory-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { resetTestRoot } from "./helpers.js";
import { acquireConversationTurnLease, releaseConversationTurnLease } from "../src/conversation-turn-lease-store.js";

const ordinaryPreference = "I prefer all engineering reports in Chinese with supporting verification evidence.";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("forget cancels an earlier unsaved implicit preference", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const session = createSession({ title: "Forget queued preference", created_by: "memory-owner" });
  const ordinary = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: ordinary.message_id });
  const forget = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Forget that preference from memory." } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: forget.message_id });
  await flush();
  context.mock.timers.tick(30_000);
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 0, "an older queued statement cannot override a newer forget request");
});

test("explicit remember leaves independent implicit sources waiting for their quiet window", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const session = createSession({ title: "Remember priority", created_by: "memory-owner" });
  const ordinary = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: ordinary.message_id });
  const explicit = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "记住：我的时区是北京时间。" } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: explicit.message_id });
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 1);
  assert.ok(listMemories({ status: "active" })[0]!.source.message_ids.includes(explicit.message_id));
  context.mock.timers.tick(14_000);
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 1);
  context.mock.timers.tick(1_000);
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 2);
});

test("forget cancels in-flight extraction even if the provider ignores its abort signal", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const connection = upsertProviderConnection({
    connection_id: "scheduling-memory-test", name: "Scheduling memory test", agent_runtime: "codex",
    provider: "openai-compatible", protocol: "openai-compatible", base_url: "https://memory.example",
    models: ["memory-test"], default_model: "memory-test", api_key: "test-only-secret",
    credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "mock only", duration_ms: 1, model: "memory-test",
  });
  updateMemorySettings({ intelligence: { extraction_mode: "hybrid", provider_connection_id: connection.connection_id, model: "memory-test" } });
  let finishExtraction!: () => void;
  let started = false;
  const blocked = new Promise<void>((resolve) => { finishExtraction = resolve; });
  const fetchImpl: typeof fetch = async () => {
    started = true;
    await blocked;
    return new Response(JSON.stringify({
      id: "memory-extraction", model: "memory-test",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ memories: [{
        operation: "create", target_memory_id: null, scope_kind: "user", kind: "preference",
        content: ordinaryPreference, confidence: 0.95, importance: 0.7, sensitivity: "normal", tags: [], rationale: "Standing reporting preference.",
      }] }) } }],
      usage: { prompt_tokens: 12, completion_tokens: 2 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const session = createSession({ title: "Forget in-flight preference", created_by: "memory-owner", provider_connection_id: connection.connection_id, model: "memory-test" });
  const ordinary = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: ordinary.message_id, fetchImpl });
  context.mock.timers.tick(15_000);
  await flush();
  assert.equal(started, true);
  const forget = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Forget that preference from memory." } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: forget.message_id, fetchImpl: async () => {
    throw new Error("A missing memory has no destructive target to extract.");
  } });
  finishExtraction();
  await flush();
  context.mock.timers.tick(30_000);
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 0);
});

test("forget under an active turn cancels old sources and allows later independent retention", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const session = createSession({ title: "Forget under active turn", created_by: "memory-owner" });
  const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: session.session_id });
  assert.ok(lease);
  for (const text of [ordinaryPreference, "Forget that preference from memory."]) {
    const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text } });
    scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: message.message_id });
  }
  await flush();
  releaseConversationTurnLease(lease);
  context.mock.timers.tick(30_000);
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 0);
  const later = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "I prefer all design documents to include simple diagrams and consistent terminology." } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: later.message_id });
  context.mock.timers.tick(15_000);
  await flush();
  const retained = listMemories({ status: "active" });
  assert.equal(retained.length, 1);
  assert.ok(retained[0]!.source.message_ids.includes(later.message_id));
});

test("forget and do-not-remember commands cannot become new preference records", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const session = createSession({ title: "Retraction commands", created_by: "memory-owner" });
  for (const text of [
    "Forget this preference: I prefer all engineering reports in Chinese with supporting verification evidence.",
    "不要记住：我偏好所有设计文档附上简洁的流程图，并保持术语一致。",
    "Do not remember: I prefer all engineering reports in English with supporting verification evidence.",
  ]) {
    const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text } });
    scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: message.message_id });
    context.mock.timers.tick(30_000);
    await flush();
    assert.equal(listMemories({ status: "active" }).length, 0, text);
  }
});
