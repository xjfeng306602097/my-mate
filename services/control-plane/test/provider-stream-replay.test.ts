import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createProviderStreamRecorder, createProviderStreamReplay, type ProviderStreamCassette } from "../scripts/bench/provider-stream-replay.js";
import { streamProviderConversationReply } from "../src/conversation-provider.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { resetTestRoot } from "./helpers.js";

const fixture = new URL("./fixtures/provider-flow/deepseek-clock.sse.json", import.meta.url);
const prompt = "Exercise a synthetic tool call. Use system_clock_read exactly once. After receiving its result, return the literal REPLAY_CLOCK_CHECKED and no clock values.";

test("the real conversation loop replays a recorded DeepSeek stream and sends back the actual tool result", async () => {
  resetTestRoot();
  const cassette: ProviderStreamCassette = JSON.parse(fs.readFileSync(fixture, "utf8"));
  const model = cassette.rounds[0]!.model;
  const id = "synthetic-recording-fixture";
  upsertProviderConnection({ connection_id: id, name: id, agent_runtime: "codex", provider: "deepseek", protocol: "openai-compatible",
    base_url: "https://fixture.invalid", models: [model], default_model: model, credential_source: "managed", credential_env: "OPENAI_API_KEY",
    api_key: "fixture-replay-placeholder", status: "active", metadata: {} });
  recordProviderConnectionVerification(id, { model, status: "verified", tested_at: new Date().toISOString(), detail: "offline playback", duration_ms: 0 });
  const session = createSession({ provider_connection_id: id, model });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: prompt } });
  const replay = createProviderStreamReplay(cassette);
  let calls = 0;
  const reply = await streamProviderConversationReply({ session, messages: listSessionMessages(session.session_id), toolsEnabled: true,
    allowedToolNames: ["system_clock_read"], requiredToolName: "system_clock_read", skillActivation: false, memoryRecall: false,
    maxToolRounds: 3, maxOutputTokens: 256, onDelta: () => {}, fetchImpl: async (url, init) => {
      const payload = JSON.parse(String(init?.body));
      if (calls++ === 0) assert.ok(payload.tools.some((tool: { function: { name: string } }) => tool.function.name === "system_clock_read"));
      else {
        const results = payload.messages.filter((message: { role: string }) => message.role === "tool");
        assert.equal(results.length, 1);
        assert.match(String(results[0].content), /local_(date|time)|timezone/u);
      }
      return replay.fetchImpl(url, init);
    } });
  replay.assertConsumed();
  assert.equal(calls, 2);
  assert.equal(reply.text, "REPLAY_CLOCK_CHECKED");
  assert.equal(reply.evidence.response_model, model);
  assert.equal(reply.evidence.completion_contract.status, "satisfied");
  assert.equal(reply.evidence.completion_contract.successful_action_ids.length, 1);
});

test("stream replay fails on displaced rounds and blocks captures containing protected data", async () => {
  const recorded: ProviderStreamCassette = JSON.parse(fs.readFileSync(fixture, "utf8"));
  const replay = createProviderStreamReplay(recorded);
  const input = "https://fixture.invalid/chat/completions";
  const init = { body: JSON.stringify({ model: recorded.rounds[0]!.model, stream: true, messages: [{ role: "tool", tool_call_id: "wrong" }] }) };
  await assert.rejects(replay.fetchImpl(input, init), /flow drift/u);
  assert.throws(() => replay.assertConsumed(), /consume all/u);
  const recorder = createProviderStreamRecorder(async () => new Response("data: fixture-protected-value\n\ndata: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } }), ["fixture-protected-value"]);
  await recorder.fetchImpl(input, init);
  await assert.rejects(recorder.cassette(), /protected data/u);
});
