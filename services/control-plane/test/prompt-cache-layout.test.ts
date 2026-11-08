import assert from "node:assert/strict";
import test from "node:test";
import { DefaultContextEngine, TURN_CONTEXT_HEADER, type ContextWorkingSetMessage } from "../src/context-engine.js";
import { anthropicCachedRequestParts, anthropicPromptCacheEnabled } from "../src/conversation-provider-wire.js";
import type { SessionRecord } from "../src/types.js";

const session = { session_id: "s", workspace_id: "default", metadata: {} } as unknown as SessionRecord;
const estimateTokens = (value: string) => Math.ceil(value.length / 4);

function assemble(worldState: string, recall: string, history: ContextWorkingSetMessage[], layout: "split" | "legacy" = "split") {
  if (layout === "legacy") process.env.MY_MATE_PROMPT_CACHE_LAYOUT = "legacy";
  else delete process.env.MY_MATE_PROMPT_CACHE_LAYOUT;
  try {
  return new DefaultContextEngine().assemble({
    session,
    messages: [],
    segments: [
      { id: "base_system", content: "You are My Mate.", priority: 100, required: true },
      { id: "world_state", content: worldState, priority: 80, required: true, placement: "turn" },
      { id: "activated_memory", content: recall ? `${recall} ${"(recalled detail) ".repeat(20)}` : null, priority: 90, placement: "turn" },
      { id: "rolling_summary", content: "Earlier summary.", priority: 79, required: true },
    ],
    maxInputTokens: 100_000,
    reservedTokens: 0,
    estimateTokens,
    selectHistory: () => history,
    truncate: (value) => value,
    textOf: () => "",
  });
  } finally {
    delete process.env.MY_MATE_PROMPT_CACHE_LAYOUT;
  }
}

test("turn-placed segments leave the system prefix and precede the latest user message", () => {
  const history: ContextWorkingSetMessage[] = [
    { role: "user", content: "first" },
    { role: "assistant", content: "answer" },
    { role: "user", content: "second" },
  ];
  const result = assemble("World: dag running", "Recall: prefers tabs", history);
  assert.equal(result.layout, "split");
  assert.equal(result.system, "You are My Mate.\n\nEarlier summary.");
  assert.equal(result.history.length, 4);
  assert.deepEqual(result.history.slice(0, 2), history.slice(0, 2));
  const context = result.history[2] as { role: string; origin?: string; content: string };
  assert.equal(context.role, "user");
  assert.equal(context.origin, "control_plane");
  assert.ok(context.content.startsWith(TURN_CONTEXT_HEADER));
  assert.match(context.content, /World: dag running/u);
  assert.match(context.content, /Recall: prefers tabs/u);
  assert.deepEqual(result.history[3], history[2]);
  assert.ok(result.metrics.turn_context_tokens > 0);
});

test("changing per-turn state keeps system and earlier history byte-identical across turns", () => {
  const turnOne = assemble("World: idle", "Recall: A", [{ role: "user", content: "q1" }]);
  const turnTwo = assemble("World: dag 7 waiting_human at 10:42", "Recall: B", [
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "q2" },
  ]);
  assert.equal(turnTwo.system, turnOne.system);
  // Turn one's cacheable prefix is system + everything before its turn context.
  assert.deepEqual(turnTwo.history[0], turnOne.history[1]);
  assert.equal((turnTwo.history[2] as { origin?: string }).origin, "control_plane");
});

test("the legacy layout keeps every segment in the system block", () => {
  const result = assemble("World: idle", "Recall: A", [{ role: "user", content: "q" }], "legacy");
  assert.equal(result.layout, "legacy");
  assert.match(result.system, /World: idle/u);
  assert.match(result.system, /Recall: A/u);
  assert.equal(result.turn_context, null);
  assert.deepEqual(result.history, [{ role: "user", content: "q" }]);
});

test("turn context is appended when no real user message is present", () => {
  const result = assemble("World: resume", "", [{ role: "assistant", content: "partial" }]);
  assert.equal(result.history.length, 2);
  assert.equal((result.history[1] as { origin?: string }).origin, "control_plane");
});

test("Anthropic requests carry a system breakpoint and a rolling final-message breakpoint", () => {
  const parts = anthropicCachedRequestParts("stable system", [
    { role: "user", content: "hello" },
    { role: "assistant", content: [{ type: "text", text: "" }, { type: "tool_use", id: "t1", name: "x", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "{}" }] },
  ]);
  assert.deepEqual(parts.system, [{ type: "text", text: "stable system", cache_control: { type: "ephemeral" } }]);
  assert.equal(parts.messages[0]!.content, "hello", "earlier messages are untouched");
  assert.deepEqual((parts.messages[2]!.content as Array<Record<string, unknown>>)[0]!.cache_control, { type: "ephemeral" });
  const stringLast = anthropicCachedRequestParts("s", [{ role: "user", content: "only" }]);
  assert.deepEqual(stringLast.messages[0]!.content, [{ type: "text", text: "only", cache_control: { type: "ephemeral" } }]);
  const breakpoints = JSON.stringify(parts).split("cache_control").length - 1;
  assert.ok(breakpoints <= 4, "Anthropic allows at most four breakpoints");
});

test("Anthropic prompt caching defaults on only for the official endpoint", () => {
  const base = { provider: "anthropic-compatible", base_url: "https://api.deepseek.com/anthropic", metadata: {} };
  assert.equal(anthropicPromptCacheEnabled(base), false);
  assert.equal(anthropicPromptCacheEnabled({ ...base, provider: "anthropic" }), true);
  assert.equal(anthropicPromptCacheEnabled({ ...base, base_url: "https://api.anthropic.com" }), true);
  assert.equal(anthropicPromptCacheEnabled({ ...base, metadata: { prompt_cache: true } }), true);
  assert.equal(anthropicPromptCacheEnabled({ ...base, provider: "anthropic", metadata: { prompt_cache: false } }), false);
});
