import type { ConversationFinishReason } from "./conversation-provider.js";
import type { ProviderRoundResult } from "./conversation-provider-wire.js";

function sumUsage(current: number | null, next: number | null): number | null {
  if (current === null && next === null) return null;
  return (current || 0) + (next || 0);
}

interface ProviderRoundAccountingState {
  responseModel: string | null;
  inputTokens: number | null;
  reportedInputTokens: number;
  estimatedInputTokens: number;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  finishReason: ConversationFinishReason;
  providerCompatibilityRetries: number;
  reasoningOutputCharacters: number;
  finalReasoningContent: string;
  malformedSseFrames: number;
  budgetConsumedTokens: number;
  lastReportedInputTokens: number | null;
  activeContextTokens: number | null;
}

/** Apply provider-round accounting identically for streaming and non-streaming turns. */
function applyProviderRoundAccounting(
  state: ProviderRoundAccountingState,
  round: ProviderRoundResult,
  estimatedPressure: number,
  estimateTokens: (value: string) => number,
): void {
  const estimatedOutput = estimateTokens(round.text + (round.reasoningContent || "") +
    (round.toolCalls.length ? JSON.stringify(round.toolCalls) : ""));
  state.budgetConsumedTokens += (round.inputTokens ?? estimatedPressure) + (round.outputTokens ?? estimatedOutput);
  state.responseModel = round.responseModel || state.responseModel;
  state.providerCompatibilityRetries += round.compatibilityRetries || 0;
  state.reasoningOutputCharacters += round.reasoningOutputCharacters || 0;
  if (round.reasoningContent) state.finalReasoningContent = round.reasoningContent;
  state.malformedSseFrames += round.malformedSseFrames || 0;
  state.inputTokens = sumUsage(state.inputTokens, round.inputTokens);
  if (typeof round.inputTokens === "number" && round.inputTokens > 0) {
    state.reportedInputTokens += round.inputTokens;
    state.estimatedInputTokens = Math.max(0, state.estimatedInputTokens - estimatedPressure);
    state.activeContextTokens = round.inputTokens;
  }
  state.outputTokens = sumUsage(state.outputTokens, round.outputTokens);
  state.cacheReadTokens = sumUsage(state.cacheReadTokens, round.cacheReadTokens ?? null);
  state.cacheWriteTokens = sumUsage(state.cacheWriteTokens, round.cacheWriteTokens ?? null);
  state.reasoningTokens = sumUsage(state.reasoningTokens, round.reasoningTokens ?? null);
  state.lastReportedInputTokens = round.inputTokens;
  state.finishReason = round.finishReason;
}

export function providerRoundAccounting(
  state: ProviderRoundAccountingState,
  round: ProviderRoundResult,
  estimatedPressure: number,
  estimateTokens: (value: string) => number,
): ProviderRoundAccountingState {
  applyProviderRoundAccounting(state, round, estimatedPressure, estimateTokens);
  return state;
}

