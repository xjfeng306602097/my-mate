import assert from "node:assert/strict";
import test from "node:test";
import {
  buildConversationUsageModel,
  buildConversationTimingModel,
  conversationMessageUsage,
  formatTokenCount,
} from "../src/conversation-usage-model.js";

test("latest turn timing separates measured model/tool work from authorization and unknown history", () => {
  const detail = { wait_state: { state: "waiting", category: "workspace_authorization" }, messages: [
    { role: "orchestrator", content: { response_source: "provider", provider_elapsed_ms: 99999 } },
    { role: "orchestrator", content: { response_source: "provider", provider_elapsed_ms: 720,
      first_visible_output_ms: 120, context_preparation_ms: 10, provider_compatibility_retries: 1,
      round_timings: [{ completed_ms: 200, tool_execution_ms: 300, preparation_ms: 20 },
        { completed_ms: 100, tool_execution_ms: 0, preparation_ms: 15 }] } },
  ] };
  assert.deepEqual(buildConversationTimingModel(detail), { scope: "latest_provider_turn", modelAndNetworkMs: 300,
    toolsMs: 300, preparationMs: 45, firstVisibleMs: 120, elapsedMs: 720, technicalRetries: 1,
    waitingCategory: "workspace_authorization" });
  assert.equal(buildConversationTimingModel({}).modelAndNetworkMs, null);
  assert.equal(buildConversationTimingModel({}).technicalRetries, null);
});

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

test("estimated Worker output never looks fully reported when input has a real receipt", () => {
  const usage = { input_tokens: 50, output_tokens: 7, input_token_accounting: "reported", output_token_accounting: "estimated" };
  assert.equal(conversationMessageUsage({ role: "orchestrator", content: { response_source: "provider", usage } }).accounting, "mixed");
  const model = buildConversationUsageModel({ task_checkpoint_session_aggregate: {
    cumulative_input_tokens: 50, cumulative_output_tokens: 7, cumulative_total_tokens: 57,
    input_token_accounting: "reported", output_token_accounting: "estimated",
  } });
  assert.equal(model.accounting, "mixed");
  assert.equal(model.main.totalTokens, 57);
});

test("Token formatting stays compact", () => {
  assert.equal(formatTokenCount(999), "999");
  assert.equal(formatTokenCount(12_340), "12.3K");
  assert.equal(formatTokenCount(2_345_678), "2.35M");
});

test("Unavailable runtime usage does not render initialized zeroes as consumption", () => {
  const model = buildConversationUsageModel({
    messages: [],
    task_checkpoint_session_aggregate: {
      cumulative_input_tokens: 0,
      cumulative_output_tokens: 0,
      cumulative_total_tokens: 0,
      input_token_accounting: "unavailable",
      turn_attempts: 1,
    },
  });
  assert.equal(model.main.inputTokens, null);
  assert.equal(model.main.outputTokens, null);
  assert.equal(model.main.totalTokens, null);
  assert.equal(model.combinedTotalTokens, null);
  assert.equal(model.accounting, "unavailable");
});

test("Partial runtime usage remains visible even when input accounting is unavailable", () => {
  const model = buildConversationUsageModel({
    task_checkpoint: {
      long_task_runtime: {
        cumulative_input_tokens: 0,
        cumulative_output_tokens: 32,
        cumulative_total_tokens: 32,
        input_token_accounting: "unavailable",
        turn_attempts: 1,
      },
    },
  });
  assert.equal(model.main.totalTokens, 32);
  assert.equal(model.combinedTotalTokens, 32);
});

test("replayed provider attempts count once without merging distinct attempts", () => {
  const message = (messageId, attemptId, usage) => ({ message_id: messageId, role: "orchestrator",
    content: { response_source: "provider", provider_attempt_id: attemptId, usage } });
  const messages = [
    message("partial", "attempt-one", { input_tokens: 100 }),
    message("completed", "attempt-one", { input_tokens: 100, output_tokens: 20 }),
    message("second", "attempt-two", { input_tokens: 100, output_tokens: 20 }),
    message("delayed-replay", "attempt-one", { input_tokens: 100 }),
  ];
  const model = buildConversationUsageModel({ messages });
  assert.equal(model.main.inputTokens, 200);
  assert.equal(model.main.outputTokens, 40);
  assert.equal(model.main.totalTokens, 240);
  assert.equal(model.main.turns, 2);
  assert.equal(messages.length, 4);
});

test("legacy message identities deduplicate replay without deduplicating identical new turns", () => {
  const first = { message_id: "first", role: "orchestrator", content: { response_source: "provider", usage: { input_tokens: 100, output_tokens: 20 } } };
  const second = { ...first, message_id: "second" };
  const model = buildConversationUsageModel({ messages: [first, second, structuredClone(first)] });
  assert.equal(model.main.totalTokens, 240);
  assert.equal(model.main.turns, 2);
  assert.equal(buildConversationUsageModel({ messages: [{ ...first, message_id: undefined }, { ...first, message_id: undefined }] }).main.totalTokens, 240);
});

test("missing usage does not disappear behind a reported accounting badge", () => {
  const model = buildConversationUsageModel({ messages: [
    { role: "orchestrator", content: { response_source: "provider", usage: { input_tokens: 100, output_tokens: 20 } } },
    { role: "orchestrator", content: { response_source: "provider" } },
  ] });
  assert.equal(model.main.totalTokens, 120);
  assert.equal(model.accounting, "mixed");
  assert.equal(model.main.turns, 2);
});

test("mixed initialized runtime zeroes stay unknown while reported zero usage stays known", () => {
  const runtime = { cumulative_input_tokens: 0, cumulative_output_tokens: 0, cumulative_total_tokens: 0, input_token_accounting: "mixed", turn_attempts: 2 };
  const unknown = buildConversationUsageModel({ task_checkpoint_session_aggregate: runtime });
  assert.equal(unknown.main.totalTokens, null);
  assert.equal(unknown.combinedTotalTokens, null);
  const measured = buildConversationUsageModel({ task_checkpoint_session_aggregate: { ...runtime, input_token_accounting: "reported" } });
  assert.equal(measured.main.totalTokens, 0);
});

test("DAG aggregation is not subtracted from Main usage without overlapping receipt evidence", () => {
  const model = buildConversationUsageModel({ task_checkpoint_session_aggregate: {
    cumulative_input_tokens: 100, cumulative_output_tokens: 20, cumulative_total_tokens: 120, input_token_accounting: "reported",
  }, agent_dag: { budget_usage: { tokens: 80, node_tokens: 30, aggregation_tokens: 50 } } });
  assert.equal(model.main.totalTokens, 120);
  assert.equal(model.dag.aggregationTokens, 50);
  assert.equal(model.combinedTotalTokens, 200);
});
