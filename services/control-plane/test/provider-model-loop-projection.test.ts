import assert from "node:assert/strict";
import test from "node:test";
import { canFallbackAfterConversationEvidence, completionContractForReply, compactToolResultContent, generateProviderConversationReply, streamProviderConversationReply } from "../src/conversation-provider.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";
import { createAgentBindingSnapshot } from "../src/agent-runtime-store.js";
import { getProviderConnection, recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { normalizeModelRequirement } from "../src/provider-model-resolution.js";
import { recordProviderCircuitFailure } from "../src/provider-circuit-breaker.js";

test("model discovery failures remain audited without blocking a normal terminal explanation", async () => {
  resetTestRoot();
  const result = { tool_call_id: "model-search", tool_name: "provider_model_search", action_id: "model-search-action", is_error: true,
    content: { ok: false, code: "invalid_arguments", message: "Use an exact model ID." } };
  assert.equal(canFallbackAfterConversationEvidence({ visibleText: "", toolResults: [result] }), true);
  assert.equal(canFallbackAfterConversationEvidence({ visibleText: "Started", toolResults: [result] }), false);
  const contract = completionContractForReply({
    text: "The requested model is unavailable. Configure and verify its Provider before starting the task.",
    finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false, toolResults: [result],
  });
  assert.equal(contract.status, "satisfied");
  assert.match(contract.evidence_warnings!.join(" "), /provider_model_search: invalid_arguments/u);
  assert.deepEqual(contract.failed_action_ids, [result.action_id]);
  const session = createSession({ initial_message: "Find the exact fixture-unconfigured-model before starting the task." });
  const unavailable = await executeConversationTool({ session, call: { id: "valid-model-search", name: "provider_model_search",
    arguments: { query: "fixture-unconfigured-model", match_mode: "exact" } } });
  assert.equal(unavailable.is_error, false);
  assert.equal(unavailable.content.ok, true);
  assert.deepEqual(unavailable.content.candidates, []);
  assert.equal(canFallbackAfterConversationEvidence({ visibleText: "", toolResults: [unavailable] }), true);
  const verifiedAbsence = completionContractForReply({
    text: "The requested model is unavailable. Configure and verify its Provider before starting the task.",
    finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false, toolResults: [unavailable],
  });
  assert.equal(verifiedAbsence.status, "satisfied");
  assert.deepEqual(verifiedAbsence.successful_action_ids, [unavailable.action_id]);
  assert.equal(completionContractForReply({
    text: "The requested model is unavailable.", finishReason: "stop", continuationLimitReached: false,
    toolRoundLimitReached: false, requiredToolName: "provider_model_search", toolResults: [result],
  }).status, "incomplete");
});

test("large model discovery results retain an actionable candidate and verified paging locator", () => {
  resetTestRoot();
  const session = createSession({ title: "Model directory projection" });
  const candidate = { provider_connection_id: "provider-a", model: "gpt-5.6-terra", eligible: true,
    match: "exact", reasons: [], capabilities: { generation: "supported", tool_definitions: "supported", tool_continuation: "supported" } };
  const result = { ok: true, candidates: Array.from({ length: 60 }, (_, index) => ({ ...candidate,
    provider_connection_id: `provider-${index}`, notes: "Long catalog metadata ".repeat(200) })), total: 60, offset: 0, limit: 60, next_offset: null };
  const action = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
    toolCallId: "catalog", toolName: "provider_model_search", arguments: { query: candidate.model }, riskLevel: "T0" }), result });
  const projected = compactToolResultContent(result, "provider_model_search", { actionId: action.action_id, sessionId: session.session_id });
  const candidates = projected.candidates as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(candidates) && candidates.length > 0, "Compaction must retain exact Provider/model IDs and eligibility");
  assert.equal(candidates[0].model, candidate.model);
  assert.equal(candidates[0].eligible, true);
  assert.equal(candidates[0].provider_connection_id, "provider-0");
  assert.equal(projected.total, 60);
  assert.equal(projected.compacted, true);
  assert.equal((projected.result_locator as Record<string, unknown>).action_id, action.action_id);
  assert.match(String((projected.result_locator as Record<string, unknown>).digest), /^sha256:[0-9a-f]{64}$/);
  assert.ok(Buffer.byteLength(JSON.stringify(projected), "utf8") <= 5 * 1024);
});

for (const loop of ["generate", "stream"] as const) {
for (const mutation of ["session_model", "configuration", "capability", "circuit"] as const) {
test(`${loop} rejects a changed confirmed model route before requesting a Provider (${mutation})`, async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "fixed-route", name: "Fixed route", agent_runtime: "glm",
    protocol: "openai-compatible", base_url: "http://127.0.0.1:19881/v1", models: ["selected", "other"], default_model: "selected", api_key: "fixture-key" });
  for (const model of connection.models) recordProviderConnectionVerification(connection.connection_id, { status: "verified", model,
    tested_at: "2026-09-29T00:00:00Z", duration_ms: 1, detail: "Local fixture", capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
  const session = createSession({ title: "Fixed route", provider_connection_id: connection.connection_id, model: "selected" });
  const binding = createAgentBindingSnapshot({ modelRequirement: normalizeModelRequirement({ mode: "exact", model: "selected" })!, requiredTools: ["workspace_read_text"] });
  session.metadata = { ...session.metadata, agent_binding_snapshot: binding };
  if (mutation === "session_model") session.metadata.conversation_model = "other";
  if (mutation === "configuration") {
    upsertProviderConnection({ ...getProviderConnection(connection.connection_id)!, base_url: "http://127.0.0.1:19882/v1" });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", model: "selected", tested_at: "2026-09-29T01:00:00Z",
      duration_ms: 1, detail: "Updated fixture", capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
  }
  if (mutation === "capability") recordProviderConnectionVerification(connection.connection_id, { status: "verified", model: "selected",
    tested_at: "2026-09-29T01:00:00Z", duration_ms: 1, detail: "Continuation unavailable", capabilities: { generation: true, tool_definitions: true, tool_continuation: false } });
  if (mutation === "circuit") for (let failure = 0; failure < 3; failure++) recordProviderCircuitFailure(connection.connection_id, "selected");
  let requested = false;
  const input = { session, messages: [], fetchImpl: async () => { requested = true; throw new Error("Provider must not be called"); }, onDelta: () => {} };
  await assert.rejects(loop === "stream" ? streamProviderConversationReply(input) : generateProviderConversationReply(input),
    (error: unknown) => (error as { code?: string }).code === (mutation === "circuit" ? "conversation_provider_circuit_open" : "agent_binding_drift"));
  assert.equal(requested, false);
});
}
}

test("a confirmed route without redundant Session metadata still requests the pinned model", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "snapshot-route", name: "Snapshot route", agent_runtime: "glm", protocol: "openai-compatible", base_url: "http://127.0.0.1:19883/v1", models: ["default", "selected"], default_model: "default", api_key: "fixture-key" });
  for (const model of connection.models) recordProviderConnectionVerification(connection.connection_id, { status: "verified", model, tested_at: "2026-09-29T00:00:00Z", duration_ms: 1, detail: "Fixture", capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
  const session = createSession({ title: "Snapshot route", provider_connection_id: connection.connection_id, model: "selected" });
  session.metadata.agent_binding_snapshot = createAgentBindingSnapshot({ modelRequirement: normalizeModelRequirement({ mode: "exact", model: "selected" })!, requiredTools: [] });
  delete session.metadata.conversation_provider_connection_id;
  delete session.metadata.conversation_model;
  const requests: string[] = [];
  const reply = await generateProviderConversationReply({ session, messages: [], allowedToolNames: [], toolsEnabled: false, memoryRecall: false,
    fetchImpl: async (_url, init) => { requests.push(String(init?.body)); return Response.json({ model: "selected", choices: [{ message: { role: "assistant", content: "The supplied total is 30." }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 8 } }); },
  });
  assert.ok(requests.length > 0);
  assert.ok(requests.every(body => JSON.parse(body).model === "selected"));
  assert.equal(reply.evidence.model, "selected");
});

test("a text-only snapshot cannot acquire tool calls through a runtime-injected reader", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "text-route", name: "Text route", agent_runtime: "glm", protocol: "openai-compatible", base_url: "http://127.0.0.1:19884/v1", models: ["text-model"], default_model: "text-model", api_key: "fixture-key" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", model: "text-model", tested_at: "2026-09-29T00:00:00Z", duration_ms: 1, detail: "Text-only fixture", capabilities: { generation: true, tool_definitions: true, tool_continuation: false } });
  const session = createSession({ title: "Text route", provider_connection_id: connection.connection_id, model: "text-model" });
  session.metadata.subagent = true;
  session.metadata.agent_dag_id = "fixture-dag";
  session.metadata.agent_binding_snapshot = createAgentBindingSnapshot({ modelRequirement: normalizeModelRequirement({ mode: "exact", model: "text-model" })!, requiredTools: [] });
  let requested = false;
  await assert.rejects(generateProviderConversationReply({ session, messages: [], allowedToolNames: ["tool_result_read"], memoryRecall: false,
    fetchImpl: async () => { requested = true; throw new Error("Must not call Provider"); },
  }), (error: unknown) => (error as { code?: string }).code === "agent_binding_drift");
  assert.equal(requested, false);
});
