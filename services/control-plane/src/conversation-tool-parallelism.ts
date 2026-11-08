import { normalizedWebTarget, type ConversationToolCall } from "./conversation-tools.js";

/** Must match the provider's per-round execution ceiling. */
const MAX_PARALLEL_WIDTH = 16;

/**
 * Observation-only tools that may share execution slots inside one provider
 * batch. Every member must be free of workspace, schedule, DAG, exposure or
 * browser side effects; `tool_search` (changes exposure) and the task
 * checklist (writes state) are deliberately excluded.
 */
const PARALLEL_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  "web_fetch", "web_search", "web_sources_list",
  "workspace_list", "workspace_read_text", "workspace_search", "workspace_status", "workspace_diff", "workspace_git", "workspace_service_status",
  "tool_result_read", "agent_dependency_result_read", "agent_task_context_read",
  "dag_status", "subagent_list", "agent_list", "agent_team_list", "agent_capabilities", "provider_model_search", "schedule_list",
  "system_clock_read", "system_host_info", "system_hardware_info", "system_storage_info",
]);
const WEB_READ_TOOL_NAMES: ReadonlySet<string> = new Set(["web_fetch", "web_search"]);

function toolConcurrencyLimit(envName: string, fallback: number): number {
  const configured = Number(process.env[envName]);
  return Number.isFinite(configured) && configured >= 1 ? Math.min(MAX_PARALLEL_WIDTH, Math.floor(configured)) : fallback;
}

/** External sites keep the conservative two-slot default; local reads fan out wider. */
function webReadConcurrency(): number {
  return toolConcurrencyLimit("MY_MATE_CONVERSATION_WEB_TOOL_CONCURRENCY", 2);
}

function localReadConcurrency(): number {
  return toolConcurrencyLimit("MY_MATE_CONVERSATION_READ_TOOL_CONCURRENCY", 8);
}

/** Duplicate observations stay serial so duplicate-skip and cache reuse see the first result. */
function parallelReadKey(call: ConversationToolCall): string {
  if (call.name === "web_fetch") return `fetch:${normalizedWebTarget(call.arguments.url)?.url || ""}`;
  if (call.name === "web_search") return `search:${String(call.arguments.query || "").trim().toLowerCase().replace(/\s+/gu, " ")}`;
  return `${call.name}:${JSON.stringify(call.arguments)}`;
}

export type ToolCallSegment = { parallel: ConversationToolCall[] } | { call: ConversationToolCall };

/**
 * Split a provider batch into ordered segments. Consecutive independent reads
 * form one parallel segment; any state-changing call is a barrier and keeps
 * its position, so reads never observe a write issued after them.
 */
export function segmentToolCalls(calls: ConversationToolCall[], parallelSafe: (call: ConversationToolCall) => boolean): ToolCallSegment[] {
  const segments: ToolCallSegment[] = [];
  if (calls.length < 2) return calls.map(call => ({ call }));
  for (let index = 0; index < calls.length;) {
    let end = index;
    while (end < calls.length && parallelSafe(calls[end]!)) end += 1;
    const group = calls.slice(index, end);
    if (group.length > 1 && new Set(group.map(parallelReadKey)).size === group.length) {
      segments.push({ parallel: group });
      index = end;
      continue;
    }
    segments.push({ call: calls[index]! });
    index += 1;
  }
  return segments;
}

/**
 * Web reads stay serial when Browser tools are exposed because a fetch may
 * fall back into the shared browser session. Human-input batches never fan out.
 */
export function parallelReadPredicate(input: { asksHuman: boolean; allowed: Set<string> | null; ceiling: Set<string> | null }): (call: ConversationToolCall) => boolean {
  const browserExposed = !input.ceiling || [...input.ceiling].some(name => name.startsWith("browser_"));
  return (call) => !input.asksHuman && PARALLEL_READ_TOOL_NAMES.has(call.name) && (!input.allowed || input.allowed.has(call.name)) &&
    !(WEB_READ_TOOL_NAMES.has(call.name) && browserExposed);
}

/** External sites keep two slots by default; purely local reads use the wider limit. */
export function parallelSegmentWidth(calls: ConversationToolCall[]): number {
  return calls.some(call => WEB_READ_TOOL_NAMES.has(call.name)) ? webReadConcurrency() : localReadConcurrency();
}
