import type { ConversationProviderEvidence } from "./conversation-provider.js";
import type { LongTaskRuntimeState, SessionRecord } from "./types.js";
import { activeLongTaskElapsedMs } from "./long-task-budget-clock.js";
import { nowIso } from "./utils.js";

function positiveInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  return typeof value === "number" && Number.isInteger(value)
    ? Math.max(minimum, Math.min(maximum, value))
    : fallback;
}

export function buildLongTaskRuntimeState(
  session: SessionRecord,
  checkpoint: import("./types.js").TaskCheckpointRecord,
  providerTurn?: {
    evidence: ConversationProviderEvidence | null | undefined;
    messageId: string;
  },
): LongTaskRuntimeState {
  const configured = session.metadata?.long_task_budget;
  const budget = configured && typeof configured === "object" && !Array.isArray(configured)
    ? configured as Record<string, unknown>
    : {};
  const prior = checkpoint.long_task_runtime;
  const startedAt = prior?.started_at || checkpoint.created_at;
  let inputTokens = prior?.cumulative_input_tokens || 0;
  let reportedInputTokens = prior?.cumulative_reported_input_tokens || 0;
  let estimatedInputTokens = prior?.cumulative_estimated_input_tokens || 0;
  let outputTokens = prior?.cumulative_output_tokens || 0;
  let outputTokenAccounting = prior?.output_token_accounting || "unavailable";
  let totalTokens = Math.max(prior?.cumulative_total_tokens || 0, inputTokens + outputTokens);
  let costStatus = prior?.cost_status || "unavailable";
  const costs = { ...(prior?.cumulative_costs || {}) };
  let cacheReadTokens = prior?.cumulative_cache_read_tokens ?? null;
  let cacheWriteTokens = prior?.cumulative_cache_write_tokens ?? null;
  let reasoningTokens = prior?.cumulative_reasoning_tokens ?? null;
  let toolRounds = prior?.cumulative_tool_rounds || 0;
  let compactionCount = prior?.max_compaction_count || 0;
  let lastAccountedMessageId = prior?.last_accounted_provider_message_id || null;
  const accountedAttemptIds = new Set(prior?.accounted_provider_attempt_ids || []);
  const attemptId = providerTurn?.evidence?.provider_attempt_id;
  if (
    providerTurn?.evidence &&
    providerTurn.messageId &&
    providerTurn.messageId !== lastAccountedMessageId &&
    (!attemptId || !accountedAttemptIds.has(attemptId))
  ) {
    const usage = providerTurn.evidence.usage;
    const rawInput = Number(usage?.input_tokens || 0);
    const reportedInput = Number(usage?.input_tokens_reported || 0);
    const estimatedInput = Number(usage?.input_tokens_estimated || 0);
    const selectedInput = reportedInput + estimatedInput > 0 ? reportedInput + estimatedInput : rawInput;
    const output = Number(usage?.output_tokens || 0);
    const currentOutputAccounting = usage.output_token_accounting || "unavailable";
    outputTokenAccounting = !outputTokens && !lastAccountedMessageId ? currentOutputAccounting
      : outputTokenAccounting === currentOutputAccounting ? currentOutputAccounting : "mixed";
    const addUsage = (previous: number | null, current: number | null | undefined) =>
      typeof current === "number" && Number.isFinite(current) && current >= 0 && (previous !== null || !lastAccountedMessageId)
        ? (previous ?? 0) + current : null;
    cacheReadTokens = addUsage(cacheReadTokens, usage.cache_read_tokens);
    cacheWriteTokens = addUsage(cacheWriteTokens, usage.cache_write_tokens);
    reasoningTokens = addUsage(reasoningTokens, usage.reasoning_tokens);
    if (Number.isFinite(selectedInput) && selectedInput > 0) {
      inputTokens += selectedInput;
      totalTokens += selectedInput;
    }
    if (Number.isFinite(reportedInput) && reportedInput > 0) reportedInputTokens += reportedInput;
    if (Number.isFinite(estimatedInput) && estimatedInput > 0) estimatedInputTokens += estimatedInput;
    if (Number.isFinite(output) && output > 0) {
      outputTokens += output;
      totalTokens += output;
    }
    if (Object.keys(costs).length) costStatus = "partial";
    toolRounds += Math.max(0, providerTurn.evidence.tool_rounds || 0);
    compactionCount = Math.max(compactionCount, providerTurn.evidence.compaction_count || 0);
    lastAccountedMessageId = providerTurn.messageId;
    if (attemptId) accountedAttemptIds.add(attemptId);
  }
  const maxWallTimeMs = positiveInteger(budget.max_wall_time_ms, 2 * 60 * 60 * 1_000, 60_000, 24 * 60 * 60 * 1_000);
  const maxTurnAttempts = positiveInteger(budget.max_turn_attempts, 12, 1, 64);
  const maxTotalTokens = positiveInteger(budget.max_total_tokens, 4_000_000, 16_384, 32_000_000);
  const elapsedMs = activeLongTaskElapsedMs(checkpoint);
  const turnAttempts = Math.max(prior?.turn_attempts || 0, checkpoint.resume_attempts + 1);
  const inputTokenAccounting = estimatedInputTokens > 0
    ? reportedInputTokens > 0 ? "mixed" as const : "estimated" as const
    : reportedInputTokens > 0 ? "reported" as const : "unavailable" as const;
  const exhaustedReason = elapsedMs >= maxWallTimeMs
    ? "wall_time" as const
    : turnAttempts >= maxTurnAttempts
      ? "turn_attempts" as const
      : totalTokens >= maxTotalTokens
        ? "total_tokens" as const
        : null;
  return {
    schema_version: 1,
    started_at: startedAt,
    updated_at: nowIso(),
    elapsed_ms: elapsedMs,
    turn_attempts: turnAttempts,
    resume_attempts: checkpoint.resume_attempts,
    cumulative_input_tokens: inputTokens,
    cumulative_reported_input_tokens: reportedInputTokens,
    cumulative_estimated_input_tokens: estimatedInputTokens,
    input_token_accounting: inputTokenAccounting,
    cumulative_output_tokens: outputTokens,
    output_token_accounting: outputTokenAccounting,
    cumulative_cache_read_tokens: cacheReadTokens,
    cumulative_cache_write_tokens: cacheWriteTokens,
    cumulative_reasoning_tokens: reasoningTokens,
    cumulative_total_tokens: totalTokens,
    cumulative_tool_rounds: toolRounds,
    max_compaction_count: compactionCount,
    last_accounted_provider_message_id: lastAccountedMessageId,
    accounted_provider_attempt_ids: [...accountedAttemptIds],
    max_wall_time_ms: maxWallTimeMs,
    max_turn_attempts: maxTurnAttempts,
    max_total_tokens: maxTotalTokens,
    cost_status: costStatus,
    cumulative_costs: costs,
    exhausted: exhaustedReason !== null,
    exhausted_reason: exhaustedReason,
  };
}
