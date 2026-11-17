import assert from "node:assert/strict";
import test from "node:test";
import { fetchProviderResponse, resolveProviderStreamIdleTimeoutMs, streamProviderConversationReply } from "../src/conversation-provider.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { resetTestRoot } from "./helpers.js";

const endpoint = "https://provider.example/v1/chat/completions";
const encoder = new TextEncoder();

for (const protocol of ["openai-compatible", "anthropic-messages", "openai-responses"] as const) {
  test(`${protocol}: a terminal SSE receipt ends the turn without waiting for the connection to close`, async () => {
    resetTestRoot();
    const model = "terminal-fixture";
    const connection = upsertProviderConnection({ name: "Terminal fixture", agent_runtime: "codex", provider: "openai-compatible",
      protocol, base_url: "https://provider.example", models: [model], default_model: model,
      credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "fixture-secret", status: "active" });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", model, detail: "fixture", duration_ms: 1, tested_at: new Date().toISOString() });
    const session = createSession({ initial_message: "Explain the assigned task.", provider_connection_id: connection.connection_id, model });
    const text = "The task is complete.";
    const frames = protocol === "openai-compatible" ? [
      { model, choices: [{ delta: { content: text }, finish_reason: "stop" }] },
      { model, choices: [], usage: { prompt_tokens: 21, completion_tokens: 7 } },
      "[DONE]",
    ] : protocol === "anthropic-messages" ? [
      { type: "message_start", message: { model, usage: { input_tokens: 21 } } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } },
      { type: "message_stop" },
    ] : [
      { type: "response.output_text.delta", delta: text },
      { type: "response.completed", response: { model, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }],
        usage: { input_tokens: 21, output_tokens: 7 } } },
    ];
    let cancelled = false;
    const visible: string[] = [];
    const reply = await streamProviderConversationReply({ session, messages: listSessionMessages(session.session_id), toolsEnabled: false,
      onDelta: delta => { visible.push(delta); },
      fetchImpl: async () => fetchProviderResponse(async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(frames.map(frame => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`).join("")));
        },
        cancel() { cancelled = true; },
      }), { headers: { "content-type": "text/event-stream" } }), endpoint, {}, 1_000, 50),
    });
    assert.equal(reply.text, text);
    assert.equal(visible.join(""), text);
    assert.equal(reply.evidence.usage.input_tokens, 21);
    assert.equal(reply.evidence.usage.output_tokens, 7);
    assert.equal(reply.evidence.completion_contract.status, "satisfied");
    const timing = reply.evidence.round_timings?.[0]?.stream_timing;
    assert.ok(timing);
    assert.equal(typeof timing.first_content_ms, "number");
    assert.equal(timing.stream_characters, text.length);
    assert.ok(timing.stream_chunks > 0);
    assert.ok(timing.stream_callback_ms >= 0);
    assert.equal(cancelled, true);
  });
}

test("stream idle timeout is independent of first response and bounded configuration", () => {
  assert.equal(resolveProviderStreamIdleTimeoutMs("invalid"), 120_000);
  assert.equal(resolveProviderStreamIdleTimeoutMs("1"), 5_000);
  assert.equal(resolveProviderStreamIdleTimeoutMs("240000"), 240_000);
  assert.equal(resolveProviderStreamIdleTimeoutMs("900000"), 600_000);
});

test("a stalled body after its first chunk aborts with an actionable stream error", async () => {
  let cancelled = false;
  let signal: AbortSignal | null | undefined;
  const response = await fetchProviderResponse(async (_url, init) => {
    signal = init?.signal;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode("partial result")); },
      cancel() { cancelled = true; },
    }));
  }, endpoint, {}, 1_000, 10);
  const reader = response.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "partial result");
  await assert.rejects(reader.read(), (error: unknown) => {
    const details = error as { code: string; provider_error_code: string; timeout_ms: number; target_host: string };
    assert.equal(details.code, "conversation_provider_stream_error");
    assert.equal(details.provider_error_code, "stream_idle_timeout");
    assert.equal(details.timeout_ms, 10);
    assert.equal(details.target_host, "provider.example");
    return true;
  });
  assert.equal(cancelled, true);
  assert.equal(signal?.aborted, true);
});

test("continuing body chunks reset the deadline without capping total output time", async () => {
  let emit: ReadableStreamDefaultController<Uint8Array>;
  const response = await fetchProviderResponse(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { emit = controller; controller.enqueue(encoder.encode("start")); },
  })), endpoint, {}, 1_000, 100);
  const reader = response.body!.getReader();
  await reader.read();
  for (const part of ["reasoning", "tool arguments", "final"]) {
    const next = reader.read();
    await new Promise(resolve => setTimeout(resolve, 50));
    emit!.enqueue(encoder.encode(part));
    assert.equal(new TextDecoder().decode((await next).value), part);
  }
  emit!.close();
  assert.equal((await reader.read()).done, true);
});

test("caller abort after first output cancels a body even when fetch ignores its signal", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const response = await fetchProviderResponse(async () => new Response(new ReadableStream<Uint8Array>({
    start(stream) { stream.enqueue(encoder.encode("first")); },
    cancel() { cancelled = true; },
  })), endpoint, { signal: controller.signal }, 1_000, 60_000);
  const reader = response.body!.getReader();
  await reader.read();
  const pending = reader.read();
  controller.abort(new Error("user cancelled"));
  await assert.rejects(pending, /user cancelled/u);
  assert.equal(cancelled, true);
});

test("non-stream JSON responses retain their complete body", async () => {
  const response = await fetchProviderResponse(async () => Response.json({ answer: "complete" }), endpoint, {}, 1_000, 10);
  assert.deepEqual(await response.json(), { answer: "complete" });
});

for (const subagent of [false, true]) {
  test(`stream interruption preserves partial Agent output without tool dispatch or false completion (subagent=${subagent})`, async () => {
    resetTestRoot();
    const model = "idle-fixture";
    const connection = upsertProviderConnection({ name: "Idle fixture", agent_runtime: "codex", provider: "openai-compatible",
      protocol: "openai-compatible", base_url: "https://provider.example", models: [model], default_model: model,
      credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "fixture-secret", status: "active", metadata: {} });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", model, detail: "fixture", duration_ms: 1, tested_at: new Date().toISOString() });
    const session = createSession({ initial_message: "Explain this task.", provider_connection_id: connection.connection_id, model });
    session.metadata = { ...session.metadata, subagent };
    saveSession(session);
    const visible: string[] = [];
    let requests = 0;
    const frame = `data: ${JSON.stringify({ model, choices: [{ delta: { content: "Preserved partial answer." } }] })}\n\n`;
    await assert.rejects(streamProviderConversationReply({ session, messages: listSessionMessages(session.session_id), toolsEnabled: false,
      onDelta: text => { visible.push(text); },
      fetchImpl: async () => {
        requests += 1;
        return fetchProviderResponse(async () => new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(encoder.encode(frame)); },
        }), { headers: { "content-type": "text/event-stream" } }), endpoint, {}, 1_000, 10);
      },
    }), (error: unknown) => {
      const failure = error as { provider_error_code?: string; partial_evidence?: { tool_rounds: number; completion_contract: { status: string }; round_timings?: unknown[] } };
      assert.equal(failure.provider_error_code, "stream_idle_timeout");
      assert.equal(failure.partial_evidence?.tool_rounds, 0);
      assert.equal(failure.partial_evidence?.completion_contract.status, "incomplete");
      assert.equal(failure.partial_evidence?.round_timings?.length, 1);
      return true;
    });
    assert.equal(visible.join(""), "Preserved partial answer.");
    assert.equal(requests, 1);
  });
}
