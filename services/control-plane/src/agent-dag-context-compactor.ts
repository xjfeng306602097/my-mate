// Sub-agent context compaction and tool-loop efficiency guards for Agent DAG nodes.
import type { ConversationActionRecord } from "./types.js";

export const DEFAULT_MAX_STATE_INPUT_STRING_CHARS = 2_400;
export const DEFAULT_MAX_STATE_INPUT_ARRAY_ITEMS = 40;
export const DEFAULT_MAX_STATE_INPUT_DEPTH = 6;
export const DEFAULT_MAX_CONSECUTIVE_WEB_FAILURES = 6;

export interface CompactStateInputOptions {
  maxStringChars?: number;
  maxArrayItems?: number;
  maxDepth?: number;
}

/**
 * Deterministically bounds oversized prose fields injected via `node.state_input`
 * while keeping structured identifiers, URLs, numbers, booleans, and compact
 * objects intact. Full payloads remain accessible through pinned dependency
 * result reads (`agent_dependency_result_read`).
 */
export function compactStateInputValue(
  value: unknown,
  options: CompactStateInputOptions = {},
  depth = 0,
): unknown {
  const maxStringChars = options.maxStringChars ?? DEFAULT_MAX_STATE_INPUT_STRING_CHARS;
  const maxArrayItems = options.maxArrayItems ?? DEFAULT_MAX_STATE_INPUT_ARRAY_ITEMS;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_STATE_INPUT_DEPTH;
  if (depth >= maxDepth) {
    if (value === null || typeof value !== "object") return value;
    return Array.isArray(value)
      ? `[array:${value.length} truncated at depth ${maxDepth}]`
      : `[object:${Object.keys(value as Record<string, unknown>).length} keys truncated at depth ${maxDepth}]`;
  }
  if (typeof value === "string") {
    if (value.length <= maxStringChars) return value;
    const omitted = value.length - maxStringChars;
    return `${value.slice(0, maxStringChars)}\n...[compacted ${omitted} chars; read full pinned dependency result if exact verbatim tail is required]`;
  }
  if (Array.isArray(value)) {
    const compacted = value.slice(0, maxArrayItems).map((item) => compactStateInputValue(item, options, depth + 1));
    if (value.length > maxArrayItems) {
      compacted.push(`[...${value.length - maxArrayItems} more items omitted]`);
    }
    return compacted;
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key,
      compactStateInputValue(child, options, depth + 1),
    ]),
  );
}

export function compactStateInputMap(
  stateInput: Record<string, unknown>,
  options: CompactStateInputOptions = {},
): Record<string, unknown> {
  if (!Object.keys(stateInput).length) return stateInput;
  return compactStateInputValue(stateInput, options, 0) as Record<string, unknown>;
}

export interface NodeToolLoopEfficiencyReport {
  early_stop_recommended: boolean;
  reason: "consecutive_web_failures" | "high_web_failure_churn" | null;
  consecutive_failures: number;
  web_fetch_total: number;
  web_fetch_failed: number;
  failed_ratio: number;
  guidance: string | null;
}

export function maxConsecutiveWebFailures(): number {
  const configured = Number(process.env.MY_MATE_DAG_MAX_CONSECUTIVE_WEB_FAILURES || DEFAULT_MAX_CONSECUTIVE_WEB_FAILURES);
  return Number.isInteger(configured) && configured >= 2 ? Math.min(30, configured) : DEFAULT_MAX_CONSECUTIVE_WEB_FAILURES;
}

/**
 * Evaluates a node's tool call history to spot unproductive `web_fetch` churn
 * before a sub-agent burns 20+ rounds and hundreds of thousands of input tokens
 * retrying broken, paywalled, or low-value pages.
 */
export function evaluateNodeToolLoopEfficiency(
  actions: readonly Pick<ConversationActionRecord, "tool_name" | "status">[],
  options: { consecutiveWebFailureLimit?: number } = {},
): NodeToolLoopEfficiencyReport {
  const limit = Math.max(2, options.consecutiveWebFailureLimit ?? maxConsecutiveWebFailures());
  let consecutiveWebFailures = 0;
  let maxConsecutive = 0;
  let webFetchTotal = 0;
  let webFetchFailed = 0;

  for (const action of actions) {
    if (action.tool_name !== "web_fetch") continue;
    webFetchTotal += 1;
    if (action.status === "failed") {
      webFetchFailed += 1;
      consecutiveWebFailures += 1;
      if (consecutiveWebFailures > maxConsecutive) maxConsecutive = consecutiveWebFailures;
    } else if (action.status === "succeeded") {
      consecutiveWebFailures = 0;
    }
  }

  const failedRatio = webFetchTotal > 0 ? Number((webFetchFailed / webFetchTotal).toFixed(3)) : 0;
  if (consecutiveWebFailures >= limit) {
    return {
      early_stop_recommended: true,
      reason: "consecutive_web_failures",
      consecutive_failures: consecutiveWebFailures,
      web_fetch_total: webFetchTotal,
      web_fetch_failed: webFetchFailed,
      failed_ratio: failedRatio,
      guidance: `The last ${consecutiveWebFailures} web_fetch calls failed in a row. Stop fetching similar URLs, pivot to a distinct public domain via one concise web_search, or finalize using the verified evidence already collected.`,
    };
  }
  if (webFetchTotal >= limit * 2 && webFetchFailed >= limit + 2 && failedRatio >= 0.65) {
    return {
      early_stop_recommended: true,
      reason: "high_web_failure_churn",
      consecutive_failures: consecutiveWebFailures,
      web_fetch_total: webFetchTotal,
      web_fetch_failed: webFetchFailed,
      failed_ratio: failedRatio,
      guidance: `${webFetchFailed}/${webFetchTotal} web_fetch calls failed (${Math.round(failedRatio * 100)}%). Stop probing failing sources and synthesize from the usable sources already captured.`,
    };
  }
  return {
    early_stop_recommended: false,
    reason: null,
    consecutive_failures: consecutiveWebFailures,
    web_fetch_total: webFetchTotal,
    web_fetch_failed: webFetchFailed,
    failed_ratio: failedRatio,
    guidance: null,
  };
}

export function webResearchEfficiencyPrompt(allowedToolNames: readonly string[]): string {
  const hasWebFetch = allowedToolNames.includes("web_fetch");
  const hasWebSearch = allowedToolNames.includes("web_search");
  if (!hasWebFetch && !hasWebSearch) return "";
  return " Research efficiency: keep searches concise, switch domains immediately after a failed or challenge-blocked fetch instead of probing more URLs on the same host, and finalize as soon as 2-3 authoritative sources cover the required acceptance criteria.";
}
