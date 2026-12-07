// Provider request history compaction, superseded draft dehydration, and
// cache-amortized sliding-window folding for stale web/tool reads.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { pinTurnContext, restoreTurnContext } from "./context-engine.js";
import { carryDelegatedAgentDagLinks } from "./agent-dag-session-status.js";
import { readAgentDependencyResult } from "./agent-dependency-processing.js";
import { readAgentTaskContext } from "./agent-task-context.js";
import {
  completeConversationAction,
  createConversationAction,
  getConversationAction,
} from "./conversation-action-store.js";
import { estimateProviderImageTokens } from "./conversation-image-evidence.js";
import type { ReasoningBlock } from "./conversation-provider-wire.js";
import type {
  ConversationToolCall,
  ConversationToolResult,
} from "./conversation-tools.js";
import { compactWebPageEvidence } from "./conversation-web-evidence.js";
import { dependencyResultFieldDigest } from "./dependency-result-content.js";
import { getSession, saveSession } from "./session-store.js";
import type { ProviderConnectionRecord, SessionMessageRecord, SessionRecord } from "./types.js";
import { isPlainObject } from "./utils.js";
import { compactWeatherEvidence } from "./web-weather-evidence.js";

export type ProviderConversationMessage =
  | { role: "user"; content: string; origin?: "user" | "control_plane" | "context_snapshot"; contextSnapshot?: true; turnContext?: true }
  | { role: "assistant"; content: string; reasoningContent?: string; reasoningBlocks?: ReasoningBlock[] }
  | { role: "assistant"; content: string; toolCalls: ConversationToolCall[]; reasoningContent?: string; reasoningBlocks?: ReasoningBlock[]; syntheticCheckpointReplay?: true }
  | { role: "tool_results"; results: ConversationToolResult[] };

export interface LoopContextSnapshot {
  snapshotId: string;
  history: ProviderConversationMessage[];
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  prunedToolResults: number;
  dehydratedDrafts: number;
  foldedStaleReads: number;
  proactiveDehydration?: boolean;
  summary: string;
}

export interface ToolResultLocator {
  actionId?: string;
  sessionId?: string;
  query?: string;
  researchMetrics?: readonly string[];
}

export interface ContextSnapshotLocator {
  action_id: string;
  digest: string;
  read_tool: "tool_result_read";
}

export const MESSAGE_TOKEN_OVERHEAD = 8;

// Reserve room for the provider's action/call envelope around this content.
const MAX_COMPACTED_TOOL_RESULT_BYTES = 5 * 1024;
const MAX_COMPACTED_STRING_BYTES = 1_200;
const CONTEXT_SNAPSHOT_USER_TOKEN_BUDGET = 4_000;
const CONTEXT_SNAPSHOT_LOCATOR_TOKEN_BUDGET = 2_500;

// Cache-amortized proactive dehydration thresholds: only rewrite prefix when
// dead superseded drafts + stale web/tool reads save enough tokens to pay back
// one uncached KV prefill across subsequent rounds.
export const PROACTIVE_DEHYDRATION_MIN_SAVED_TOKENS = 6_000;
export const PROACTIVE_DEHYDRATION_MIN_SAVINGS_RATIO = 0.25;
export const PROACTIVE_DEHYDRATION_COOLDOWN_ROUNDS = 3;
const STALE_READ_KEEP_RECENT_ROUNDS = 2;
const LARGE_DRAFT_ARGUMENT_CHARS = 1_500;
const LARGE_STALE_READ_CONTENT_CHARS = 1_200;
const LARGE_STALE_WEB_RESULT_BYTES = 2_000;

const LARGE_DRAFT_TOOLS = new Set([
  "pdf_create",
  "document_create",
  "spreadsheet_create",
  "presentation_create",
  "text_file_create",
  "workspace_apply_operations",
  "workspace_apply_patch",
]);

const LARGE_DRAFT_ARG_FIELDS = [
  "content_markdown",
  "content",
  "presentation",
  "sheets",
  "sheet",
  "operations",
  "patch",
] as const;

export function saveTurnSession(session: SessionRecord): void {
  carryDelegatedAgentDagLinks(session, getSession(session.session_id));
  const durableSession = session.metadata.orchestration_reduce === true && session.metadata.subagent !== true
    ? { ...session, metadata: { ...session.metadata, orchestration_reduce: false } }
    : session;
  saveSession(durableSession);
}

export function sessionMessageText(message: SessionMessageRecord): string {
  const content = message.content || {};
  for (const key of ["text", "narrative_reply", "turn_summary", "summary"]) {
    const value = content[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export function estimatedTokenUnits(value: string): number {
  let units = 0;
  for (const character of value) {
    units += character.codePointAt(0)! <= 0x7f ? 1 : 4;
  }
  return units;
}

export function estimateTokens(value: string): number {
  return Math.ceil(estimatedTokenUnits(value) / 4);
}

export function providerMessageText(message: ProviderConversationMessage): string {
  if (message.role === "tool_results") return JSON.stringify(message.results);
  if (message.role === "assistant" && "toolCalls" in message) {
    return `${message.content}\n${message.reasoningContent || ""}\n${JSON.stringify(message.toolCalls)}`;
  }
  if (message.role === "assistant") return `${message.content}\n${message.reasoningContent || ""}`;
  return message.content;
}

export function providerHistoryTokenEstimate(
  system: string,
  history: ProviderConversationMessage[],
  maxInputTokens: number,
  toolsEnabled: boolean,
  toolSchemaTokens = 0,
  session?: SessionRecord,
): number {
  const toolReserve = toolsEnabled
    ? Math.min(toolSchemaTokens, Math.max(256, Math.floor(maxInputTokens * 0.2)))
    : 0;
  return estimateTokens(system) + toolReserve + (session ? estimateProviderImageTokens(session.session_id, history) : 0) + history.reduce(
    (total, message) => total + estimateTokens(providerMessageText(message)) + MESSAGE_TOKEN_OVERHEAD,
    0,
  );
}

export function boundedUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let result = "";
  let used = 0;
  for (const character of value) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (used + bytes > maxBytes - 16) break;
    result += character;
    used += bytes;
  }
  return `${result}...[truncated]`;
}

export function boundedText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (!normalized) return undefined;
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 15)}...[truncated]`;
}

function compactAgentListContent(content: Record<string, unknown>): Record<string, unknown> | null {
  if (!Array.isArray(content.agents)) return null;
  return {
    ok: content.ok,
    compacted: true,
    original_agent_count: content.agents.length,
    agents: content.agents.flatMap((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const agent = value as Record<string, unknown>;
      return [{
        agent_id: agent.agent_id,
        version: agent.version,
        role: agent.role,
        provider_connection_id: agent.provider_connection_id,
        model: agent.model,
        readiness: agent.readiness,
        allowed_tools: agent.allowed_tools,
      }];
    }),
  };
}

function toolResultLocator(content: Record<string, unknown>, locator?: ToolResultLocator): Record<string, unknown> | undefined {
  const actionId = locator?.actionId?.trim();
  const action = actionId && locator?.sessionId ? getConversationAction(locator.sessionId, actionId) : null;
  if (!action?.result) return undefined;
  return { action_id: actionId, digest: dependencyResultFieldDigest(action.result), read_tool: "tool_result_read" };
}

function enforceCompactedToolResultLimit(
  compacted: Record<string, unknown>,
  content: Record<string, unknown>,
  serialized: string,
  locator?: ToolResultLocator,
): Record<string, unknown> {
  if (Buffer.byteLength(JSON.stringify(compacted), "utf8") <= MAX_COMPACTED_TOOL_RESULT_BYTES) return compacted;
  const resultLocator = toolResultLocator(content, locator);
  return {
    compacted: true,
    original_size_bytes: Buffer.byteLength(serialized, "utf8"),
    ...(resultLocator ? { result_locator: resultLocator } : {}),
    ...(typeof content.source_label === "string" ? { source_label: boundedUtf8(content.source_label, 32) } : {}),
  };
}

function compactAgentListWithinLimit(
  content: Record<string, unknown>,
  serialized: string,
  locator?: ToolResultLocator,
): Record<string, unknown> {
  const compacted = compactAgentListContent(content) || content;
  const resultLocator = toolResultLocator(content, locator);
  const withLocator = resultLocator ? { ...compacted, result_locator: resultLocator } : compacted;
  if (Buffer.byteLength(JSON.stringify(withLocator), "utf8") <= MAX_COMPACTED_TOOL_RESULT_BYTES) return withLocator;
  const agents = Array.isArray(compacted.agents) ? compacted.agents : [];
  const sample = [agents[0], agents[Math.floor(agents.length / 2)], agents.at(-1)]
    .filter((agent, index, values) => agent && values.indexOf(agent) === index);
  return enforceCompactedToolResultLimit({
    compacted: true,
    original_size_bytes: Buffer.byteLength(serialized, "utf8"),
    original_agent_count: Array.isArray(content.agents) ? content.agents.length : 0,
    agents: sample,
    agent_sampled: true,
    ...(toolResultLocator(content, locator) ? { result_locator: toolResultLocator(content, locator) } : {}),
  }, content, serialized, locator);
}

function verifiedBoundedTaskPage(content: Record<string, unknown>, toolName: string | undefined, locator?: ToolResultLocator): boolean {
  if (toolName !== "agent_dependency_result_read" && toolName !== "agent_task_context_read") return false;
  if (!locator?.sessionId || !locator.actionId) return false;
  const session = getSession(locator.sessionId);
  const action = getConversationAction(locator.sessionId, locator.actionId);
  if (!session || !action || action.session_id !== session.session_id || action.workspace_id !== (session.workspace_id || "default") ||
    action.tool_name !== toolName || action.executor !== "control-plane" || action.status !== "succeeded" || action.error_code) return false;
  const receipt = Object.fromEntries(Object.entries(content).filter(([key]) =>
    !(key === "checkpoint_evidence" && content.checkpoint_evidence === true) &&
    !(["checkpoint_cached_replay", "original_action_id"].includes(key) &&
      content.checkpoint_cached_replay === true && content.original_action_id === action.action_id)));
  if (!isDeepStrictEqual(action.result, receipt)) return false;
  try {
    const args = action.arguments;
    const expected = toolName === "agent_dependency_result_read"
      ? readAgentDependencyResult(session, args)
      : { ok: true, ...readAgentTaskContext(session, args as { context_ref: string; offset?: number; max_chars?: number }) };
    return isDeepStrictEqual(expected, receipt);
  } catch {
    return false;
  }
}

export function compactToolResultContent(
  content: Record<string, unknown>,
  toolName?: string,
  locator?: ToolResultLocator,
): Record<string, unknown> {
  const serialized = JSON.stringify(content);
  if (toolName === "tool_result_read") return content;
  if (verifiedBoundedTaskPage(content, toolName, locator)) return content;
  if (toolName === "subagent_list" && Array.isArray(content.tasks)) {
    const tasks = content.tasks.map(value => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      const task = value as Record<string, unknown>;
      const reply = typeof task.final_reply === "string" ? task.final_reply : null;
      return { ...task, final_reply: reply === null ? null : boundedUtf8(reply, 50 * 1024),
        final_reply_truncated: reply !== null && Buffer.byteLength(reply, "utf8") > 50 * 1024,
        ...(reply !== null ? { final_reply_original_bytes: Buffer.byteLength(reply, "utf8") } : {}) };
    });
    if (!content.context || Buffer.byteLength(JSON.stringify(content.context), "utf8") <= 50 * 1024) return { ...content, tasks };
    const resultLocator = toolResultLocator(content, locator);
    return { ok: content.ok, dag_id: content.dag_id, tasks, context_truncated: true,
      context_excerpt: boundedUtf8(JSON.stringify(content.context), 50 * 1024),
      ...(resultLocator ? { result_locator: resultLocator } : {}) };
  }
  if (toolName === "dag_propose" && content.proposal && typeof content.proposal === "object") {
    const proposal = content.proposal as Record<string, unknown>;
    return { ok: content.ok, created: content.created, converged: content.converged,
      revision_applied: content.revision_applied, reason: content.reason,
      reviewable: proposal.reviewable ?? content.reviewable,
      intent_conformance: proposal.intent_conformance ?? content.intent_conformance,
      proposal: Object.fromEntries(["proposal_id", "status", "reviewable", "assignments", "compiled_agent_dag_id", "supersedes_proposal_id",
        "confirmation_required", "provider_setup_required", "provider_setup_error", "capability_gap_required", "capability_gaps", "capability_gap_error", "next_action"]
        .filter((key) => key in proposal).map((key) => [key, proposal[key]])),
      ...(toolResultLocator(content, locator) ? { result_locator: toolResultLocator(content, locator) } : {}) };
  }
  if (toolName === "web_search" && Array.isArray(content.results)) {
    const resultLocator = toolResultLocator(content, locator);
    const compacted = {
      ok: content.ok,
      compacted: true,
      query: typeof content.query === "string" ? boundedUtf8(content.query, 500) : content.query,
      provider: content.provider,
      ...(content.native_search === true ? { native_search: true, native_search_completed: content.native_search_completed,
        native_search_call_count: content.native_search_call_count, citations: content.citations,
        cited_answer: boundedText(content.cited_answer, 2_000) } : {}),
      search_status: content.search_status,
      code: content.code,
      message: typeof content.message === "string" ? boundedUtf8(content.message, MAX_COMPACTED_STRING_BYTES) : content.message,
      result_count: content.result_count ?? content.results.length,
      untrusted_content: true,
      results: content.results.flatMap((value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return [];
        const candidate = value as Record<string, unknown>;
        if (typeof candidate.url !== "string" || !candidate.url) return [];
        return [{
          url: candidate.url,
          title: typeof candidate.title === "string" ? boundedUtf8(candidate.title, 256) : "",
          description: typeof candidate.description === "string" ? boundedUtf8(candidate.description, 480) : "",
          position: candidate.position,
          ...(typeof candidate.source_label === "string" ? { source_label: boundedUtf8(candidate.source_label, 32) } : {}),
          ...(typeof candidate.source_id === "string" ? { source_id: boundedUtf8(candidate.source_id, 128) } : {}),
        }];
      }),
      results_omitted: 0,
      ...(resultLocator ? { result_locator: resultLocator } : {}),
    };
    while (compacted.results.length && Buffer.byteLength(JSON.stringify(compacted), "utf8") > MAX_COMPACTED_TOOL_RESULT_BYTES) {
      compacted.results.pop();
    }
    compacted.results_omitted = content.results.length - compacted.results.length;
    return enforceCompactedToolResultLimit(compacted, content, serialized, locator);
  }
  if (estimateTokens(serialized) <= 1_024 && Buffer.byteLength(serialized, "utf8") <= MAX_COMPACTED_TOOL_RESULT_BYTES) return content;
  if (toolName === "workspace_run_command") {
    const resultLocator = toolResultLocator(content, locator);
    const compacted: Record<string, unknown> = { compacted: true, original_size_bytes: Buffer.byteLength(serialized, "utf8"),
      ...(resultLocator ? { result_locator: resultLocator } : {}) };
    for (const key of ["ok", "exit_code", "duration_ms", "command", "network", "error_code", "error", "transaction_id", "idempotent_replay"]) {
      const value = content[key];
      if (typeof value === "string") compacted[key] = boundedUtf8(value, MAX_COMPACTED_STRING_BYTES);
      else if (value === null || typeof value === "number" || typeof value === "boolean") compacted[key] = value;
    }
    for (const key of ["stdout", "stderr"]) {
      const value = content[key];
      if (typeof value !== "string") continue;
      const truncated = Buffer.byteLength(value, "utf8") > 2_000;
      compacted[key] = truncated ? `${boundedUtf8(value, 800)}\n...[compacted]...\n${value.slice(-300)}` : value;
      compacted[`${key}_truncated`] = truncated;
      compacted[`${key}_original_bytes`] = Buffer.byteLength(value, "utf8");
    }
    return enforceCompactedToolResultLimit(compacted, content, serialized, locator);
  }
  if (toolName === "agent_list") {
    return compactAgentListWithinLimit(content, serialized, locator);
  }
  if (toolName === "provider_model_search" && Array.isArray(content.candidates)) {
    const resultLocator = toolResultLocator(content, locator);
    const compacted = {
      ok: content.ok, compacted: true, total: content.total, offset: content.offset, limit: content.limit,
      next_offset: content.next_offset, original_candidate_count: content.candidates.length,
      candidates: content.candidates.slice(0, 3).map((value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return null;
        const candidate = value as Record<string, unknown>;
        return Object.fromEntries(["provider_connection_id", "model", "match", "eligible", "reasons", "capabilities", "verification", "limits"]
          .filter((key) => candidate[key] !== undefined).map((key) => [key, candidate[key]]));
      }).filter(Boolean),
      candidates_sampled: content.candidates.length > 3,
      ...(resultLocator ? { result_locator: resultLocator } : {}),
    };
    while (compacted.candidates.length > 1 && Buffer.byteLength(JSON.stringify(compacted), "utf8") > MAX_COMPACTED_TOOL_RESULT_BYTES) {
      compacted.candidates.pop();
      compacted.candidates_sampled = true;
    }
    return enforceCompactedToolResultLimit(compacted, content, serialized, locator);
  }
  const resultLocator = toolResultLocator(content, locator);
  const weather = toolName === "web_fetch" ? compactWeatherEvidence(content) : null;
  if (weather) return enforceCompactedToolResultLimit({ compacted: true, ok: true, url: content.url,
    source_label: content.source_label, source_id: content.source_id, fetched_at: content.fetched_at,
    weather_evidence: weather, ...(resultLocator ? { result_locator: resultLocator } : {}) }, content, serialized, locator);
  const page = toolName === "web_fetch" ? compactWebPageEvidence(content, locator?.query, resultLocator, locator?.researchMetrics) : null;
  if (page) return enforceCompactedToolResultLimit(page, content, serialized, locator);
  const compacted: Record<string, unknown> = {
    compacted: true,
    original_size_bytes: Buffer.byteLength(serialized, "utf8"),
    keys: Object.keys(content).slice(0, 40).map((key) => boundedUtf8(key, 128)),
    ...(resultLocator ? { result_locator: resultLocator } : {}),
  };
  for (const key of ["ok", "code", "message", "path", "url", "title", "source_label", "source_id", "status", "fetched_at", "evidence_kind", "document_format", "truncated", "transaction_id", "change_set_id", "idempotent_replay"]) {
    const value = content[key];
    if (typeof value === "string") compacted[key] = boundedUtf8(value, MAX_COMPACTED_STRING_BYTES);
    else if (["number", "boolean"].includes(typeof value)) compacted[key] = value;
  }
  for (const key of ["entries", "matches", "operations", "changes", "items", "results"]) {
    const value = content[key];
    if (Array.isArray(value)) compacted[`${key}_count`] = value.length;
  }
  if (Array.isArray(content.image_evidence)) compacted.image_evidence = content.image_evidence.slice(-4).map(value => {
    const image = isPlainObject(value) ? value : {};
    return { attachment_id: image.attachment_id, mime_type: image.mime_type, model_image_input: image.model_image_input };
  });
  const text = [content.content, content.text, content.stdout, content.stderr]
    .find((value) => typeof value === "string" && value.trim()) as string | undefined;
  if (text) {
    compacted.content_excerpt = text.length <= 2_000
      ? text
      : `${text.slice(0, 1_400)}\n...[compacted]...\n${text.slice(-400)}`;
  }
  return enforceCompactedToolResultLimit(compacted, content, serialized, locator);
}

export function compactToolResultsForProviderHistory(
  session: SessionRecord,
  results: ConversationToolResult[],
  query?: string,
  researchMetrics?: readonly string[],
): ConversationToolResult[] {
  // The active tool round is the first chance to bound provider context. Do
  // not wait for a later pressure-triggered compaction after a batch of large
  // workspace reads has already been appended and is about to be resent.
  return results.map((result) => ({
    ...result,
    content: {
      ...compactToolResultContent(result.content, result.tool_name, {
        actionId: result.action_id,
        sessionId: session.session_id,
        query,
        researchMetrics,
      }),
      ...(!result.is_error && result.action_id && ["web_fetch", "browser_snapshot", "browser_navigate"].includes(result.tool_name)
        ? { evidence_action_id: result.action_id }
        : {}),
    },
  }));
}

export function projectDependencyReadHistory(session: SessionRecord, history: ProviderConversationMessage[]): ProviderConversationMessage[] {
  const sources = new Map<string, { action_id: string; result_index: number | null; json_path: string[] }>();
  return history.map((message) => {
    if (message.role !== "tool_results") return message;
    return { ...message, results: message.results.map((result) => {
      if (result.tool_name !== "agent_dependency_result_read" || result.is_error ||
        !verifiedBoundedTaskPage(result.content, result.tool_name, { actionId: result.action_id, sessionId: session.session_id })) return result;
      const project = (receipt: Record<string, unknown>, resultIndex: number | null): Record<string, unknown> => {
        if (receipt.complete !== true || typeof receipt.content !== "string" || typeof receipt.result_id !== "string") return receipt;
        const content = receipt.content;
        const sourceKey = (text: string) => `${receipt.result_id}:${Buffer.byteLength(text, "utf8")}:${createHash("sha256").update(text, "utf8").digest("hex")}`;
        const key = sourceKey(content);
        const existing = sources.get(key);
        if (existing && content.length >= 512) {
          const { content: _omitted, ...metadata } = receipt;
          return { ...metadata, content_alias: existing, content_sha256: createHash("sha256").update(content, "utf8").digest("hex"),
            instruction: "Exact content is already present in this request at content_alias (JSON paths address the decoded content). Reuse it; the persisted source remains readable and unchanged." };
        }
        const source = { action_id: result.action_id, result_index: resultIndex, json_path: [] as string[] };
        sources.set(key, source);
        if (receipt.encoding === "canonical-json" || receipt.field === "summary" && !receipt.path) {
          try {
            const parsed = JSON.parse(content);
            const visit = (value: unknown, jsonPath: string[]): void => {
              if (jsonPath.length > 16) return;
              if (typeof value === "string" && value.length >= 512) {
                const nestedKey = sourceKey(value);
                if (!sources.has(nestedKey)) sources.set(nestedKey, { ...source, json_path: jsonPath });
              } else if (value && typeof value === "object") {
                for (const property of Object.keys(value)) visit((value as Record<string, unknown>)[property], [...jsonPath, property]);
              }
            };
            visit(parsed, []);
          } catch {}
        }
        return receipt;
      };
      return { ...result, content: result.content.mode === "batch" && Array.isArray(result.content.results)
        ? { ...result.content, results: result.content.results.map((receipt, index) => project(receipt as Record<string, unknown>, index)) }
        : project(result.content, null) };
    }) };
  });
}

/**
 * Replaces oversized arguments (e.g. 12 KB `content_markdown` drafts) inside
 * superseded or stale assistant tool calls with compact, auditable stubs while
 * keeping metadata (`output_name`, `title`, `idempotency_key`) intact.
 */
export function dehydrateSupersededToolCallArguments(history: ProviderConversationMessage[]): {
  history: ProviderConversationMessage[];
  dehydratedDrafts: number;
} {
  const outcomes = new Map<string, { isError: boolean; code: string | null; actionId: string; roundIndex: number }>();
  let totalToolRounds = 0;
  for (const message of history) {
    if (message.role !== "tool_results") continue;
    for (const result of message.results) {
      outcomes.set(result.tool_call_id, {
        isError: result.is_error,
        code: typeof result.content.code === "string" ? result.content.code : null,
        actionId: result.action_id,
        roundIndex: totalToolRounds,
      });
    }
    totalToolRounds += 1;
  }

  const latestMessageIndexByTool = new Map<string, number>();
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index]!;
    if (message.role !== "assistant" || !("toolCalls" in message)) continue;
    for (const call of message.toolCalls) {
      if (LARGE_DRAFT_TOOLS.has(call.name)) latestMessageIndexByTool.set(call.name, index);
    }
  }

  let dehydratedDrafts = 0;
  const nextHistory = history.map((message, index) => {
    if (message.role !== "assistant" || !("toolCalls" in message)) return message;
    let messageChanged = false;
    const nextCalls = message.toolCalls.map((call) => {
      if (!LARGE_DRAFT_TOOLS.has(call.name) || !isPlainObject(call.arguments)) return call;
      const outcome = outcomes.get(call.id);
      if (!outcome) return call;
      const roundsFromTail = totalToolRounds - 1 - outcome.roundIndex;
      const supersededByLaterCall = (latestMessageIndexByTool.get(call.name) ?? -1) > index;
      const eligible = outcome.isError
        ? supersededByLaterCall || roundsFromTail >= 1
        : supersededByLaterCall || roundsFromTail >= 2;
      if (!eligible) return call;

      let callChanged = false;
      const nextArgs: Record<string, unknown> = { ...call.arguments };
      for (const field of LARGE_DRAFT_ARG_FIELDS) {
        if (!(field in nextArgs)) continue;
        const value = nextArgs[field];
        if (typeof value === "string") {
          if (value.length < LARGE_DRAFT_ARGUMENT_CHARS || value.startsWith("[dehydrated_draft:")) continue;
          const status = outcome.isError ? "failed" : "succeeded";
          const codeNote = outcome.code ? `, code=${outcome.code}` : "";
          const actionNote = outcome.actionId ? `, action_id=${outcome.actionId}` : "";
          nextArgs[field] = `[dehydrated_draft: ${value.length} chars, status=${status}${codeNote}${actionNote}; full payload preserved in action log]`;
          callChanged = true;
        } else if (value && typeof value === "object") {
          if (isPlainObject(value) && value.dehydrated_draft === true) continue;
          const serialized = JSON.stringify(value);
          if (serialized.length < LARGE_DRAFT_ARGUMENT_CHARS) continue;
          nextArgs[field] = {
            dehydrated_draft: true,
            original_chars: serialized.length,
            status: outcome.isError ? "failed" : "succeeded",
            ...(outcome.code ? { code: outcome.code } : {}),
            ...(outcome.actionId ? { action_id: outcome.actionId } : {}),
            note: "Full payload preserved in action log.",
          };
          callChanged = true;
        }
      }
      if (!callChanged) return call;
      messageChanged = true;
      dehydratedDrafts += 1;
      return { ...call, arguments: nextArgs };
    });
    return messageChanged ? { ...message, toolCalls: nextCalls } : message;
  });

  return { history: nextHistory, dehydratedDrafts };
}

function foldLongExcerpt(text: string): string {
  return `${text.slice(0, 600)}\n...[folded older read; re-read via tool_result_read if verbatim lines are needed]...\n${text.slice(-250)}`;
}

/**
 * Folds stale `tool_result_read`, `web_fetch`, and `browser_snapshot` bodies
 * older than the most recent `keepRecentRounds` tool rounds while preserving
 * citations, `evidence_action_id`, and `tool_result_read` locators.
 */
export function foldStaleWebAndReadResults(
  history: ProviderConversationMessage[],
  keepRecentRounds = STALE_READ_KEEP_RECENT_ROUNDS,
): {
  history: ProviderConversationMessage[];
  foldedStaleReads: number;
} {
  const toolRoundMessageIndices: number[] = [];
  for (let index = 0; index < history.length; index += 1) {
    if (history[index]!.role === "tool_results") toolRoundMessageIndices.push(index);
  }
  if (toolRoundMessageIndices.length <= keepRecentRounds) {
    return { history, foldedStaleReads: 0 };
  }
  const cutoffMessageIndex = toolRoundMessageIndices[toolRoundMessageIndices.length - keepRecentRounds]!;
  let foldedStaleReads = 0;

  const nextHistory = history.map((message, index) => {
    if (message.role !== "tool_results" || index >= cutoffMessageIndex) return message;
    let messageChanged = false;
    const nextResults = message.results.map((result) => {
      if (result.is_error || result.content.folded_in_history === true) return result;
      if (result.tool_name === "tool_result_read" && typeof result.content.content === "string" && result.content.content.length > LARGE_STALE_READ_CONTENT_CHARS) {
        const { content: body, ...rest } = result.content;
        const originalChars = (body as string).length;
        messageChanged = true;
        foldedStaleReads += 1;
        return {
          ...result,
          content: {
            ...rest,
            folded_in_history: true,
            original_content_chars: originalChars,
            content_excerpt: foldLongExcerpt(body as string),
            reopen_hint: "Re-read via tool_result_read(action_id, start, max_chars) if verbatim lines are needed.",
          },
        };
      }
      if (["web_fetch", "browser_snapshot"].includes(result.tool_name)) {
        const serialized = JSON.stringify(result.content);
        if (Buffer.byteLength(serialized, "utf8") <= LARGE_STALE_WEB_RESULT_BYTES) return result;
        const body = typeof result.content.content === "string"
          ? result.content.content
          : typeof result.content.content_excerpt === "string"
            ? result.content.content_excerpt
            : null;
        if (!body || body.length <= 900) return result;
        const folded: Record<string, unknown> = {
          folded_in_history: true,
          original_size_bytes: Buffer.byteLength(serialized, "utf8"),
          content_excerpt: foldLongExcerpt(body),
          reopen_hint: "Re-read via tool_result_read using result_locator if verbatim lines are needed.",
        };
        for (const key of [
          "ok", "url", "title", "status", "fetched_at", "evidence_kind", "document_format",
          "source_label", "source_id", "evidence_action_id", "result_locator", "truncated",
          "code", "message", "weather_evidence",
        ]) {
          if (result.content[key] !== undefined) folded[key] = result.content[key];
        }
        messageChanged = true;
        foldedStaleReads += 1;
        return { ...result, content: folded };
      }
      return result;
    });
    return messageChanged ? { ...message, results: nextResults } : message;
  });

  return { history: nextHistory, foldedStaleReads };
}

function compactProviderToolResults(session: SessionRecord, history: ProviderConversationMessage[]): {
  history: ProviderConversationMessage[];
  prunedToolResults: number;
  dehydratedDrafts: number;
  foldedStaleReads: number;
} {
  const dehydrated = dehydrateSupersededToolCallArguments(history);
  const folded = foldStaleWebAndReadResults(dehydrated.history);
  const seen = new Map<string, string>();
  let prunedToolResults = 0;
  return {
    history: folded.history.map((message) => {
      if (message.role !== "tool_results") return message;
      return {
        role: "tool_results" as const,
        results: message.results.map((result) => {
          const signature = `${result.tool_name}:${JSON.stringify(result.content)}`;
          const duplicateOf = seen.get(signature);
          seen.set(signature, duplicateOf || result.action_id);
          if (duplicateOf) {
            prunedToolResults += 1;
            return {
              ...result,
              content: {
                compacted: true,
                duplicate_of_action_id: duplicateOf,
                ok: !result.is_error,
                code: result.content.code,
                message: result.content.message,
              },
            };
          }
          if (result.content.folded_in_history === true) return result;
          const content = compactToolResultContent(result.content, result.tool_name, {
            actionId: result.action_id,
            sessionId: session.session_id,
          });
          if (content !== result.content) prunedToolResults += 1;
          return { ...result, content };
        }),
      };
    }),
    prunedToolResults,
    dehydratedDrafts: dehydrated.dehydratedDrafts,
    foldedStaleReads: folded.foldedStaleReads,
  };
}

function trustedContextSnapshotLocator(session: SessionRecord, actionId: unknown): ContextSnapshotLocator | null {
  if (typeof actionId !== "string" || !actionId.trim()) return null;
  const action = getConversationAction(session.session_id, actionId.trim());
  if (!action || action.workspace_id !== (session.workspace_id || "default") || !action.result ||
    !["succeeded", "failed"].includes(action.status)) return null;
  return {
    action_id: action.action_id,
    digest: dependencyResultFieldDigest(action.result),
    read_tool: "tool_result_read",
  };
}

export function rememberedContextSnapshotLocator(session: SessionRecord): ContextSnapshotLocator | null {
  const snapshot = session.metadata?.conversation_loop_context_snapshot;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  return trustedContextSnapshotLocator(session, (snapshot as Record<string, unknown>).action_id);
}

function persistLoopContextSnapshot(
  session: SessionRecord,
  messages: ProviderConversationMessage[],
  snapshotId: string,
  sourceMessages: SessionMessageRecord[],
): ContextSnapshotLocator {
  const locators = new Map<string, ContextSnapshotLocator>();
  const addLocator = (locator: ContextSnapshotLocator | null) => {
    if (locator) locators.set(locator.action_id, locator);
  };
  const previous = rememberedContextSnapshotLocator(session);
  addLocator(previous);
  const previousResult = previous ? getConversationAction(session.session_id, previous.action_id)?.result : null;
  const source = sourceMessages.filter((message) => message.session_id === session.session_id && message.role === "user");
  const through = previousResult?.source_through_message_id;
  const throughIndex = typeof through === "string" ? source.findIndex((message) => message.message_id === through) : -1;
  const completeUserText = source.slice(throughIndex + 1).map(sessionMessageText);

  for (const message of messages) {
    if (message.role !== "tool_results") continue;
    for (const result of message.results) addLocator(trustedContextSnapshotLocator(session, result.action_id));
  }
  const action = createConversationAction({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    toolCallId: snapshotId,
    toolName: "context_compaction",
    arguments: { snapshot_id: snapshotId },
    riskLevel: "T0",
  });
  const completed = completeConversationAction({
    action,
    result: {
      schema_version: 1,
      kind: "conversation_loop_context_snapshot",
      snapshot_id: snapshotId,
      current_goal: session.current_goal || null,
      source_through_message_id: source.at(-1)?.message_id || through || null,
      user_messages: [...new Set(completeUserText)],
      result_locators: [...locators.values()],
    },
  });
  return {
    action_id: completed.action_id,
    digest: dependencyResultFieldDigest(completed.result),
    read_tool: "tool_result_read",
  };
}

function completeLinesWithinTokenBudget(lines: string[], maxTokens: number): { lines: string[]; omitted: number } {
  const selected: string[] = [];
  let remaining = Math.max(0, maxTokens);
  for (const line of lines) {
    const cost = estimateTokens(line) + 1;
    if (cost > remaining) continue;
    selected.push(line);
    remaining -= cost;
  }
  return { lines: selected, omitted: lines.length - selected.length };
}

function contextSnapshotSummary(
  session: SessionRecord,
  messages: ProviderConversationMessage[],
  snapshotLocator: ContextSnapshotLocator,
): string {
  const goal = typeof session.current_goal === "string" ? session.current_goal.trim() : "";
  const boundedGoal = goal && estimateTokens(goal) <= 256 ? `Goal: ${goal}` : null;
  const lines = [
    "LONG_TASK_CONTEXT_SNAPSHOT: Earlier context was compacted. Continue from the remaining recent history.",
    boundedGoal,
    `Durable context snapshot: action=${snapshotLocator.action_id} digest=${snapshotLocator.digest} read_tool=${snapshotLocator.read_tool}. Read its digest-verified pages before proceeding when needed details are outside this prompt.`,
  ].filter((value): value is string => Boolean(value));
  if (goal && !boundedGoal) lines.push("The complete current goal exceeds this prompt budget; retrieve it from the durable context snapshot locator above.");
  const actions = new Map<string, string>();
  const userMessages: string[] = [];
  for (const message of messages) {
    if (message.role === "tool_results") {
      for (const result of message.results) {
        const locator = trustedContextSnapshotLocator(session, result.action_id);
        const code = typeof result.content.code === "string" ? ` code=${boundedText(result.content.code, 128)}` : "";
        const itemPath = typeof result.content.path === "string" ? ` path=${boundedText(result.content.path, 256)}` : "";
        actions.set(result.action_id, (
          `- ${boundedText(result.tool_name, 128) || "tool"} action=${result.action_id} status=${result.is_error ? "failed" : "succeeded"}${code}${itemPath}` +
          (locator ? ` digest=${locator.digest} read_tool=${locator.read_tool}` : "")
        ));
      }
      continue;
    }
    if (message.role === "user" && message.origin !== "control_plane" && message.origin !== "context_snapshot" && message.content.trim()) {
      userMessages.push(`- user: ${message.content.trim()}`);
    }
  }
  const retainedUsers = completeLinesWithinTokenBudget(userMessages, CONTEXT_SNAPSHOT_USER_TOKEN_BUDGET);
  if (retainedUsers.lines.length) lines.push("Retained user requirements and unfinished work (verbatim):", ...retainedUsers.lines);
  if (retainedUsers.omitted) lines.push(
    `${retainedUsers.omitted} complete user message(s) exceed this prompt budget; retrieve them from the durable context snapshot locator above.`,
  );
  const retainedActions = completeLinesWithinTokenBudget([...actions.values()], CONTEXT_SNAPSHOT_LOCATOR_TOKEN_BUDGET);
  if (retainedActions.lines.length) lines.push("Completed operation ledger and digest-verified result locators:", ...retainedActions.lines);
  if (retainedActions.omitted) lines.push(
    `${retainedActions.omitted} result locator(s) exceed this prompt budget; retrieve the complete locator list from the durable context snapshot locator above.`,
  );
  return lines.join("\n");
}

export function persistProviderRecoverySnapshot(
  session: SessionRecord,
  history: ProviderConversationMessage[],
  reason: string,
  sourceMessages: SessionMessageRecord[],
): string {
  const snapshotId = `ctxsnap_${Date.now()}_recovery`;
  const locator = persistLoopContextSnapshot(session, history, snapshotId, sourceMessages);
  const summary = contextSnapshotSummary(session, history, locator);
  session.metadata = {
    ...(session.metadata || {}),
    conversation_loop_context_snapshot: {
      schema_version: 1,
      snapshot_id: snapshotId,
      created_at: new Date().toISOString(),
      reason,
      action_id: locator.action_id,
      digest: locator.digest,
      summary,
    },
  };
  saveTurnSession(session);
  return snapshotId;
}

export interface CompactProviderRequestHistoryInput {
  session: SessionRecord;
  sourceMessages: SessionMessageRecord[];
  history: ProviderConversationMessage[];
  system: string;
  connection: ProviderConnectionRecord;
  maxInputTokens: number;
  toolsEnabled: boolean;
  toolSchemaTokens?: number;
  reportedInputTokens: number | null;
  compactionCount: number;
  toolRounds?: number;
  lastProactiveDehydrationRound?: number;
}

// Pin turn context out of compaction; count it with system.
export function compactProviderRequestHistory(input: CompactProviderRequestHistoryInput): LoopContextSnapshot | null {
  const { history, pinned } = pinTurnContext(input.history);
  const snapshot = compactUnpinnedRequestHistory({
    ...input,
    history,
    system: pinned ? `${input.system}\n\n${providerMessageText(pinned)}` : input.system,
  });
  return snapshot && { ...snapshot, history: restoreTurnContext(snapshot.history, pinned) };
}

function compactUnpinnedRequestHistory(input: CompactProviderRequestHistoryInput): LoopContextSnapshot | null {
  if (!input.connection.context_compression_enabled) return null;
  const schemaTokens = input.toolSchemaTokens ?? 0;
  const estimatedBefore = providerHistoryTokenEstimate(
    input.system,
    projectDependencyReadHistory(input.session, input.history),
    input.maxInputTokens,
    input.toolsEnabled,
    schemaTokens,
    input.session,
  );
  const pressure = Math.max(estimatedBefore, input.reportedInputTokens || 0);
  const threshold = Math.floor(
    input.maxInputTokens * input.connection.context_compression_threshold_percent / 100,
  );
  const hasToolResults = input.history.some((message) => message.role === "tool_results");
  const underPressure = pressure >= threshold && (hasToolResults || input.history.length >= 3);

  // Cache-amortized proactive epoch: even below the 80% ceiling, fold stale
  // large web/tool_result_read pages and superseded draft payloads when dead
  // bloat is large enough to pay back a single KV cache rewrite.
  if (!underPressure) {
    if (!hasToolResults) return null;
    const rounds = input.toolRounds ?? 0;
    const lastRound = input.lastProactiveDehydrationRound ?? -PROACTIVE_DEHYDRATION_COOLDOWN_ROUNDS;
    if (rounds - lastRound < PROACTIVE_DEHYDRATION_COOLDOWN_ROUNDS) return null;
    const dehydrated = dehydrateSupersededToolCallArguments(input.history);
    const folded = foldStaleWebAndReadResults(dehydrated.history);
    if (dehydrated.dehydratedDrafts === 0 && folded.foldedStaleReads === 0) return null;
    const estimatedAfter = providerHistoryTokenEstimate(
      input.system,
      projectDependencyReadHistory(input.session, folded.history),
      input.maxInputTokens,
      input.toolsEnabled,
      schemaTokens,
      input.session,
    );
    const savedTokens = estimatedBefore - estimatedAfter;
    const savingsRatio = estimatedBefore > 0 ? savedTokens / estimatedBefore : 0;
    if (savedTokens < PROACTIVE_DEHYDRATION_MIN_SAVED_TOKENS || savingsRatio < PROACTIVE_DEHYDRATION_MIN_SAVINGS_RATIO) {
      return null;
    }
    const snapshotId = `ctxsnap_${Date.now()}_${input.compactionCount + 1}`;
    const locator = persistLoopContextSnapshot(input.session, input.history, snapshotId, input.sourceMessages);
    const summary = contextSnapshotSummary(input.session, input.history, locator);
    input.session.metadata = {
      ...(input.session.metadata || {}),
      conversation_context_compaction_count: input.compactionCount + 1,
      conversation_loop_context_snapshot: {
        schema_version: 1,
        snapshot_id: snapshotId,
        created_at: new Date().toISOString(),
        reason: "proactive_stale_payload_dehydration",
        estimated_tokens_before: estimatedBefore,
        estimated_tokens_after: estimatedAfter,
        reported_input_tokens: input.reportedInputTokens,
        pruned_tool_result_count: dehydrated.dehydratedDrafts + folded.foldedStaleReads,
        dehydrated_draft_count: dehydrated.dehydratedDrafts,
        folded_stale_read_count: folded.foldedStaleReads,
        action_id: locator.action_id,
        digest: locator.digest,
        summary,
      },
    };
    saveTurnSession(input.session);
    return {
      snapshotId,
      history: folded.history,
      estimatedTokensBefore: estimatedBefore,
      estimatedTokensAfter: estimatedAfter,
      prunedToolResults: dehydrated.dehydratedDrafts + folded.foldedStaleReads,
      dehydratedDrafts: dehydrated.dehydratedDrafts,
      foldedStaleReads: folded.foldedStaleReads,
      proactiveDehydration: true,
      summary,
    };
  }

  const compactedTools = compactProviderToolResults(input.session, input.history);
  let history = compactedTools.history;
  let estimatedAfter = providerHistoryTokenEstimate(
    input.system,
    projectDependencyReadHistory(input.session, history),
    input.maxInputTokens,
    input.toolsEnabled,
    schemaTokens,
    input.session,
  );
  let summaryHistory = compactedTools.history;
  if (estimatedAfter >= threshold && history.length > 4) {
    const tailBudget = Math.max(1_024, Math.floor(input.maxInputTokens * 0.25));
    let keepStart = history.length;
    let keptTokens = 0;
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const cost = estimateTokens(providerMessageText(history[index]!)) + MESSAGE_TOKEN_OVERHEAD;
      if (history.length - index >= 4 && keptTokens + cost > tailBudget) break;
      keepStart = index;
      keptTokens += cost;
    }
    if (history[keepStart]?.role === "tool_results" && keepStart > 0) keepStart -= 1;
    const prefix = history.slice(0, keepStart);
    if (prefix.length) {
      summaryHistory = prefix;
      history = history.slice(keepStart);
    }
  }
  const snapshotId = `ctxsnap_${Date.now()}_${input.compactionCount + 1}`;
  const locator = persistLoopContextSnapshot(input.session, summaryHistory, snapshotId, input.sourceMessages);
  const summary = contextSnapshotSummary(input.session, summaryHistory, locator);
  if (summaryHistory !== compactedTools.history) {
    history = [{ role: "user", content: summary, origin: "context_snapshot", contextSnapshot: true }, ...history];
    estimatedAfter = providerHistoryTokenEstimate(
      input.system,
      projectDependencyReadHistory(input.session, history),
      input.maxInputTokens,
      input.toolsEnabled,
      schemaTokens,
      input.session,
    );
  }
  const totalPruned = compactedTools.prunedToolResults + compactedTools.dehydratedDrafts + compactedTools.foldedStaleReads;
  if (estimatedAfter >= estimatedBefore && totalPruned === 0) return null;
  const savingsRatio = estimatedBefore > 0 ? (estimatedBefore - estimatedAfter) / estimatedBefore : 0;
  if (savingsRatio < 0.1 && pressure < input.maxInputTokens * 0.95) return null;
  input.session.metadata = {
    ...(input.session.metadata || {}),
    conversation_context_compaction_count: input.compactionCount + 1,
    conversation_loop_context_snapshot: {
      schema_version: 1,
      snapshot_id: snapshotId,
      created_at: new Date().toISOString(),
      reason: "provider_loop_context_pressure",
      estimated_tokens_before: estimatedBefore,
      estimated_tokens_after: estimatedAfter,
      reported_input_tokens: input.reportedInputTokens,
      pruned_tool_result_count: totalPruned,
      dehydrated_draft_count: compactedTools.dehydratedDrafts,
      folded_stale_read_count: compactedTools.foldedStaleReads,
      action_id: locator.action_id,
      digest: locator.digest,
      summary,
    },
  };
  saveTurnSession(input.session);
  return {
    snapshotId,
    history,
    estimatedTokensBefore: estimatedBefore,
    estimatedTokensAfter: estimatedAfter,
    prunedToolResults: totalPruned,
    dehydratedDrafts: compactedTools.dehydratedDrafts,
    foldedStaleReads: compactedTools.foldedStaleReads,
    summary,
  };
}
