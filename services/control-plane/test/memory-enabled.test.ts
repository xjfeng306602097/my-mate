import assert from "node:assert/strict";
import test from "node:test";
import { getMemorySettings, updateMemorySettings } from "../src/memory-settings-store.js";
import { createMemory, listMemories, listMemoryCandidates } from "../src/memory-store.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { runWithRequestContext, runWithSystemWorkspaceContext } from "../src/request-security.js";
import { activeCoreMemoryEntries, ensureCoreMemorySnapshot, renderCoreMemorySnapshot } from "../src/memory-snapshot-store.js";
import { createMemoryOverlay, freezeTurnMemoryContext, renderActivatedMemoryContext } from "../src/memory-activation-store.js";
import { buildAutomaticMemoryRecallContext } from "../src/memory-auto-recall.js";
import { listSessionMemoryRecommendations } from "../src/memory-recommendation.js";
import { runBackgroundMemoryReview, scheduleBackgroundMemoryReview } from "../src/memory-background-review.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { streamProviderConversationReply } from "../src/conversation-provider.js";
import { getJson, putJson, resetTestRoot, startTestServer, providerInstructionText } from "./helpers.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
function asOwner<T>(callback: () => T): T {
  return runWithRequestContext({
    schema_version: 1, principal: { principal_id: "memory-owner", display_name: "Owner", principal_type: "user" },
    memberships: [{ workspace_id: "default", workspace_name: "Default", role: "owner" }],
    selected_workspace: { workspace_id: "default", workspace_name: "Default", role: "owner" },
    permissions: ["memory.read", "memory.write"], auth_method: "bearer", issued_at: new Date().toISOString(), request_id: "memory-enabled",
  }, callback);
}

function provider() {
  const connection = upsertProviderConnection({
    connection_id: "memory-switch-test", name: "Memory switch test", agent_runtime: "glm", provider: "anthropic-compatible",
    protocol: "anthropic-messages", base_url: "https://memory-switch.example", models: ["memory-test"], default_model: "memory-test",
    api_key: "isolated-test-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "mock only", duration_ms: 1, model: "memory-test",
  });
  return connection;
}

test("workspace Memory switch persists via API without changing granular settings or other workspaces", async () => {
  resetTestRoot();
  updateMemorySettings({ background_review: { enabled: false }, automatic_recall: { max_results: 2 } });
  const server = await startTestServer();
  try {
    assert.equal((await getJson(`${server.baseUrl}/api/memory-settings`)).body.enabled, true);
    const off = await putJson(`${server.baseUrl}/api/memory-settings`, { enabled: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.enabled, false);
    assert.equal(off.body.background_review.enabled, false);
    assert.equal(off.body.automatic_recall.max_results, 2);
    assert.equal((await getJson(`${server.baseUrl}/api/memory-settings`)).body.enabled, false);
    assert.equal(runWithSystemWorkspaceContext("other-workspace", () => getMemorySettings().enabled), true);
    assert.equal((await putJson(`${server.baseUrl}/api/memory-settings`, { enabled: "false" })).status, 400);
    const on = await putJson(`${server.baseUrl}/api/memory-settings`, { enabled: true });
    assert.equal(on.body.enabled, true);
    assert.equal(on.body.background_review.enabled, false);
    assert.equal(on.body.automatic_recall.max_results, 2);
  } finally { await server.close(); }
});

test("Memory off blocks core, recall, overlays, recommendations and model tools while retaining saved records", async () => {
  resetTestRoot();
  const memory = createMemory({ kind: "preference", content: "Always use concise Chinese reports with verification evidence." });
  const manual = createMemory({ kind: "decision", content: "Nadir release approval requires signed rollback evidence." });
  const session = createSession({ title: "Nadir release", created_by: "memory-owner" });
  const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Check Nadir release approval and signed rollback evidence." } });
  const core = ensureCoreMemorySnapshot(session);
  createMemoryOverlay({ session, memoryId: manual.memory_id, mode: "session" });
  const frozen = freezeTurnMemoryContext({ session, sourceUserMessageId: message.message_id, providerConnectionId: "provider", model: "model", coreEntries: [], automaticEntries: [], prompt: "Check release" }).snapshot;
  assert.match(asOwner(() => renderCoreMemorySnapshot(core)) || "", /Chinese/);
  assert.match(renderActivatedMemoryContext(frozen) || "", /signed rollback/);
  updateMemorySettings({ enabled: false });
  assert.deepEqual(activeCoreMemoryEntries(core), []);
  assert.equal(asOwner(() => renderCoreMemorySnapshot(core)), null);
  assert.equal(renderActivatedMemoryContext(frozen), null);
  assert.deepEqual(listSessionMemoryRecommendations(session), []);
  assert.equal((await asOwner(() => buildAutomaticMemoryRecallContext(session, [message]))).status, "not_requested");
  assert.throws(() => createMemoryOverlay({ session, memoryId: memory.memory_id, mode: "next_turn" }), /turned off/);
  for (const [name, args] of Object.entries({
    memory_search: { query: "Nadir" },
    memory_remember: { content: "Remember this preference.", kind: "preference", scope_kind: "user", idempotency_key: "off-remember" },
    memory_forget: { memory_id: manual.memory_id, reason: "Forget this decision.", idempotency_key: "off-forget" },
    session_recall: { query: "Nadir" },
  })) {
    const result = await executeConversationTool({ session, call: { id: `off-${name}`, name, arguments: args } });
    assert.equal(result.is_error, true, name);
    assert.equal(result.content.code, "memory_disabled", name);
  }
  const review = await runBackgroundMemoryReview(session.session_id, { sourceText: "记住：我的时区是北京时间。", triggerId: "off-review" });
  assert.equal(review.reason, "memory_disabled");
  assert.equal(listMemories({ status: "active" }).length, 2);
  assert.equal(listMemoryCandidates("pending").length, 0);
  updateMemorySettings({ enabled: true });
  assert.match(asOwner(() => renderCoreMemorySnapshot(core)) || "", /Chinese/);
  assert.match(renderActivatedMemoryContext(frozen) || "", /signed rollback/);
});

test("disabling then re-enabling does not replay pending automatic retention", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const session = createSession({ title: "Pending retention", created_by: "memory-owner" });
  const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "I prefer all engineering reports to use Chinese with supporting verification evidence." } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: message.message_id });
  updateMemorySettings({ enabled: false });
  scheduleBackgroundMemoryReview(session.session_id, { sourceText: "记住：我的时区是北京时间。" });
  updateMemorySettings({ enabled: true });
  context.mock.timers.tick(15_000);
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 0);
  const later = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "记住：我的时区是北京时间。" } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: later.message_id });
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 1);
});

test("an extraction started before disable cannot write after Memory is re-enabled", async () => {
  resetTestRoot();
  const connection = provider();
  updateMemorySettings({ intelligence: { extraction_mode: "hybrid", provider_connection_id: connection.connection_id } });
  const session = createSession({ title: "In-flight retention", created_by: "memory-owner", provider_connection_id: connection.connection_id, model: "memory-test" });
  const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "I prefer all engineering reports to use Chinese with supporting verification evidence." } });
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  let started = false;
  const pending = runBackgroundMemoryReview(session.session_id, { sourceMessageId: message.message_id, fetchImpl: async () => {
    started = true;
    await blocked;
    return new Response(JSON.stringify({ id: "extraction", model: "memory-test", type: "message", role: "assistant", stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify({ memories: [{ operation: "create", scope_kind: "user", kind: "preference", content: "Use Chinese for all engineering reports.", confidence: 0.95, importance: 0.7, sensitivity: "normal", tags: [] }] }) }], usage: { input_tokens: 10, output_tokens: 10 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  await flush();
  assert.equal(started, true);
  updateMemorySettings({ enabled: false });
  updateMemorySettings({ enabled: true });
  finish();
  await pending;
  assert.equal(listMemories({ status: "active" }).length, 0);
  assert.equal(listMemoryCandidates("pending").length, 0);
});

test("a new Provider request excludes existing core, recalled and overlaid memory after switch off", async () => {
  resetTestRoot();
  const connection = provider();
  createMemory({ kind: "preference", content: "Always include CORE_PRIVATE_MARKER in engineering reports." });
  createMemory({ kind: "decision", content: "Nadir release approval signed rollback evidence AUTO_PRIVATE_MARKER." });
  const manual = createMemory({ kind: "decision", content: "MANUAL_PRIVATE_MARKER is a separate delivery convention." });
  const session = createSession({ title: "Nadir release", created_by: "memory-owner", provider_connection_id: connection.connection_id, model: "memory-test" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Check Nadir release approval and signed rollback evidence." } });
  createMemoryOverlay({ session, memoryId: manual.memory_id, mode: "session" });
  const bodies: Array<Record<string, any>> = [];
  const run = () => asOwner(() => streamProviderConversationReply({ session, messages: listSessionMessages(session.session_id), toolsEnabled: true,
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body || "{}")));
      return new Response([
        'data: {"type":"message_start","message":{"model":"memory-test","usage":{"input_tokens":1}}}\n\n',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Ready."}}\n\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }, onDelta: () => {},
  }));
  await run();
  for (const marker of ["CORE_PRIVATE_MARKER", "AUTO_PRIVATE_MARKER", "MANUAL_PRIVATE_MARKER"]) assert.match(providerInstructionText((bodies.at(-1) || {}) as Record<string, unknown>), new RegExp(marker));
  updateMemorySettings({ enabled: false });
  const reply = await run();
  const off = bodies.at(-1)!;
  assert.doesNotMatch(JSON.stringify(off), /CORE_PRIVATE_MARKER|AUTO_PRIVATE_MARKER|MANUAL_PRIVATE_MARKER/);
  for (const name of ["memory_search", "memory_get", "memory_remember", "memory_update", "memory_forget", "memory_restore", "memory_cleanup", "memory_consolidate", "session_recall"]) assert.equal((off.tools || []).some((tool: { name: string }) => tool.name === name), false, name);
  assert.equal(reply.evidence.memory_context_id, null);
  assert.equal(listMemories({ status: "active" }).length, 3);
});
