function knownNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function addKnown(values) {
  const known = values.filter((value) => value !== null);
  return known.length ? known.reduce((total, value) => total + value, 0) : null;
}

function tokenAccounting(input, output) {
  const kinds = new Set([input, output].filter((value) => ["reported", "estimated", "mixed", "unavailable"].includes(value)));
  return kinds.size > 1 ? "mixed" : [...kinds][0] || "unavailable";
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
    accounting: tokenAccounting(["reported", "estimated", "mixed", "unavailable"].includes(value?.input_token_accounting)
      ? value.input_token_accounting : inputTokens !== null || outputTokens !== null ? "reported" : "unavailable", value?.output_token_accounting),
  };
}

export function conversationMessageUsage(message) {
  if (message?.role !== "orchestrator" || message?.content?.response_source !== "provider") return null;
  return normalizeConversationUsage(message.content.usage || {});
}

export function aggregateConversationMessageUsage(messages = []) {
  const receipts = new Map();
  for (const [index, message] of messages.entries()) {
    const usage = conversationMessageUsage(message);
    if (!usage) continue;
    const attemptId = message.content.provider_attempt_id;
    const key = typeof attemptId === "string" && attemptId ? `attempt:${attemptId}`
      : typeof message.message_id === "string" && message.message_id ? `message:${message.message_id}` : index;
    const previous = receipts.get(key);
    if (previous) {
      for (const field of ["inputTokens", "outputTokens", "totalTokens"]) {
        usage[field] = previous[field] === null ? usage[field]
          : usage[field] === null ? previous[field] : Math.max(previous[field], usage[field]);
      }
      const kinds = new Set([previous.accounting, usage.accounting].filter((value) => value !== "unavailable"));
      usage.accounting = kinds.size > 1 ? "mixed" : [...kinds][0] || "unavailable";
      const mergedTotal = addKnown([usage.inputTokens, usage.outputTokens]);
      if (mergedTotal !== null) usage.totalTokens = Math.max(usage.totalTokens ?? 0, mergedTotal);
    }
    receipts.set(key, usage);
  }
  const usages = [...receipts.values()];
  const accounting = new Set(usages.map((usage) => usage.accounting));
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
  const runtimeHasMeasuredTokens = runtime && (
    knownNumber(runtime.cumulative_input_tokens) > 0 ||
    knownNumber(runtime.cumulative_output_tokens) > 0 ||
    knownNumber(runtime.cumulative_total_tokens) > 0
  );
  const main = runtime && (runtimeHasMeasuredTokens || ["reported", "estimated"].includes(runtime.input_token_accounting)) ? {
    inputTokens: knownNumber(runtime.cumulative_input_tokens),
    outputTokens: knownNumber(runtime.cumulative_output_tokens),
    totalTokens: knownNumber(runtime.cumulative_total_tokens),
    accounting: tokenAccounting(runtime.input_token_accounting, runtime.output_token_accounting),
    turns: knownNumber(runtime.turn_attempts),
  } : runtime ? {
    ...messageUsage,
    accounting: runtime.input_token_accounting || messageUsage.accounting || "unavailable",
    turns: knownNumber(runtime.turn_attempts) ?? messageUsage.turns,
  } : messageUsage;
  const dagBudget = detail.agent_dag?.budget_usage || {};
  const dagTotal = knownNumber(dagBudget.tokens);
  const providerState = detail.task_checkpoint?.provider_state || {};
  const latestProviderMessage = [...(detail.messages || [])].reverse().find(
    (message) => message.role === "orchestrator" && message.content?.response_source === "provider",
  );
  const activeContextTokens = knownNumber(latestProviderMessage?.content?.active_context_tokens) ??
    knownNumber(providerState.active_context_tokens);
  const contextLimit = knownNumber(maxInputTokens);
  return {
    timing: buildConversationTimingModel(detail),
    main,
    dag: {
      totalTokens: dagTotal,
      nodeTokens: knownNumber(dagBudget.node_tokens),
      coordinationTokens: knownNumber(dagBudget.coordination_tokens),
      aggregationTokens: knownNumber(dagBudget.aggregation_tokens),
    },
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

export function buildConversationTimingModel(detail = {}) {
  const evidence = [...(detail.messages || [])].reverse().find((message) =>
    message.role === "orchestrator" && message.content?.response_source === "provider")?.content;
  const rounds = evidence?.round_timings || [];
  const sumMeasured = (field) => rounds.length && rounds.every((round) => knownNumber(round[field]) !== null)
    ? rounds.reduce((total, round) => total + knownNumber(round[field]), 0) : null;
  return {
    scope: "latest_provider_turn",
    modelAndNetworkMs: sumMeasured("completed_ms"),
    toolsMs: sumMeasured("tool_execution_ms"),
    preparationMs: addKnown([knownNumber(evidence?.context_preparation_ms), sumMeasured("preparation_ms")]),
    firstVisibleMs: knownNumber(evidence?.first_visible_output_ms),
    elapsedMs: knownNumber(evidence?.provider_elapsed_ms),
    technicalRetries: knownNumber(evidence?.provider_compatibility_retries),
    waitingCategory: detail.wait_state?.state === "waiting" ? detail.wait_state.category : null,
  };
}

export function formatTokenCount(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "-";
  const number = Number(value);
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(number >= 10_000_000 ? 1 : 2)}M`;
  if (number >= 1_000) return `${(number / 1_000).toFixed(number >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(number));
}
