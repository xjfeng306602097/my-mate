function knownNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function addKnown(values) {
  const known = values.filter((value) => value !== null);
  return known.length ? known.reduce((total, value) => total + value, 0) : null;
}

export function normalizeConversationUsage(value = {}) {
  const inputTokens = knownNumber(value?.input_tokens);
  const outputTokens = knownNumber(value?.output_tokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens: knownNumber(value?.total_tokens) ?? addKnown([inputTokens, outputTokens]),
    cacheReadTokens: knownNumber(value?.cache_read_tokens),
    cacheWriteTokens: knownNumber(value?.cache_write_tokens),
    reasoningTokens: knownNumber(value?.reasoning_tokens),
    accounting: ["reported", "estimated", "mixed", "unavailable"].includes(value?.input_token_accounting)
      ? value.input_token_accounting
      : inputTokens !== null || outputTokens !== null ? "reported" : "unavailable",
  };
}

export function conversationMessageUsage(message) {
  if (message?.role !== "orchestrator" || message?.content?.response_source !== "provider") return null;
  return normalizeConversationUsage(message.content.usage || {});
}

export function aggregateConversationMessageUsage(messages = []) {
  const usages = messages.map(conversationMessageUsage).filter(Boolean);
  const accounting = new Set(usages.map((usage) => usage.accounting).filter((value) => value !== "unavailable"));
  return {
    inputTokens: addKnown(usages.map((usage) => usage.inputTokens)),
    outputTokens: addKnown(usages.map((usage) => usage.outputTokens)),
    totalTokens: addKnown(usages.map((usage) => usage.totalTokens)),
    accounting: accounting.size > 1 ? "mixed" : [...accounting][0] || "unavailable",
    turns: usages.length,
  };
}

export function buildConversationUsageModel(detail = {}, maxInputTokens = null) {
  const messageUsage = aggregateConversationMessageUsage(detail.messages || []);
  const runtime = detail.task_checkpoint_session_aggregate || detail.task_checkpoint?.long_task_runtime || null;
  const main = runtime ? {
    inputTokens: knownNumber(runtime.cumulative_input_tokens),
    outputTokens: knownNumber(runtime.cumulative_output_tokens),
    totalTokens: knownNumber(runtime.cumulative_total_tokens),
    accounting: runtime.input_token_accounting || "unavailable",
    turns: knownNumber(runtime.turn_attempts),
  } : messageUsage;
  const dagTotal = knownNumber(detail.agent_dag?.budget_usage?.tokens);
  const providerState = detail.task_checkpoint?.provider_state || {};
  const latestProviderMessage = [...(detail.messages || [])].reverse().find(
    (message) => message.role === "orchestrator" && message.content?.response_source === "provider",
  );
  const activeContextTokens = knownNumber(latestProviderMessage?.content?.active_context_tokens) ??
    knownNumber(providerState.active_context_tokens);
  const contextLimit = knownNumber(maxInputTokens);
  return {
    main,
    dag: { totalTokens: dagTotal },
    combinedTotalTokens: addKnown([main.totalTokens, dagTotal]),
    activeContextTokens,
    contextLimit,
    contextPercent: activeContextTokens !== null && contextLimit
      ? Math.min(100, Math.round((activeContextTokens / contextLimit) * 100))
      : null,
    compactionCount: knownNumber(detail.task_checkpoint_session_aggregate?.compaction_count) ??
      knownNumber(providerState.compaction_count) ?? 0,
    accounting: main.accounting || "unavailable",
  };
}

export function formatTokenCount(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "-";
  const number = Number(value);
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(number >= 10_000_000 ? 1 : 2)}M`;
  if (number >= 1_000) return `${(number / 1_000).toFixed(number >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(number));
}
