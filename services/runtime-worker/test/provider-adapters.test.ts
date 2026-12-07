import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createProviderAdapterSession } from "../src/provider-adapters/registry.js";
import type { HarnessEvidenceEvent, RuntimeAgentRuntime } from "../src/types.js";
import { normalizeTerminalOutcome } from "@my-mate/shared-types/runtime-protocol";
import { providerExecutionFailure } from "../src/provider-adapters/utils.js";

test("native auth and TLS diagnostics retain recovery codes and redact credentials", () => {
  for (const [diagnostic, code] of [["Error code: 401 - Invalid Authentication", "provider_authentication_required"],
    ["HTTP 401 invalid API key", "provider_authentication_required"], ["unable to get local issuer certificate", "provider_certificate_untrusted"],
    ["HTTP 429 rate_limit_error", "provider_rate_limited"]]) {
    const error = providerExecutionFailure(new Error("Process exited"), `${diagnostic}; token=some-private-value`, { KIMI_API_KEY: "some-private-value" });
    assert.equal((error as { code?: string }).code, code);
    assert.doesNotMatch(error.message, /some-private-value/u);
  }
  assert.equal((providerExecutionFailure(Object.assign(new Error("policy"), { code: "policy_denied" }), "", {}) as { code?: string }).code, "policy_denied");
});

const testDir = path.dirname(fileURLToPath(import.meta.url));

test("Claude usage keeps stream snapshots and full messages on stable receipt IDs and final totals separate", () => {
  const adapter = createProviderAdapterSession("claude-sdk")!;
  const events = [
    ...adapter.ingest({ type: "stream_event", event: { type: "message_start", message: { id: "message-one", usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } } } }),
    ...adapter.ingest({ type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 3 } } }),
    ...adapter.ingest({ type: "assistant", message: { id: "message-one", content: [], usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } } }),
    ...adapter.ingest({ type: "assistant", message: { id: "message-two", content: [], usage: { input_tokens: 20, output_tokens: 4 } } }),
    ...adapter.ingest({ type: "result", subtype: "success", usage: { input_tokens: 30, output_tokens: 7, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } }),
  ].filter((event) => event.kind === "usage");
  assert.equal(events.length, 5);
  const payloads = events.map((event) => event.inline_payload as { usage_receipt_id: string; usage_scope: string; input_tokens_include_cache: boolean });
  assert.deepEqual(payloads.map((payload) => payload.usage_receipt_id), ["message-one", "message-one", "message-one", "message-two", "result"]);
  assert.deepEqual(payloads.map((payload) => payload.usage_scope), ["message", "message", "message", "message", "job"]);
  assert.ok(payloads.every((payload) => payload.input_tokens_include_cache === false));
  assert.equal(events[1]?.usage?.input_tokens, 10);
  assert.equal(events[1]?.usage?.output_tokens, 3);
  assert.equal(events[1]?.usage?.cache_read_tokens, 5);
});

test("Codex distinguishes incremental turns from cumulative thread usage", () => {
  const adapter = createProviderAdapterSession("codex")!;
  const events = [
    ...adapter.ingest({ method: "turn/completed", params: { turn: { id: "turn-one", status: "completed", usage: { input_tokens: 10, output_tokens: 3 } } } }),
    ...adapter.ingest({ method: "turn/completed", params: { turn: { id: "turn-two", status: "completed", usage: { input_tokens: 20, output_tokens: 5 } } } }),
    ...adapter.ingest({ method: "thread/tokenUsage/updated", params: { turnId: "turn-two", tokenUsage: { total: { inputTokens: 30, outputTokens: 8, totalTokens: 38 }, last: { inputTokens: 20, outputTokens: 5 } } } }),
  ].filter((event) => event.kind === "usage");
  assert.deepEqual(events.map((event) => (event.inline_payload as { usage_scope: string }).usage_scope), ["message", "message", "job"]);
  assert.deepEqual(events.map((event) => (event.inline_payload as { usage_receipt_id: string }).usage_receipt_id), ["turn-one", "turn-two", "turn-two"]);
  assert.equal(events.at(-1)?.usage?.total_tokens, 38);
});

function parseFixture(runtime: RuntimeAgentRuntime): {
  events: HarnessEvidenceEvent[];
  output: string | null;
  usageCount: number;
} {
  const adapter = createProviderAdapterSession(runtime);
  assert.ok(adapter);
  const fixturePath = path.join(testDir, "fixtures", "providers", `${runtime}.jsonl`);
  const records = fs.readFileSync(fixturePath, "utf-8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const events = records.flatMap((record) => adapter.ingest(record));
  events.push(...adapter.finish());
  return { events, output: adapter.getOutputText(), usageCount: adapter.usageEventCount() };
}

for (const runtime of ["codex", "claude-sdk", "kimi"] as const) {
  test(`${runtime} recorded native events map to evidence V2 semantics`, () => {
    const { events, output, usageCount } = parseFixture(runtime);
    const kinds = events.map((event) => event.kind);
    assert.ok(kinds.includes("model_text"));
    assert.ok(kinds.includes("thinking"));
    assert.ok(kinds.includes("tool_call"));
    assert.ok(kinds.includes("tool_result"));
    assert.ok(kinds.includes("usage"));
    assert.ok(kinds.includes("error"));
    assert.ok(output?.includes("Hello"));
    assert.ok(usageCount >= 1);
    assert.ok(events.every((event) => event.source?.synthetic === false));
    assert.ok(events.every((event) => Boolean(event.source?.native_event_id)));

    const call = events.find((event) => event.kind === "tool_call");
    const result = events.find((event) => event.kind === "tool_result");
    assert.ok(call?.trace?.tool_call_id);
    assert.equal(result?.trace?.tool_call_id, call.trace.tool_call_id);
  });
}

test("native provider stream without usage does not invent usage", () => {
  const adapter = createProviderAdapterSession("kimi");
  assert.ok(adapter);
  const events = [
    ...adapter.ingest({ type: "text", text: "No usage here." }),
    ...adapter.ingest({ type: "done" }),
    ...adapter.finish(),
  ];
  assert.equal(adapter.usageEventCount(), 0);
  assert.equal(events.some((event) => event.kind === "usage"), false);
});

test("provider adapters expose one normalized terminal outcome vocabulary", () => {
  for (const [runtime, record, expected] of [
    ["kimi", { type: "done", status: "success" }, "completed"],
    ["claude-sdk", { type: "result", subtype: "error", is_error: true, result: "nope" }, "failed"],
    ["codex", { method: "turn/completed", params: { status: "interrupted" } }, "cancelled"],
  ] as const) {
    const adapter = createProviderAdapterSession(runtime);
    assert.ok(adapter);
    adapter.ingest(record);
    assert.equal(adapter.getTerminalOutcome(), expected);
  }
  assert.equal(normalizeTerminalOutcome("succeeded"), "completed");
  assert.equal(normalizeTerminalOutcome("timed-out"), "incomplete");
  assert.equal(normalizeTerminalOutcome("needs_approval"), "waiting_human");
  assert.equal(normalizeTerminalOutcome("provider-unknown"), null);
});

test("Claude and Kimi preserve partial output and fail closed on unknown terminal statuses", () => {
  for (const [runtime, record, expected] of [
    ["claude-sdk", { type: "result", subtype: "error_max_turns", is_error: false }, "incomplete"],
    ["claude-sdk", { type: "result", subtype: "error_max_budget_usd", is_error: false }, "incomplete"],
    ["claude-sdk", { type: "result", subtype: "error_during_execution", is_error: false, errors: ["Provider error details"] }, "failed"],
    ["claude-sdk", { type: "result", subtype: "error_max_structured_output_retries", is_error: false }, "failed"],
    ["claude-sdk", { type: "result", subtype: "provider_unknown", is_error: false }, "incomplete"],
    ["claude-sdk", { type: "result" }, "completed"],
    ["kimi", { type: "TurnEnd" }, "completed"],
    ["kimi", { type: "done", outcome: "interrupted" }, "cancelled"],
    ["kimi", { type: "turn_complete", status: "provider_unknown" }, "incomplete"],
  ] as const) {
    const adapter = createProviderAdapterSession(runtime)!;
    const prefix = runtime === "claude-sdk"
      ? { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "partial answer" } } }
      : { type: "text", text: "partial answer" };
    adapter.ingest(prefix);
    const events = adapter.ingest({ ...record, usage: { input_tokens: 8, output_tokens: 1 } });
    assert.equal(adapter.getTerminalOutcome(), expected, JSON.stringify(record));
    assert.equal(adapter.getOutputText(), "partial answer");
    assert.ok(events.some(event => event.kind === "usage"));
    assert.equal(events.some(event => event.kind === "error"), expected === "failed");
    if ("errors" in record) assert.equal(events.find(event => event.kind === "error")?.summary, record.errors[0]);
  }
});

test("Kimi ACP accepts known terminal aliases once and ignores nonterminal tool updates", () => {
  const adapter = createProviderAdapterSession("kimi");
  assert.ok(adapter);
  const update = (id: string, status: string) => adapter.ingest({
    type: "session/update",
    id: `kimi-${id}-${status}`,
    params: { update: { sessionUpdate: "tool_call_update", toolCallId: id, status, content: status } },
  });

  assert.deepEqual(update("tool-live", "running"), []);
  const [succeeded] = update("tool-live", "succeeded");
  assert.equal(succeeded?.kind, "tool_result");
  assert.equal((succeeded?.inline_payload as { is_error?: unknown }).is_error, false);
  assert.deepEqual(update("tool-live", "done"), []);

  const [cancelled] = update("tool-cancelled", "cancelled");
  assert.equal(cancelled?.kind, "tool_result");
  assert.equal((cancelled?.inline_payload as { is_error?: unknown }).is_error, true);
  assert.deepEqual(update("tool-cancelled", "canceled"), []);

  for (const status of ["success", "completed", "done", "failed", "error"]) {
    const [event] = update(`tool-${status}`, status);
    assert.equal(event?.kind, "tool_result");
    assert.equal((event?.inline_payload as { is_error?: unknown }).is_error, ["failed", "error"].includes(status));
  }
});

test("Codex app-server direct tool call retains provider arguments", () => {
  const adapter = createProviderAdapterSession("codex");
  assert.ok(adapter);
  const [event] = adapter.ingest({
    method: "item/tool/call",
    params: { callId: "direct-call-1", tool: "workspace_search", arguments: { query: "evidence" } },
  });
  assert.equal(event?.kind, "tool_call");
  assert.equal(event?.trace?.tool_call_id, "direct-call-1");
  assert.deepEqual(event?.inline_payload, {
    id: "direct-call-1",
    name: "workspace_search",
    input: { query: "evidence" },
  });
});

test("Codex app-server token usage notification maps current protocol totals", () => {
  const adapter = createProviderAdapterSession("codex");
  assert.ok(adapter);
  const [event] = adapter.ingest({
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "thread-live",
      turnId: "turn-live",
      tokenUsage: {
        total: {
          inputTokens: 120,
          cachedInputTokens: 20,
          outputTokens: 15,
          reasoningOutputTokens: 5,
          totalTokens: 135,
        },
      },
    },
  });
  assert.equal(event?.kind, "usage");
  assert.equal(event?.usage?.availability, "available");
  assert.equal(event?.usage?.total_tokens, 135);
  assert.equal(event?.usage?.reasoning_tokens, 5);
});

test("Codex app-server emits text and reasoning deltas immediately without completed-item duplication", () => {
  const adapter = createProviderAdapterSession("codex");
  assert.ok(adapter);

  const [textDelta] = adapter.ingest({
    method: "item/agentMessage/delta",
    params: { item_id: "message-live", delta: "Live answer." },
  });
  const [thinkingDelta] = adapter.ingest({
    method: "item/reasoning/textDelta",
    params: { item_id: "reasoning-live", delta: "Checking files." },
  });
  const completedText = adapter.ingest({
    method: "item/completed",
    params: { item: { id: "message-live", type: "agentMessage", text: "Live answer." } },
  });
  const completedThinking = adapter.ingest({
    method: "item/completed",
    params: { item: { id: "reasoning-live", type: "reasoning", summary: "Checking files." } },
  });

  assert.equal(textDelta?.kind, "model_text");
  assert.equal(textDelta?.summary, "Live answer.");
  assert.equal(thinkingDelta?.kind, "thinking");
  assert.equal(thinkingDelta?.summary, "Checking files.");
  assert.deepEqual(completedText, []);
  assert.deepEqual(completedThinking, []);
  assert.equal(adapter.getOutputText(), "Live answer.");
  assert.deepEqual(adapter.finish(), []);
});

test("Codex app-server preserves a terminal suffix missing from streamed deltas", () => {
  const adapter = createProviderAdapterSession("codex");
  assert.ok(adapter);
  const [delta] = adapter.ingest({
    method: "item/agentMessage/delta",
    params: { item_id: "message-suffix", delta: "Partial" },
  });
  const [completed] = adapter.ingest({
    method: "item/completed",
    params: { item: { id: "message-suffix", type: "agentMessage", text: "Partial answer." } },
  });

  assert.equal(delta?.summary, "Partial");
  assert.equal(completed?.summary, " answer.");
  assert.equal(adapter.getOutputText(), "Partial answer.");
});

test("Codex app-server completed items remain a fallback when no delta was received", () => {
  const adapter = createProviderAdapterSession("codex");
  assert.ok(adapter);
  const [event] = adapter.ingest({
    method: "item/completed",
    params: { item: { id: "message-final", type: "agentMessage", text: "Final-only answer." } },
  });

  assert.equal(event?.kind, "model_text");
  assert.equal(event?.summary, "Final-only answer.");
  assert.equal(adapter.getOutputText(), "Final-only answer.");
});

test("Codex app-server persists file changes and unknown executions for recovery review", () => {
  const adapter = createProviderAdapterSession("codex");
  assert.ok(adapter);
  const fileStarted = adapter.ingest({
    method: "item/started",
    params: { item: { id: "file-1", type: "fileChange", changes: [{ path: "src/app.ts", diff: "@@" }] } },
  });
  const fileCompleted = adapter.ingest({
    method: "item/completed",
    params: { item: { id: "file-1", type: "fileChange", status: "completed", changes: [{ path: "src/app.ts", diff: "@@" }] } },
  });
  const unknownCompleted = adapter.ingest({
    method: "item/completed",
    params: { item: { id: "unknown-1", type: "remoteExecution", status: "completed", detail: "provider-specific" } },
  });

  assert.deepEqual(fileStarted.map((event) => event.kind), ["tool_call"]);
  assert.equal(fileStarted[0]?.trace?.tool_call_id, "file-1");
  assert.deepEqual((fileStarted[0]?.inline_payload as { input?: unknown }).input, {
    changes: [{ path: "src/app.ts", diff: "@@" }],
  });
  assert.deepEqual(fileCompleted.map((event) => event.kind), ["tool_result"]);
  assert.equal((fileCompleted[0]?.inline_payload as { requires_review?: unknown }).requires_review, true);
  assert.deepEqual(unknownCompleted.map((event) => event.kind), ["tool_call", "tool_result"]);
  assert.equal((unknownCompleted[1]?.inline_payload as { requires_review?: unknown }).requires_review, true);
});

test("Claude streaming tool input is emitted only after complete JSON arrives", () => {
  const adapter = createProviderAdapterSession("claude-sdk");
  assert.ok(adapter);
  assert.deepEqual(adapter.ingest({
    type: "stream_event",
    event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "stream-call", name: "read" } },
  }), []);
  assert.deepEqual(adapter.ingest({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"path\":\"README.md\"}" } },
  }), []);
  const [event] = adapter.ingest({
    type: "stream_event",
    event: { type: "content_block_stop", index: 0 },
  });
  assert.equal(event?.kind, "tool_call");
  assert.deepEqual((event?.inline_payload as { input?: unknown }).input, { path: "README.md" });
});
