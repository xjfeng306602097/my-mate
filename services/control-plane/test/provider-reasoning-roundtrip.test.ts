import assert from "node:assert/strict";
import test from "node:test";
import { generateProviderRound, streamProviderRound } from "../src/conversation-provider-round.js";
import type { ProviderConversationMessage } from "../src/conversation-provider.js";

import {
  anthropicMessages,
  openAiResponseInput,
  openAiMessages,
  type ReasoningBlock,
} from "../src/conversation-provider-wire.js";

type Loose = Record<string, unknown>;
interface Wire { [key: string]: unknown; max_tokens?: number; thinking?: { type?: string }; messages?: Array<{ content: Array<{ type?: string }> }>; input?: Array<{ type?: string }> }

function connection(protocol: string, reasoning?: unknown): Loose {
  return {
    connection_id: "c1", workspace_id: "default", agent_runtime: "claude-code", provider: "custom", protocol,
    base_url: "https://gateway.example", max_input_tokens: 200000, max_output_tokens: 16000,
    metadata: reasoning === undefined ? { prompt_cache: false } : { reasoning, prompt_cache: false },
  };
}
function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}
function base(conn: Loose, fetchImpl: typeof fetch, history: ProviderConversationMessage[] = [{ role: "user", content: "hi" }]) {
  return { connection: conn, apiKey: "k", sessionId: "s", model: "m", system: "sys", history, fetchImpl, workspaceId: "default",
    toolsEnabled: false, firstResponseTimeoutMs: 5000, onDelta: () => {} };
}

const anthropicStream = [
  { type: "message_start", message: { model: "m", usage: { input_tokens: 5 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "think " } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hard" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG" } },
  { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "RED" } },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu1", name: "t", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{}" } },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
  { type: "message_stop" },
];

test("anthropic stream captures thinking, signature and redacted blocks; request enables thinking", async () => {
  let body = {} as Wire;
  const deltas: string[] = [];
  const fetchImpl = (async (_u: unknown, init: { body: string }) => { body = JSON.parse(init.body); return sse(anthropicStream); }) as typeof fetch;
  const round = await streamProviderRound({ ...base(connection("anthropic-messages", { budget_tokens: 2048 }), fetchImpl),
    requiredToolName: "t", onReasoningDelta: (t: string) => { deltas.push(t); } } as never);
  assert.deepEqual(body.thinking, { type: "enabled", budget_tokens: 2048 });
  assert.ok(body.max_tokens! > 2048);
  assert.equal(body.tool_choice, undefined, "forced tool_choice is incompatible with thinking");
  assert.deepEqual(round.reasoningBlocks, [
    { protocol: "anthropic-messages", block: { type: "thinking", thinking: "think hard", signature: "SIG" } },
    { protocol: "anthropic-messages", block: { type: "redacted_thinking", data: "RED" } },
  ]);
  assert.equal(deltas.join(""), "think hard");
  assert.equal(round.toolCalls.length, 1);
});

test("anthropic thinking is opt-in and never sent when not configured", async () => {
  let body = {} as Wire;
  const fetchImpl = (async (_u: unknown, init: { body: string }) => { body = JSON.parse(init.body); return sse(anthropicStream.slice(0, 1).concat(anthropicStream.slice(-2))); }) as typeof fetch;
  await streamProviderRound({ ...base(connection("anthropic-messages"), fetchImpl), requiredToolName: "t" } as never);
  assert.equal(body.thinking, undefined);
});

test("anthropic non-stream parses thinking blocks", async () => {
  const fetchImpl = (async () => Response.json({ model: "m", stop_reason: "tool_use", usage: {}, content: [
    { type: "thinking", thinking: "why", signature: "S" }, { type: "text", text: "x" },
    { type: "tool_use", id: "a", name: "t", input: {} }] })) as typeof fetch;
  const round = await generateProviderRound(base(connection("anthropic-messages", { budget_tokens: 1024 }), fetchImpl) as never);
  assert.deepEqual(round.reasoningBlocks?.[0]?.block, { type: "thinking", thinking: "why", signature: "S" });
});

test("anthropic replay puts thinking first, verbatim, only when thinking is on", () => {
  const blocks: ReasoningBlock[] = [
    { protocol: "anthropic-messages", block: { type: "thinking", thinking: "t", signature: "S" } },
    { protocol: "openai-responses", block: { type: "reasoning", id: "rs_1", summary: [] } },
  ];
  const history: ProviderConversationMessage[] = [{ role: "user", content: "q" },
    { role: "assistant", content: "txt", toolCalls: [{ id: "a", name: "t", arguments: {} }], reasoningBlocks: blocks }];
  const on = anthropicMessages(history, [], { replayThinking: true })[1]!.content as Array<{ type?: string }>;
  assert.deepEqual(on.map((b) => b.type), ["thinking", "text", "tool_use"]);
  assert.deepEqual(on[0], blocks[0]!.block);
  const off = anthropicMessages(history)[1]!.content as Array<{ type?: string }>;
  assert.deepEqual(off.map((b) => b.type), ["text", "tool_use"]);
});

test("openai-compatible replay ignores foreign reasoning blocks; reasoning_content still round-trips", () => {
  const out = openAiMessages([{ role: "assistant", content: "", reasoningContent: "RC", toolCalls: [{ id: "a", name: "t", arguments: {} }],
    reasoningBlocks: [{ protocol: "anthropic-messages", block: { type: "thinking", thinking: "x", signature: "s" } }] } as never]);
  assert.equal(out[0]!.reasoning_content, "RC");
  assert.equal(JSON.stringify(out).includes("signature"), false);
});

const responsesCompleted = { model: "m", status: "completed", usage: { output_tokens_details: { reasoning_tokens: 7 } },
  output: [{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC" }, { type: "function_call", call_id: "c1", name: "t", arguments: "{}" }] };
const responsesStream = [
  { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC", status: "completed" } },
  { type: "response.output_item.done", output_index: 1, item: { type: "function_call", call_id: "c1", name: "t", arguments: "{}" } },
  { type: "response.completed", response: responsesCompleted },
];

test("responses stream requests encrypted reasoning statelessly and captures items", async () => {
  let body = {} as Wire;
  const fetchImpl = (async (_u: unknown, init: { body: string }) => { body = JSON.parse(init.body); return sse(responsesStream); }) as typeof fetch;
  const round = await streamProviderRound(base(connection("openai-responses", { effort: "low", summary: "auto" }), fetchImpl) as never);
  assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
  assert.equal(body.store, false);
  assert.deepEqual(body.reasoning, { effort: "low", summary: "auto" });
  assert.equal(round.reasoningTokens, 7);
  assert.deepEqual(round.reasoningBlocks, [{ protocol: "openai-responses", block: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC" } }]);
});

test("responses replay places reasoning items before function_call; off by default", () => {
  const blocks: ReasoningBlock[] = [{ protocol: "openai-responses", block: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC" } },
    { protocol: "anthropic-messages", block: { type: "thinking", thinking: "x", signature: "s" } }];
  const history: ProviderConversationMessage[] = [{ role: "user", content: "q" }, { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "t", arguments: {} }], reasoningBlocks: blocks }];
  const on = openAiResponseInput(history, { replayReasoning: true });
  assert.deepEqual(on.map((i) => i.type), ["message", "reasoning", "function_call"]);
  assert.deepEqual(openAiResponseInput(history).map((i) => i.type), ["message", "function_call"]);
});

test("responses non-stream captures reasoning items and omits params when not configured", async () => {
  let body = {} as Wire;
  const fetchImpl = (async (_u: unknown, init: { body: string }) => { body = JSON.parse(init.body); return Response.json(responsesCompleted); }) as typeof fetch;
  const round = await generateProviderRound(base(connection("openai-responses"), fetchImpl) as never);
  assert.equal(body.include, undefined);
  assert.equal(body.store, undefined);
  assert.equal(round.reasoningBlocks?.length, 1);
});

test("checkpoint-resumed tool turn without thinking blocks is sent with thinking disabled", async () => {
  let body = {} as Wire;
  const fetchImpl = (async (_u: unknown, init: { body: string }) => { body = JSON.parse(init.body); return sse(anthropicStream.slice(0, 1).concat(anthropicStream.slice(-2))); }) as typeof fetch;
  const history: ProviderConversationMessage[] = [{ role: "user", content: "q" },
    { role: "assistant", content: "", syntheticCheckpointReplay: true, toolCalls: [{ id: "checkpoint_a", name: "t", arguments: {} }] },
    { role: "tool_results", results: [{ tool_call_id: "checkpoint_a", tool_name: "t", action_id: "a", is_error: false, content: {} }] }];
  await streamProviderRound(base(connection("anthropic-messages", { budget_tokens: 2048 }), fetchImpl, history) as never);
  assert.equal(body.thinking, undefined);
  assert.equal(JSON.stringify(body.messages).includes("thinking"), false);
  // A live loop turn that kept its blocks still enables thinking.
  const live: ProviderConversationMessage[] = [history[0], { role: "assistant", content: "", toolCalls: [{ id: "a", name: "t", arguments: {} }],
    reasoningBlocks: [{ protocol: "anthropic-messages", block: { type: "thinking", thinking: "t", signature: "S" } }] }, history[2]];
  await streamProviderRound(base(connection("anthropic-messages", { budget_tokens: 2048 }), fetchImpl, live) as never);
  assert.equal((body as Wire).thinking?.type, "enabled");
  assert.equal(body.messages![1]!.content[0].type, "thinking");
});

test("responses checkpoint replay sends no orphan reasoning items", async () => {
  let body = {} as Wire;
  const fetchImpl = (async (_u: unknown, init: { body: string }) => { body = JSON.parse(init.body); return sse(responsesStream); }) as typeof fetch;
  const history: ProviderConversationMessage[] = [{ role: "user", content: "q" },
    { role: "assistant", content: "", syntheticCheckpointReplay: true, toolCalls: [{ id: "checkpoint_a", name: "t", arguments: {} }],
      reasoningBlocks: [{ protocol: "openai-responses", block: { type: "reasoning", id: "rs_1", summary: [] } }] },
    { role: "tool_results", results: [] }];
  await streamProviderRound(base(connection("openai-responses", {}), fetchImpl, history) as never);
  assert.equal(body.input!.some((i: { type?: string }) => i.type === "reasoning"), false);
});

test("stripMessageReasoningContent removes reasoning_blocks from UI projections", async () => {
  const { stripMessageReasoningContent } = await import("../src/session-message-store.js");
  const msg = { message_id: "m", content: { text: "hi", reasoning_blocks: [{ protocol: "anthropic-messages", block: { signature: "S" } }] } } as unknown as Parameters<typeof import("../src/session-message-store.js").stripMessageReasoningContent>[0];
  const out = stripMessageReasoningContent(msg);
  assert.deepEqual(out.content, { text: "hi" });
  assert.equal(JSON.stringify(out).includes("signature"), false);
  assert.ok((msg.content as Loose).reasoning_blocks, "persisted record is untouched");
});
