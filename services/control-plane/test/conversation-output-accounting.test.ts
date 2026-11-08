import assert from "node:assert/strict";
import test from "node:test";
import { generateProviderConversationReply } from "../src/conversation-provider.js";
import { upsertProviderConnection, recordProviderConnectionVerification } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { resetTestRoot } from "./helpers.js";
import { listAgentRuns } from "../src/agent-runtime-store.js";
import { historicalExecutionUsageSamples } from "../src/agent-execution-cost.js";

test("output receipts remain unavailable or mixed when any Provider round omits output usage", async () => {
  for (const outputs of [[null], [null, 3], [2, null], [2, 3]]) {
    resetTestRoot();
    const connection = upsertProviderConnection({ connection_id: "output-accounting", name: "Output accounting fixture",
      agent_runtime: "kimi", provider: "openai-compatible", protocol: "openai-compatible", base_url: "https://output.example",
      models: ["output-model"], default_model: "output-model", api_key: "fixture-only", credential_source: "managed",
      credential_env: "MOONSHOT_API_KEY", status: "active", max_continuation_rounds: 2, metadata: {} });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
      detail: "fixture", duration_ms: 1, model: "output-model" });
    const session = createSession({ initial_message: "Write the answer.", created_by: "test", provider_connection_id: connection.connection_id,
      model: "output-model", defer_conversation_reply: true });
    let calls = 0;
    const providerFetch: typeof fetch = async () => {
      const output = outputs[calls++];
      return new Response(JSON.stringify({ model: "output-model", choices: [{ message: { role: "assistant", content: "Answer part." },
        finish_reason: calls < outputs.length ? "length" : "stop" }], usage: { prompt_tokens: 10,
        ...(output === null ? {} : { completion_tokens: output }) } }), { headers: { "content-type": "application/json" } });
    };
    const reply = await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), fetchImpl: providerFetch, allowedToolNames: [] });
    assert.equal(calls, outputs.length);
    assert.equal(reply.evidence.usage.input_token_accounting, "reported");
    assert.equal(reply.evidence.usage.output_token_accounting, outputs.every((output) => output !== null) ? "reported"
      : outputs.some((output) => output !== null) ? "mixed" : "unavailable");
    assert.equal(reply.evidence.usage.output_tokens, outputs.some((output) => output !== null)
      ? outputs.reduce<number>((total, output) => total + (output ?? 0), 0) : null);
    const run = listAgentRuns(session.workspace_id)[0]!;
    assert.equal(run.metadata.cost_calibration && typeof run.metadata.cost_calibration, "object");
    const samples = historicalExecutionUsageSamples([run], { nodes: [], orchestrator_binding: run.binding_snapshot });
    assert.equal(samples.length, outputs.every((output) => output !== null) ? 1 : 0);
    if (samples.length) {
      assert.equal(samples[0]?.phase, "direct");
      assert.equal(samples[0]?.input_tokens, 10 * outputs.length);
      assert.equal(samples[0]?.output_tokens, reply.evidence.usage.output_tokens);
      const fallbackRun = { ...run, metadata: { ...run.metadata, provider_route: {
        actual_connection_id: "explicit-fallback", actual_model: run.binding_snapshot.model,
      } } };
      assert.equal(historicalExecutionUsageSamples([fallbackRun], { nodes: [], orchestrator_binding: run.binding_snapshot }).length, 0);
    }
  }
});
