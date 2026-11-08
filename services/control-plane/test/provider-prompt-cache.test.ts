import assert from "node:assert/strict";
import test from "node:test";
import { pinTurnContext, restoreTurnContext, withTurnContext } from "../src/context-engine.js";
import {
  openAiChatCachedTokens,
  openAiPromptCacheKey,
  orderedProviderToolDefinitions,
  readOpenAiText,
} from "../src/conversation-provider-wire.js";
import { resetTestRoot } from "./helpers.js";

test("cached prompt tokens are read from OpenAI, DeepSeek and Kimi usage shapes", () => {
  assert.equal(openAiChatCachedTokens({ prompt_tokens: 2000, prompt_tokens_details: { cached_tokens: 1536 } }), 1536);
  assert.equal(openAiChatCachedTokens({ prompt_tokens: 2000, prompt_cache_hit_tokens: 1920, prompt_cache_miss_tokens: 80 }), 1920);
  assert.equal(openAiChatCachedTokens({ prompt_tokens: 2000, cached_tokens: 1024 }), 1024);
  assert.equal(openAiChatCachedTokens({ prompt_tokens: 2000, prompt_cache_hit_tokens: 0 }), 0, "a real zero is a measurement, not missing");
  assert.equal(openAiChatCachedTokens({ prompt_tokens: 2000 }), null);
  const deepseek = readOpenAiText({
    model: "deepseek-chat",
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 5000, completion_tokens: 10, prompt_cache_hit_tokens: 4864, prompt_cache_miss_tokens: 136 },
  });
  assert.equal(deepseek.cacheReadTokens, 4864);
});

test("OpenAI prompt_cache_key is stable per session and limited to the official endpoint", () => {
  const official = { provider: "openai-compatible", base_url: "https://api.openai.com/v1", metadata: {} };
  const key = openAiPromptCacheKey(official, "sess_1");
  assert.match(String(key), /^my-mate-[0-9a-f]{32}$/u);
  assert.equal(openAiPromptCacheKey(official, "sess_1"), key);
  assert.notEqual(openAiPromptCacheKey(official, "sess_2"), key);
  assert.equal(String(key).includes("sess_1"), false, "the raw session id is not sent");
  assert.equal(openAiPromptCacheKey({ ...official, base_url: "https://api.deepseek.com" }, "sess_1"), undefined);
  assert.equal(openAiPromptCacheKey({ ...official, base_url: "https://gateway.example", metadata: { prompt_cache: true } }, "sess_1"), key);
  assert.equal(openAiPromptCacheKey({ ...official, metadata: { prompt_cache: false } }, "sess_1"), undefined);
  assert.equal(openAiPromptCacheKey(official, "  "), undefined);
});

test("discovered tools are appended so the previous tool list stays a cacheable prefix", () => {
  resetTestRoot();
  const base = ["workspace_search", "system_clock_read", "workspace_list"];
  const before = orderedProviderToolDefinitions("default", base).map(tool => tool.name);
  const after = orderedProviderToolDefinitions("default", [...base, "workspace_status"]).map(tool => tool.name);
  assert.deepEqual(before, base);
  assert.deepEqual(after.slice(0, before.length), before);
  assert.equal(after.at(-1), "workspace_status");
});

test("turn context is pinned out of compaction and restored before the latest user message", () => {
  type Message = { role: string; content: string; origin?: string; turnContext?: true };
  const history: Message[] = withTurnContext<Message>(
    [{ role: "user", content: "q1" }, { role: "assistant", content: "a1" }, { role: "user", content: "q2", origin: "user" }],
    "World: running",
    (content) => ({ role: "user", origin: "control_plane", turnContext: true, content }),
  );
  assert.equal(history[2]!.turnContext, true, "explicit origin=user still counts as the latest real user message");
  const { history: unpinned, pinned } = pinTurnContext(history);
  assert.equal(unpinned.length, 3);
  assert.equal(unpinned.some(message => message.turnContext), false);
  // Compaction may replace the prefix with a summary; the context must come back.
  const compacted: Message[] = [{ role: "user", content: "summary", origin: "context_snapshot" }, unpinned[2]!];
  const restored = restoreTurnContext(compacted, pinned);
  assert.deepEqual(restored.map(message => message.content.slice(0, 7)), ["summary", pinned!.content.slice(0, 7), "q2"]);
  assert.equal(restoreTurnContext(history, pinned), history, "restoring an already-present context is a no-op");
});
