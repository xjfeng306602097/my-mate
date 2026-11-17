import { createHash } from "node:crypto";
import type { ConversationToolCall, ConversationToolResult } from "./conversation-tools.js";

// Transport bookkeeping is not execution progress. Business fields (including
// job status, stdout, content hashes and returned artifacts) remain in the key.
const TRANSPORT_KEYS = new Set(["action_id", "tool_call_id", "created_at", "updated_at", "fetched_at", "observed_at",
  "duration_ms", "elapsed_ms", "network_timings", "source_network_timings", "attempts", "cache_hit", "checkpoint_cached_replay",
  "source_id", "source_label", "result_locator"]);

function stable(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/\s+/gu, " ").trim();
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !TRANSPORT_KEYS.has(key))
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, stable(child)]));
}

export function toolObservationKey(result: ConversationToolResult, argumentsValue?: Record<string, unknown>): string {
  const content = result.content;
  const web = ["web_fetch", "browser_snapshot"].includes(result.tool_name);
  const body = content.content ?? content.text ?? content.snapshot;
  // Mirror URLs and navigation titles must not turn the same page into new
  // evidence. Full raw receipts remain available through their action IDs.
  const observation = web && typeof body === "string" && body.trim()
    ? { ok: content.ok, code: content.code, status: content.status, body,
      ...(content.find_match === true ? { matched_excerpt: content.find_excerpt, matched_offset: content.find_offset } : {}) }
    : result.is_error ? { code: content.code, ...(["web_fetch", "web_search", "browser_snapshot"].includes(result.tool_name)
      ? {} : { message: String(content.message || "") }) }
    : result.tool_name === "web_search" ? { ok: content.ok, code: content.code, search_status: content.search_status, results: content.results }
      : { ...content, ...(!["web_search", "web_fetch", "browser_snapshot"].includes(result.tool_name) ? { arguments: argumentsValue } : {}) };
  return createHash("sha256").update(`${result.tool_name}:${result.is_error}:${JSON.stringify(stable(observation))}`).digest("hex");
}

export class ConversationProgress {
  private seen = new Map<string, string>();
  private stalledRounds = 0;

  constructor(history: ConversationToolResult[] = []) {
    for (const result of history) this.seen.set(toolObservationKey(result), result.action_id);
  }

  observe(results: ConversationToolResult[], calls: ConversationToolCall[] = []): { warning: string | null; exhausted: boolean; historyResults: ConversationToolResult[] } {
    let changed = false;
    const historyResults = results.map(result => {
      const key = toolObservationKey(result, calls.find(call => call.id === result.tool_call_id)?.arguments);
      const prior = this.seen.get(key);
      if (prior === undefined) {
        this.seen.set(key, result.action_id);
        changed = true;
        return result;
      }
      if (!prior || !result.action_id || !["web_fetch", "browser_snapshot", "web_search"].includes(result.tool_name)) return result;
      return { ...result, content: { ok: result.content.ok, code: result.content.code, url: result.content.url,
        source_id: result.content.source_id, source_label: result.content.source_label,
        unchanged_evidence: true, previous_action_id: prior,
        result_locator: { action_id: result.action_id },
        message: "Same observation as the earlier receipt. Use existing evidence or change strategy; the full receipt is available with tool_result_read." } };
    });
    this.stalledRounds = changed ? 0 : this.stalledRounds + 1;
    return {
      historyResults,
      warning: this.stalledRounds === 2
        ? "The last two tool rounds returned no new execution evidence. Change source or strategy, inspect a different state, or finish with explicit gaps. For an asynchronous job, use its bounded wait/status mechanism; do not busy-poll or repeat side effects. Further unchanged rounds will pause this task with a checkpoint."
        : null,
      exhausted: this.stalledRounds >= 5,
    };
  }
}
