import assert from "node:assert/strict";
import test from "node:test";
import {
  buildConversationUsageModel,
  conversationMessageUsage,
  formatTokenCount,
} from "../src/conversation-usage-model.js";

test("Conversation usage separates main Session and Agent DAG tokens", () => {
  const model = buildConversationUsageModel({
    messages: [{ role: "orchestrator", content: { response_source: "provider", usage: { input_tokens: 100, output_tokens: 25 } } }],
    task_checkpoint_session_aggregate: {
      cumulative_input_tokens: 1_000,
      cumulative_output_tokens: 200,
      cumulative_total_tokens: 1_200,
      input_token_accounting: "reported",
      turn_attempts: 2,
      compaction_count: 1,
    },
    task_checkpoint: { provider_state: { active_context_tokens: 400, compaction_count: 1 } },
    agent_dag: { budget_usage: { tokens: 800 } },
  }, 2_000);
  assert.equal(model.main.inputTokens, 1_000);
  assert.equal(model.main.outputTokens, 200);
  assert.equal(model.dag.totalTokens, 800);
  assert.equal(model.combinedTotalTokens, 2_000);
  assert.equal(model.contextPercent, 20);
});

test("Per-message usage is unavailable for user and fallback messages", () => {
  assert.equal(conversationMessageUsage({ role: "user", content: { usage: { input_tokens: 2 } } }), null);
  assert.equal(conversationMessageUsage({ role: "orchestrator", content: { response_source: "deterministic_fallback" } }), null);
});

test("Token formatting stays compact", () => {
  assert.equal(formatTokenCount(999), "999");
  assert.equal(formatTokenCount(12_340), "12.3K");
  assert.equal(formatTokenCount(2_345_678), "2.35M");
});
