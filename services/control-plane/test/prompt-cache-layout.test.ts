import assert from "node:assert/strict";
import test from "node:test";
import { DefaultContextEngine, TURN_CONTEXT_HEADER, TURN_DIRECTIVE_HEADER, pinTurnContext, restoreTurnContext, type ContextWorkingSetMessage } from "../src/context-engine.js";
import { anthropicCachedRequestParts, anthropicPromptCacheEnabled } from "../src/conversation-provider-wire.js";
import type { SessionRecord } from "../src/types.js";
import { TURN_MEMORY_HEADER } from "../src/context-turn-header.js";
import { nextTurnContextLog, readTurnContextLog } from "../src/context-turn-log.js";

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
  assert.equal(result.history.length, 5);
  assert.deepEqual(result.history.slice(0, 2), history.slice(0, 2));
  const context = result.history[2] as { role: string; origin?: string; content: string };
  assert.equal(context.role, "user");
  assert.equal(context.origin, "control_plane");
  assert.ok(context.content.startsWith(TURN_CONTEXT_HEADER));
  assert.match(context.content, /World: dag running/u);
  assert.doesNotMatch(context.content, /Recall:/u);
  assert.ok(result.history[3]!.content.startsWith(TURN_MEMORY_HEADER));
  assert.match(result.history[3]!.content, /Recall: prefers tabs/u);
  assert.deepEqual(result.history[4], history[2]);
  assert.doesNotMatch(JSON.stringify(nextTurnContextLog(result.history)), /Recall:|recalled detail/u);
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
  assert.deepEqual(turnTwo.history[0], turnOne.history[2]);
  assert.equal((turnTwo.history[2] as { origin?: string }).origin, "control_plane");
});

test("legacy mixed context logs are discarded and current memory survives compaction only within its turn", () => {
  assert.deepEqual(readTurnContextLog({ turn_context_log: [{ anchor: "old", content: "private old recall" }] }), []);
  const result = assemble("World: current", "Recall: private current", [u("old"), a("answer"), u("latest")]);
  const { history, pinned } = pinTurnContext(result.history);
  const restored = restoreTurnContext([history.at(-1)!], pinned);
  assert.match(restored.map((message) => message.content).join("\n"), /Recall: private current/u);
  assert.doesNotMatch(JSON.stringify(nextTurnContextLog(restored)), /Recall: private current/u);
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

// ---- append-only turn context ----
type Msg = ContextWorkingSetMessage;
const isBlock = (m: Msg) => (m as { turnContext?: boolean }).turnContext === true;

function turnRunner() {
  const live = { session_id: "s2", workspace_id: "default", metadata: {} } as unknown as SessionRecord;
  return (world: string, history: Msg[], layout: "split" | "legacy" = "split") => {
    if (layout === "legacy") process.env.MY_MATE_PROMPT_CACHE_LAYOUT = "legacy"; else delete process.env.MY_MATE_PROMPT_CACHE_LAYOUT;
    try {
      const engine = new DefaultContextEngine();
      const result = engine.assemble({
        session: live, messages: [],
        segments: [
          { id: "base_system", content: "sys", priority: 100, required: true },
          { id: "world_state", content: world, priority: 80, required: true, placement: "turn" },
        ],
        maxInputTokens: 100_000, reservedTokens: 0, estimateTokens, selectHistory: () => history, truncate: (v) => v, textOf: () => "",
      });
      engine.afterTurn(live, result);
      return result.history;
    } finally { delete process.env.MY_MATE_PROMPT_CACHE_LAYOUT; }
  };
}

const u = (content: string): Msg => ({ role: "user", content });
const a = (content: string): Msg => ({ role: "assistant", content });

test("stable turn context: each request strictly extends the previous and holds one block", () => {
  const run = turnRunner();
  const r1 = run("W", [u("q1")]);
  const r2 = run("W", [u("q1"), a("a1"), u("q2")]);
  const r3 = run("W", [u("q1"), a("a1"), u("q2"), a("a2"), u("q3")]);
  for (const [prev, next] of [[r1, r2], [r2, r3]] as const) assert.deepEqual(next.slice(0, prev.length), prev);
  for (const r of [r1, r2, r3]) assert.equal(r.filter(isBlock).length, 1);
  assert.equal(r3.length, 6);
});

test("changed turn context appends a new block and keeps earlier bytes", () => {
  const run = turnRunner();
  const r1 = run("W1", [u("q1")]);
  const r2 = run("W2", [u("q1"), a("a1"), u("q2")]);
  assert.deepEqual(r2.slice(0, r1.length), r1);
  assert.equal(r2.filter(isBlock).length, 2);
  assert.match((r2[3] as { content: string }).content, /W2/u);
  const r3 = run("W2", [u("q1"), a("a1"), u("q2"), a("a2"), u("q3")]);
  assert.deepEqual(r3.slice(0, r2.length), r2);
  assert.equal(r3.filter(isBlock).length, 2);
});

test("repeated identical user messages keep distinct anchors", () => {
  const run = turnRunner();
  run("W1", [u("继续")]);
  const r2 = run("W2", [u("继续"), a("a"), u("继续")]);
  const r3 = run("W2", [u("继续"), a("a"), u("继续"), a("b"), u("继续")]);
  assert.equal(r2.filter(isBlock).length, 2);
  assert.deepEqual(r3.slice(0, r2.length), r2);
  assert.equal(r3.filter(isBlock).length, 2);
});

test("pruned anchors are dropped after compaction removes their message", () => {
  const run = turnRunner();
  run("W1", [u("old")]);
  const r2 = run("W2", [u("new")]);
  assert.equal(r2.filter(isBlock).length, 1);
  assert.match((r2[0] as { content: string }).content, /W2/u);
});

test("pin/restore handles multiple turn-context blocks", () => {
  const run = turnRunner();
  run("W1", [u("q1")]);
  const full = run("W2", [u("q1"), a("a1"), u("q2")]);
  const { history, pinned } = pinTurnContext(full);
  assert.equal(history.filter(isBlock).length, 0);
  assert.match((pinned as { content: string }).content, /W1[\s\S]*W2/u);
  assert.deepEqual(restoreTurnContext(history, pinned), full);
  const compacted = [history[2]!];
  const restored = restoreTurnContext(compacted, pinned);
  assert.equal(restored.length, 2);
  assert.ok(isBlock(restored[0]!));
});

test("legacy layout writes no turn-context log and inserts no blocks", () => {
  const run = turnRunner();
  const h = run("W", [u("q")], "legacy");
  assert.deepEqual(h, [u("q")]);
});

// ---- ephemeral turn directives ----
const isDirectiveBlock = (m: Msg) => isBlock(m) && (m as { content: string }).content.startsWith(TURN_DIRECTIVE_HEADER);

function directiveRunner() {
  const live = { session_id: "s3", workspace_id: "default", metadata: {} } as unknown as SessionRecord;
  return (world: string, contract: string | null, history: Msg[], layout: "split" | "legacy" = "split") => {
    if (layout === "legacy") process.env.MY_MATE_PROMPT_CACHE_LAYOUT = "legacy"; else delete process.env.MY_MATE_PROMPT_CACHE_LAYOUT;
    try {
      const engine = new DefaultContextEngine();
      const result = engine.assemble({
        session: live, messages: [],
        segments: [
          { id: "base_system", content: "sys", priority: 100, required: true },
          { id: "world_state", content: world, priority: 80, required: true, placement: "turn" },
          { id: "response_contract", content: contract, priority: 99, required: true, placement: "turn" },
        ],
        maxInputTokens: 100_000, reservedTokens: 0, estimateTokens, selectHistory: () => history, truncate: (v) => v, textOf: () => "",
      });
      engine.afterTurn(live, result);
      return result;
    } finally { delete process.env.MY_MATE_PROMPT_CACHE_LAYOUT; }
  };
}

test("directives form an ephemeral block after the latest user message", () => {
  const r1 = directiveRunner()("W", "Target language: French", [u("q1")]).history;
  assert.equal(r1.length, 3);
  assert.ok(isBlock(r1[0]!) && !isDirectiveBlock(r1[0]!));
  assert.doesNotMatch((r1[0] as { content: string }).content, /Target language/u);
  assert.deepEqual(r1[1], u("q1"));
  assert.ok(isDirectiveBlock(r1[2]!));
  assert.match((r1[2] as { content: string }).content, /Target language: French/u);
});

test("directives are not retained, and state stays append-only with an unchanged prefix", () => {
  const run = directiveRunner();
  const r1 = run("W", "Target language: French", [u("q1")]).history;
  const r2 = run("W", "Reply briefly", [u("q1"), a("a1"), u("q2")]).history;
  const serialized = JSON.stringify(r2);
  assert.doesNotMatch(serialized, /Target language/u);
  assert.equal(r2.filter(isDirectiveBlock).length, 1);
  assert.equal(r2.filter(isBlock).length, 2);
  assert.equal(isDirectiveBlock(r2[r2.length - 1]!), true);
  assert.equal(r2.length, 5);
  // Previous request up to and including its user message is a prefix of the next.
  assert.deepEqual(r2.slice(0, 2), r1.slice(0, 2));
  const r3 = run("W2", null, [u("q1"), a("a1"), u("q2"), a("a2"), u("q3")]).history;
  assert.equal(r3.filter(isDirectiveBlock).length, 0);
  assert.equal(r3.filter(isBlock).length, 2);
  assert.deepEqual(r3.slice(0, 3), r2.slice(0, 3));
});

test("pin/restore keeps state anchors and puts the directive after the latest user message", () => {
  const run = directiveRunner();
  run("W1", "C0", [u("q1")]);
  const full = run("W2", "C1", [u("q1"), a("a1"), u("q2")]).history;
  const { history, pinned } = pinTurnContext(full);
  assert.equal(history.filter(isBlock).length, 0);
  assert.match((pinned as { content: string }).content, /W1[\s\S]*W2[\s\S]*C1/u);
  assert.deepEqual(restoreTurnContext(history, pinned), full);
  const loop = [...full, a("tool round")];
  const pin2 = pinTurnContext(loop);
  assert.deepEqual(restoreTurnContext(pin2.history, pin2.pinned), loop);
  const restored = restoreTurnContext([a("summary"), u("q2"), a("tool round")], pin2.pinned);
  assert.equal(restored.length, 5);
  assert.equal(isBlock(restored[1]!) && !isDirectiveBlock(restored[1]!), true);
  assert.equal(restored[2]!.content, "q2");
  assert.equal(isDirectiveBlock(restored[3]!), true);
  assert.equal(restored[restored.length - 1]!.content, "tool round");
});

test("the legacy layout keeps directives in the system block", () => {
  const result = directiveRunner()("W", "Target language: French", [u("q")], "legacy");
  assert.match(result.system, /Target language: French/u);
  assert.deepEqual(result.history, [u("q")]);
});
