import assert from "node:assert/strict";
import test from "node:test";
import { resetTestRoot } from "./helpers.js";
import { upsertProviderConnection, recordProviderConnectionVerification } from "../src/provider-connection-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { generateProviderConversationReply } from "../src/conversation-provider.js";
import { providerInstructionText } from "./provider-instruction-text.js";

test("an expanding summary cannot advance the cursor or replace durable history", async () => {
  resetTestRoot();
  const model = "compaction-yield";
  const connection = upsertProviderConnection({ connection_id: model, name: model, agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://fixture.invalid", models: [model], default_model: model,
    credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "yield-fixture-secret", status: "active", metadata: {},
    context_compression_enabled: true, context_compression_threshold_percent: 50,
    model_descriptors: [{ model, context_window: 4_096, max_output_tokens: 1_024 }], max_output_tokens: 1_024 });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model });
  const session = createSession({ initial_message: "Explain the saved constraints", provider_connection_id: connection.connection_id, model });
  const original = `Exact release constraint: ${"KEEP_HISTORY ".repeat(1_000)}`;
  const prior = createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: original } });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Keep answering in Chinese and preserve the release constraint." } });
  let summaries = 0;
  const reply = await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), toolsEnabled: false,
    fetchImpl: async (_url, init) => {
      const isSummary = providerInstructionText(JSON.parse(String(init?.body))).startsWith("Compress a long-running task conversation");
      if (isSummary) summaries++;
      return Response.json({ model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: isSummary ? "EXPANDING_SUMMARY ".repeat(10_000) : "保留发布约束。" } }] });
    } });
  assert.equal(summaries, 1);
  assert.equal(reply.evidence.context_compacted, false);
  const stored = getSession(session.session_id)!;
  assert.equal(stored.metadata.conversation_context_summary_through_message_id, undefined);
  assert.equal(stored.metadata.conversation_context_summary, undefined);
  assert.match(String(stored.metadata.conversation_context_compaction_last_error), /did not reduce/);
  assert.equal(listSessionMessages(session.session_id).find(message => message.message_id === prior.message_id)!.content.text, original);
});
