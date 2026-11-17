import assert from "node:assert/strict";
import test from "node:test";

import { generateProviderConversationReply } from "../src/conversation-provider.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

const constraint = "EARLIEST_CONSTRAINT_KEEP_CITATION";
const filePath = "outputs/alpha.md";
const reference = "REF-77";

function setupSession(id: string) {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: id, name: "Deterministic compression integration", agent_runtime: "glm", provider: "anthropic-compatible",
    protocol: "anthropic-messages", base_url: "https://compression.fixture.invalid", models: ["fixture-model"], default_model: "fixture-model",
    model_descriptors: [{ model: "fixture-model", context_window: 4096, max_output_tokens: 1024 }],
    max_input_tokens: 524_288, max_output_tokens: 1024, max_tool_rounds: 2, context_compression_enabled: true,
    context_compression_threshold_percent: 50, api_key: "compression-fixture-key", credential_source: "managed", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "deterministic local fetch", duration_ms: 1, model: "fixture-model" });
  return createSession({ title: "Compression integration", provider_connection_id: connection.connection_id, model: "fixture-model" });
}

function response(text: string): Response {
  return Response.json({ model: "fixture-model", stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 10 } });
}

test("two production compactions preserve earliest constraints in provider input after persisted summary reload", async () => {
  const session = setupSession("compression-integration");
  const requests: Record<string, unknown>[] = [];
  const compactionInputs: string[] = [];
  const before: string[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    const text = JSON.stringify(body);
    if (text.includes("Compress a long-running task conversation")) {
      for (const expected of [constraint, filePath, reference]) {
        assert.ok(text.includes(expected), `Compaction input lost ${expected}`);
      }
      compactionInputs.push(text);
      return response(`Objective: retain ${constraint}. Required file: ${filePath}. Citation: ${reference}.`);
    }
    requests.push(body);
    return response("The requested deliverable is complete.");
  };
  const first = createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: `${constraint} must remain. Write ${filePath}. Cite ${reference}. ${"first-history ".repeat(2_000)}` } });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Continue the long task." } });
  const firstReply = await generateProviderConversationReply({ session: getSession(session.session_id)!, messages: listSessionMessages(session.session_id), toolsEnabled: false, fetchImpl, onBeforeContextCompaction: (event) => { before.push(event.through_message_id); } });
  assert.equal(firstReply.evidence.context_compacted, true);
  assert.equal(before[0], first.message_id);
  const checkpoint = getSession(session.session_id)!;
  assert.match(String(checkpoint.metadata.conversation_context_summary), new RegExp(constraint));

  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: `Second phase must still use ${filePath} and ${reference}. ${"second-history ".repeat(2_000)}` } });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Resume from the durable checkpoint." } });
  const recovered = getSession(session.session_id)!;
  const secondReply = await generateProviderConversationReply({ session: recovered, messages: listSessionMessages(session.session_id), toolsEnabled: false, fetchImpl, onBeforeContextCompaction: (event) => { before.push(event.through_message_id); } });
  assert.equal(secondReply.evidence.context_compacted, true);
  assert.equal(compactionInputs.length, 2);
  assert.equal(before.length, 2);
  const finalRequest = JSON.stringify(requests.at(-1));
  for (const expected of [constraint, filePath, reference]) assert.match(finalRequest, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
});

test("failed summary cannot persist a summary or fabricate a completed Provider turn", async () => {
  const session = setupSession("compression-summary-failure");
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: `${constraint} ${"history ".repeat(2_000)}` } });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Continue." } });
  const fetchImpl: typeof fetch = async () => Response.json({ error: "provider unavailable" }, { status: 503 });
  await assert.rejects(() => generateProviderConversationReply({ session: getSession(session.session_id)!, messages: listSessionMessages(session.session_id), toolsEnabled: false, fetchImpl }));
  assert.equal(getSession(session.session_id)?.metadata.conversation_context_summary, undefined);
});
