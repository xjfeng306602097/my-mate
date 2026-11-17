import { createHash } from "node:crypto";
import { type InlineToolCallMarkup } from "./provider-inline-tool-calls.js";

import { getProviderDescriptor, type OpenAiToolSchemaDialect } from "@my-mate/shared-types/provider-descriptor";

import { appendProviderImageInput } from "./conversation-image-evidence.js";

import { getConversationToolDefinitions, type ConversationToolCall } from "./conversation-tools.js";

import type { ProviderConnectionRecord, SessionRecord } from "./types.js";

import { isPlainObject } from "./utils.js";

import { nativeWebSearchEnabled, readNativeWebSearchReceipt, type NativeWebSearchReceipt } from "./provider-native-web-search.js";

import type { ConversationFinishReason, ProviderConversationMessage } from './conversation-provider.js';



export function resolveOpenAiToolSchemaDialect(
  connection: ProviderConnectionRecord,
  model: string,
): OpenAiToolSchemaDialect {
  const configured = connection.metadata?.openai_tool_schema_dialect;
  if (configured === "moonshot" || configured === "standard") return configured;
  const identity = [connection.provider, connection.base_url || "", model].join(" ").toLowerCase();
  if (/\b(?:kimi|moonshot)\b/u.test(identity)) return "moonshot";
  return getProviderDescriptor(connection.agent_runtime)?.openai_tool_schema_dialect || "standard";
}

export function assertSelectedModelUsed(requestedModel: string, responseModel: string | null): void {
  if (!responseModel || responseModel === requestedModel) return;
  throw Object.assign(new Error(
    `未使用所选模型：请求 ${requestedModel}，Provider 实际返回 ${responseModel}。`,
  ), {
    code: "conversation_provider_model_mismatch",
    requested_model: requestedModel,
    response_model: responseModel,
  });
}

export function orderedProviderToolDefinitions(
  workspaceId?: string,
  allowedToolNames?: Iterable<string>,
  session?: SessionRecord | string,
): ReturnType<typeof getConversationToolDefinitions> {
  const names = allowedToolNames ? [...allowedToolNames] : undefined;
  const definitions = getConversationToolDefinitions(workspaceId, names, session);
  // Caller order is preserved on purpose: tool_search discoveries are appended,
  // so each round's tool list is a prefix of the next and the cache carries over.
  const order = new Map((names || definitions.map((tool) => tool.name).sort()).map((name, index) => [name, index]));
  return definitions.sort((left, right) => order.get(left.name)! - order.get(right.name)!);
}

/**
 * Protocol-tagged provider reasoning, stored verbatim so it can be replayed
 * unmodified. Anthropic: `thinking` (with signature) / `redacted_thinking`.
 * OpenAI Responses: `reasoning` items (id, summary, encrypted_content).
 */
export interface ReasoningBlock {
  protocol: "anthropic-messages" | "openai-responses";
  block: Record<string, unknown>;
}

export interface ProviderReasoningSettings {
  /** Anthropic: `enabled` (needs budget_tokens) or `adaptive`. */
  thinkingType?: "enabled" | "adaptive";
  budgetTokens?: number;
  effort?: string;
  summary?: string;
}

/**
 * Opt-in via connection `metadata.reasoning` (object or `true`):
 * `{ type?: "enabled"|"adaptive", budget_tokens?: number, effort?: string, summary?: string }`.
 */
export function resolveReasoningSettings(
  connection: Pick<ProviderConnectionRecord, "metadata">,
): ProviderReasoningSettings | null {
  const raw = isPlainObject(connection.metadata) ? connection.metadata.reasoning : undefined;
  if (raw === true) return {};
  if (!isPlainObject(raw)) return null;
  const budget = typeof raw.budget_tokens === "number" && Number.isInteger(raw.budget_tokens) && raw.budget_tokens >= 1024
    ? raw.budget_tokens : undefined;
  return {
    ...(raw.type === "adaptive" ? { thinkingType: "adaptive" as const } : budget ? { thinkingType: "enabled" as const } : {}),
    ...(budget ? { budgetTokens: budget } : {}),
    ...(typeof raw.effort === "string" && raw.effort ? { effort: raw.effort } : {}),
    ...(typeof raw.summary === "string" && raw.summary ? { summary: raw.summary } : {}),
  };
}

/** Anthropic `thinking` request param, or undefined when off / not satisfiable. */
export function anthropicThinkingParam(
  settings: ProviderReasoningSettings | null,
  maxTokens: number,
): Record<string, unknown> | undefined {
  if (!settings?.thinkingType) return undefined;
  if (settings.thinkingType === "adaptive") return { type: "adaptive" };
  const budget = Math.min(settings.budgetTokens || 0, maxTokens - 1);
  return budget >= 1024 ? { type: "enabled", budget_tokens: budget } : undefined;
}

/** Stateless Responses reasoning round-trip params (spread into the request body). */
export function openAiResponsesReasoningParams(settings: ProviderReasoningSettings | null): Record<string, unknown> {
  if (!settings) return {};
  const reasoning = {
    ...(settings.effort ? { effort: settings.effort } : {}),
    ...(settings.summary ? { summary: settings.summary } : {}),
  };
  return {
    store: false,
    include: ["reasoning.encrypted_content"],
    ...(Object.keys(reasoning).length ? { reasoning } : {}),
  };
}

/**
 * Anthropic rejects a thinking-enabled request whose assistant tool_use turn
 * lacks its original thinking block (e.g. a reconstructed checkpoint turn).
 * Such histories must be sent with thinking disabled.
 */
export function anthropicThinkingReplayable(messages: ProviderConversationMessage[]): boolean {
  return messages.every((message) => message.role !== "assistant" || !("toolCalls" in message) ||
    (message.syntheticCheckpointReplay !== true && reasoningBlocksFor(message.reasoningBlocks, "anthropic-messages").length > 0));
}

export function readAnthropicReasoningBlocks(content: unknown[]): ReasoningBlock[] {
  const toBlock = (block: Record<string, unknown>): ReasoningBlock => ({ protocol: "anthropic-messages", block });
  return content.flatMap((raw): ReasoningBlock[] => {
    if (!isPlainObject(raw)) return [];
    if (raw.type === "thinking" && typeof raw.thinking === "string") {
      return [{ protocol: "anthropic-messages" as const, block: { type: "thinking", thinking: raw.thinking, signature: typeof raw.signature === "string" ? raw.signature : "" } }];
    }
    if (raw.type === "redacted_thinking" && typeof raw.data === "string") {
      return [{ protocol: "anthropic-messages" as const, block: { type: "redacted_thinking", data: raw.data } }];
    }
    return [];
  });
}

export function readOpenAiReasoningItem(raw: unknown): ReasoningBlock | null {
  if (!isPlainObject(raw) || raw.type !== "reasoning") return null;
  return {
    protocol: "openai-responses",
    block: {
      type: "reasoning",
      ...(typeof raw.id === "string" ? { id: raw.id } : {}),
      summary: Array.isArray(raw.summary) ? raw.summary : [],
      ...(typeof raw.encrypted_content === "string" ? { encrypted_content: raw.encrypted_content } : {}),
    },
  };
}

export function reasoningBlocksFor(
  blocks: ReasoningBlock[] | undefined,
  protocol: ReasoningBlock["protocol"],
): Array<Record<string, unknown>> {
  return (blocks || []).filter((item) => item.protocol === protocol).map((item) => item.block);
}

export function parseStoredReasoningBlocks(value: unknown): ReasoningBlock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => isPlainObject(item) && isPlainObject(item.block) &&
    (item.protocol === "anthropic-messages" || item.protocol === "openai-responses")
    ? [{ protocol: item.protocol, block: item.block } as ReasoningBlock] : []);
}

export function readAnthropicText(body: unknown): {
  reasoningBlocks?: ReasoningBlock[];
  reasoningContent?: string;
  text: string;
  responseModel: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  finishReason: ConversationFinishReason;
  toolCalls: ConversationToolCall[];
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
} {
  const value = body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {};
  const content = Array.isArray(value.content) ? value.content : [];
  const text = content
    .map((block) => block && typeof block === "object" && !Array.isArray(block) && (block as Record<string, unknown>).type === "text"
      ? String((block as Record<string, unknown>).text || "")
      : "")
    .filter(Boolean)
    .join("\n");
  const toolCalls = content.flatMap((block) => {
    if (!block || typeof block !== "object" || Array.isArray(block)) return [];
    const value = block as Record<string, unknown>;
    if (value.type !== "tool_use" || typeof value.id !== "string" || typeof value.name !== "string") return [];
    const args = value.input && typeof value.input === "object" && !Array.isArray(value.input)
      ? value.input as Record<string, unknown>
      : {};
    return [{ id: value.id, name: value.name, arguments: args }];
  });
  const usage = value.usage && typeof value.usage === "object" && !Array.isArray(value.usage)
    ? value.usage as Record<string, unknown>
    : {};
  const reasoningBlocks = readAnthropicReasoningBlocks(content);
  const reasoningContent = reasoningBlocks.map((item) => String(item.block.thinking || "")).join("");
  return {
    text,
    ...(reasoningBlocks.length ? { reasoningBlocks } : {}),
    ...(reasoningContent ? { reasoningContent } : {}),
    responseModel: typeof value.model === "string" && value.model.trim() ? value.model.trim() : null,
    inputTokens: typeof usage.input_tokens === "number" ? usage.input_tokens : null,
    outputTokens: typeof usage.output_tokens === "number" ? usage.output_tokens : null,
    cacheReadTokens: typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : null,
    cacheWriteTokens: typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : null,
    reasoningTokens: null,
    finishReason: normalizeAnthropicFinishReason(value.stop_reason),
    toolCalls,
  };
}

export function readOpenAiText(body: unknown): {
  text: string;
  responseModel: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  finishReason: ConversationFinishReason;
  toolCalls: ConversationToolCall[];
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  reasoningContent?: string;
} {
  const value = body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {};
  const choices = Array.isArray(value.choices) ? value.choices : [];
  const first = choices[0] && typeof choices[0] === "object" && !Array.isArray(choices[0])
    ? choices[0] as Record<string, unknown>
    : {};
  const message = first.message && typeof first.message === "object" && !Array.isArray(first.message)
    ? first.message as Record<string, unknown>
    : {};
  const usage = value.usage && typeof value.usage === "object" && !Array.isArray(value.usage)
    ? value.usage as Record<string, unknown>
    : {};
  const text = typeof message.content === "string" ? message.content : "";
  const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const promptDetails = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object" && !Array.isArray(usage.prompt_tokens_details)
    ? usage.prompt_tokens_details as Record<string, unknown>
    : {};
  const completionDetails = usage.completion_tokens_details && typeof usage.completion_tokens_details === "object" && !Array.isArray(usage.completion_tokens_details)
    ? usage.completion_tokens_details as Record<string, unknown>
    : {};
  const toolCalls = rawToolCalls.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const call = item as Record<string, unknown>;
    const fn = call.function && typeof call.function === "object" && !Array.isArray(call.function)
      ? call.function as Record<string, unknown>
      : {};
    if (typeof call.id !== "string" || typeof fn.name !== "string") return [];
    return [{
      id: call.id,
      name: fn.name,
      arguments: parseToolArguments(fn.arguments),
    }];
  });
  return {
    text,
    responseModel: typeof value.model === "string" && value.model.trim() ? value.model.trim() : null,
    inputTokens: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : null,
    outputTokens: typeof usage.completion_tokens === "number" ? usage.completion_tokens : null,
    cacheReadTokens: openAiChatCachedTokens(usage),
    cacheWriteTokens: null,
    reasoningTokens: typeof completionDetails.reasoning_tokens === "number" ? completionDetails.reasoning_tokens : null,
    reasoningContent: typeof message.reasoning_content === "string" ? message.reasoning_content : "",
    finishReason: normalizeOpenAiFinishReason(first.finish_reason),
    toolCalls,
  };
}

export function readOpenAiResponse(body: unknown): ProviderRoundResult {
  const value = body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {};
  const output = Array.isArray(value.output) ? value.output : [];
  const textParts: string[] = [];
  let refusal = false;
  const toolCalls: ConversationToolCall[] = [];
  const reasoningBlocks: ReasoningBlock[] = [];
  for (const rawItem of output) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
    const item = rawItem as Record<string, unknown>;
    const reasoningItem = readOpenAiReasoningItem(item);
    if (reasoningItem) reasoningBlocks.push(reasoningItem);
    if (item.type === "message") {
      const content = Array.isArray(item.content) ? item.content : [];
      for (const rawPart of content) {
        if (!rawPart || typeof rawPart !== "object" || Array.isArray(rawPart)) continue;
        const part = rawPart as Record<string, unknown>;
        if (part.type === "output_text" && typeof part.text === "string") textParts.push(part.text);
        if (part.type === "refusal" && typeof part.refusal === "string") {
          refusal = true;
          textParts.push(part.refusal);
        }
      }
    }
    if (item.type === "function_call" && typeof item.name === "string") {
      const callId = typeof item.call_id === "string" && item.call_id.trim()
        ? item.call_id
        : typeof item.id === "string" ? item.id : "";
      if (callId) {
        toolCalls.push({
          id: callId,
          name: item.name,
          arguments: parseToolArguments(item.arguments),
        });
      }
    }
  }
  if (!textParts.length && typeof value.output_text === "string") textParts.push(value.output_text);
  const usage = value.usage && typeof value.usage === "object" && !Array.isArray(value.usage)
    ? value.usage as Record<string, unknown>
    : {};
  const incomplete = value.incomplete_details && typeof value.incomplete_details === "object" && !Array.isArray(value.incomplete_details)
    ? value.incomplete_details as Record<string, unknown>
    : {};
  const inputDetails = usage.input_tokens_details && typeof usage.input_tokens_details === "object" && !Array.isArray(usage.input_tokens_details)
    ? usage.input_tokens_details as Record<string, unknown>
    : {};
  const outputDetails = usage.output_tokens_details && typeof usage.output_tokens_details === "object" && !Array.isArray(usage.output_tokens_details)
    ? usage.output_tokens_details as Record<string, unknown>
    : {};
  const finishReason: ConversationFinishReason = refusal || incomplete.reason === "content_filter"
    ? "content_filter"
    : incomplete.reason === "max_output_tokens"
      ? "length"
      : value.status === "completed"
        ? toolCalls.length ? "tool_calls" : "stop"
        : "unknown";
  return {
    text: textParts.join(""),
    nativeWebSearch: readNativeWebSearchReceipt(body),
    responseModel: typeof value.model === "string" && value.model.trim() ? value.model.trim() : null,
    inputTokens: typeof usage.input_tokens === "number" ? usage.input_tokens : null,
    outputTokens: typeof usage.output_tokens === "number" ? usage.output_tokens : null,
    cacheReadTokens: typeof inputDetails.cached_tokens === "number" ? inputDetails.cached_tokens : null,
    cacheWriteTokens: null,
    reasoningTokens: typeof outputDetails.reasoning_tokens === "number" ? outputDetails.reasoning_tokens : null,
    finishReason,
    toolCalls,
    ...(reasoningBlocks.length ? { reasoningBlocks } : {}),
  };
}

export function normalizeAnthropicFinishReason(value: unknown): ConversationFinishReason {
  if (value === "max_tokens") return "length";
  if (value === "tool_use") return "tool_calls";
  if (value === "refusal") return "content_filter";
  if (value === "end_turn" || value === "stop_sequence" || value === "stop") return "stop";
  return "unknown";
}

export function normalizeOpenAiFinishReason(value: unknown): ConversationFinishReason {
  if (value === "length" || value === "max_tokens") return "length";
  if (value === "tool_calls" || value === "function_call") return "tool_calls";
  if (value === "content_filter" || value === "refusal") return "content_filter";
  if (value === "stop" || value === "end_turn") return "stop";
  return "unknown";
}

export function parseToolArguments(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return { _invalid_json: value };
  }
}

export function isDeepSeekThinkingModel(model: string, provider?: string): boolean {
  const identity = `${provider || ""} ${model}`.toLowerCase();
  return /\bdeepseek\b/u.test(identity) && /(?:flash|reasoner|pro)/u.test(identity);
}

export function hasSyntheticCheckpointReplay(messages: ProviderConversationMessage[]): boolean {
  return messages.some((message) =>
    message.role === "assistant" &&
    "toolCalls" in message &&
    message.syntheticCheckpointReplay === true,
  );
}

export function replayCheckpointAsEvidence(
  messages: ProviderConversationMessage[],
  model: string,
  provider?: string,
): boolean {
  return hasSyntheticCheckpointReplay(messages) || isDeepSeekThinkingModel(model, provider);
}

export async function readSseEvents(
  response: Response,
  onEvent: (event: Record<string, unknown>) => void | Promise<void>,
): Promise<number> {
  if (!response.body) throw new Error("Conversation Provider returned an empty stream.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let malformedFrames = 0;

  const consumeBlock = async (block: string): Promise<boolean> => {
    const data = block
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
      .trim();
    if (!data) return false;
    if (data === "[DONE]") return true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data) as unknown;
    } catch (error) {
      if (error instanceof SyntaxError) {
        malformedFrames += 1;
        return false;
      }
      throw error;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const event = parsed as Record<string, unknown>;
      await onEvent(event);
      return event.type === "message_stop" ||
        (["response.completed", "response.incomplete"].includes(String(event.type)) && isPlainObject(event.response));
    }
    return false;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const blocks = buffer.split(/\r?\n\r?\n/u);
      buffer = blocks.pop() || "";
      for (const block of blocks) if (await consumeBlock(block)) return malformedFrames;
      if (done) break;
    }
    if (buffer.trim()) await consumeBlock(buffer);
    return malformedFrames;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function throwIfProviderStreamError(event: Record<string, unknown>): void {
  const type = typeof event.type === "string" ? event.type : "";
  const raw = type === "error" ? (event.error || event) : event.error;
  if (!raw) return;
  const detail = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : { message: String(raw) };
  const providerCode = typeof detail.type === "string"
    ? detail.type
    : typeof detail.code === "string"
      ? detail.code
      : null;
  const message = typeof detail.message === "string" && detail.message.trim()
    ? detail.message.trim()
    : "Provider returned an error event after accepting the stream.";
  throw Object.assign(new Error(`Conversation Provider stream failed${providerCode ? ` (${providerCode})` : ""}: ${message}`), {
    code: "conversation_provider_stream_error",
    provider_error_code: providerCode,
  });
}

export interface ProviderRoundResult {
  stream_timing?: {
    first_content_ms: number | null;
    first_reasoning_ms: number | null;
    stream_callback_ms: number;
    stream_chunks: number;
    stream_characters: number;
  };
  text: string;
  responseModel: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  finishReason: ConversationFinishReason;
  toolCalls: ConversationToolCall[];
  nativeWebSearch?: NativeWebSearchReceipt;
  nativeWebSearchOffered?: boolean;
  compatibilityRetries?: number;
  reasoningOutputCharacters?: number;
  malformedSseFrames?: number;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  reasoningTokens?: number | null;
  reasoningContent?: string;
  /** Protocol-tagged reasoning blocks (Anthropic thinking / Responses reasoning items), replayed verbatim. */
  reasoningBlocks?: ReasoningBlock[];
  /** DeepSeek thinking mode rejects forced tool_choice; remember this for later rounds. */
  requiredToolChoiceOmitted?: boolean;
  /**
   * The reply text carried DSML tool-call markup. "parsed": it became real
   * tool calls; "tools_closed": this round offered no tools, so the calls were
   * dropped; "malformed": the markup could not be read. The markup itself is
   * never part of `text`.
   */
  inlineToolCallMarkup?: InlineToolCallMarkup | "tools_closed";
}

function connectionHost(connection: Pick<ProviderConnectionRecord, "base_url">): string {
  try {
    return new URL(String(connection.base_url || "")).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * OpenAI routes requests that share `prompt_cache_key` to the same cache
 * shard, which raises hit rates for long sessions. Only the official endpoint
 * gets it by default because other compatible gateways may reject unknown
 * fields; `metadata.prompt_cache` overrides in both directions.
 */
export function openAiPromptCacheKey(
  connection: Pick<ProviderConnectionRecord, "provider" | "base_url" | "metadata">,
  sessionId: string,
): string | undefined {
  const configured = isPlainObject(connection.metadata) ? connection.metadata.prompt_cache : undefined;
  const enabled = typeof configured === "boolean"
    ? configured
    : connection.provider.trim().toLowerCase() === "openai" || connectionHost(connection) === "api.openai.com";
  if (!enabled || !sessionId.trim()) return undefined;
  return `my-mate-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;
}

/**
 * Cached prompt tokens across OpenAI-compatible dialects: OpenAI reports
 * prompt_tokens_details.cached_tokens, DeepSeek reports prompt_cache_hit_tokens,
 * Moonshot/Kimi reports a top-level cached_tokens.
 */
export function openAiChatCachedTokens(usage: Record<string, unknown>): number | null {
  const details = isPlainObject(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
  for (const value of [details.cached_tokens, usage.prompt_cache_hit_tokens, usage.cached_tokens]) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

/**
 * Anthropic caches only up to explicit `cache_control` breakpoints. Enabled
 * by default for the official endpoint; compatible gateways vary in how they
 * treat the field, so they opt in with `metadata.prompt_cache = true`.
 * `metadata.prompt_cache = false` disables it everywhere.
 */
export function anthropicPromptCacheEnabled(connection: Pick<ProviderConnectionRecord, "provider" | "base_url" | "metadata">): boolean {
  const configured = isPlainObject(connection.metadata) ? connection.metadata.prompt_cache : undefined;
  if (typeof configured === "boolean") return configured;
  return connection.provider.trim().toLowerCase() === "anthropic" || connectionHost(connection) === "api.anthropic.com";
}

/**
 * Two breakpoints: the system block (covers tools + system, the stable
 * prefix) and the final message block (a rolling breakpoint, so each tool
 * round reads the prefix the previous round wrote).
 */
export function anthropicCachedRequestParts(
  system: string,
  messages: Array<Record<string, unknown>>,
): { system: Array<Record<string, unknown>>; messages: Array<Record<string, unknown>> } {
  const ephemeral = { type: "ephemeral" };
  const cachedMessages = messages.map((message) => ({ ...message }));
  const last = cachedMessages.at(-1);
  if (last) {
    const blocks = typeof last.content === "string"
      ? [{ type: "text", text: last.content }]
      : Array.isArray(last.content) ? last.content.map((block) => ({ ...(block as Record<string, unknown>) })) : [];
    // Empty text blocks cannot carry cache_control; leave such messages untouched.
    const target = [...blocks].reverse().find((block) => block.type !== "text" || String(block.text || "").length > 0);
    if (target) {
      target.cache_control = ephemeral;
      last.content = blocks;
    }
  }
  return { system: system ? [{ type: "text", text: system, cache_control: ephemeral }] : [], messages: cachedMessages };
}

export function anthropicMessages(messages: ProviderConversationMessage[], imageInput: Array<Record<string, unknown>> = [], options: { replayThinking?: boolean } = {}): Array<Record<string, unknown>> {
  return appendProviderImageInput(messages.map((message) => {
    if (message.role === "tool_results") {
      return {
        role: "user",
        content: message.results.map((result) => ({
          type: "tool_result",
          tool_use_id: result.tool_call_id,
          content: JSON.stringify({ action_id: result.action_id, ...result.content }),
          is_error: result.is_error,
        })),
      };
    }
    if (message.role === "assistant" && "toolCalls" in message) {
      return {
        role: "assistant",
        content: [
          // Thinking blocks must precede tool_use, unmodified, while thinking is on.
          ...(options.replayThinking && !message.syntheticCheckpointReplay
            ? reasoningBlocksFor(message.reasoningBlocks, "anthropic-messages") : []),
          ...(message.content ? [{ type: "text", text: message.content }] : []),
          ...message.toolCalls.map((call) => ({
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: call.arguments,
          })),
        ],
      };
    }
    return { role: message.role, content: message.content };
  }), imageInput);
}

export function openAiMessages(
  messages: ProviderConversationMessage[],
  options: {
    emptyAssistantToolContent?: boolean;
    checkpointReplayAsEvidence?: boolean;
    forceCheckpointEvidence?: boolean;
    imageInput?: Array<Record<string, unknown>>;
  } = {},
): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (
      options.checkpointReplayAsEvidence &&
      message.role === "assistant" &&
      "toolCalls" in message &&
      message.syntheticCheckpointReplay === true
    ) {
      const next = messages[index + 1];
      if (message.reasoningContent && !options.forceCheckpointEvidence) {
        result.push({
          role: "assistant",
          content: message.content || "",
          reasoning_content: message.reasoningContent,
          tool_calls: message.toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          })),
        });
        if (next?.role === "tool_results") {
          result.push(...next.results.map((toolResult) => ({
            role: "tool",
            tool_call_id: toolResult.tool_call_id,
            content: JSON.stringify({ action_id: toolResult.action_id, ...toolResult.content }),
          })));
          index += 1;
        }
      } else {
        if (next?.role === "tool_results") index += 1;
        result.push({ role: "user", content: "Persisted checkpoint evidence from completed Control Plane actions:\n" + JSON.stringify(next?.role === "tool_results" ? next.results : []) });
      }
      continue;
    }
    if (message.role === "tool_results") {
      result.push(...message.results.map((toolResult) => ({
        role: "tool",
        tool_call_id: toolResult.tool_call_id,
        content: JSON.stringify({ action_id: toolResult.action_id, ...toolResult.content }),
      })));
      continue;
    }
    if (message.role === "assistant" && "toolCalls" in message) {
      result.push({
        role: "assistant",
        content: message.content || (options.emptyAssistantToolContent ? "" : null),
        ...(message.reasoningContent ? { reasoning_content: message.reasoningContent } : {}),
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      });
      continue;
    }
    if (message.role === "assistant" && message.reasoningContent) {
      // Reasoning models in thinking mode require the assistant's
      // reasoning_content to be passed back verbatim on the next request,
      // including for plain (non-tool-call) assistant turns. The camelCase
      // field must be mapped to the wire-level snake_case here, otherwise the
      // gateway rejects the continuation with "reasoning_content must be
      // passed back to the API".
      result.push({
        role: "assistant",
        content: message.content,
        reasoning_content: message.reasoningContent,
      });
      continue;
    }
    result.push({ role: message.role, content: message.content });
  }
  return appendProviderImageInput(result, options.imageInput || []);
}

export function openAiResponseInput(
  messages: ProviderConversationMessage[],
  options: { checkpointReplayAsEvidence?: boolean; imageInput?: Array<Record<string, unknown>>; replayReasoning?: boolean } = {},
): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (
      options.checkpointReplayAsEvidence &&
      message.role === "assistant" &&
      "toolCalls" in message &&
      message.syntheticCheckpointReplay === true
    ) {
      const next = messages[index + 1];
      if (next?.role === "tool_results") index += 1;
      result.push({ type: "message", role: "user", content: "Persisted checkpoint evidence from completed Control Plane actions:\n" + JSON.stringify(next?.role === "tool_results" ? next.results : []) });
      continue;
    }
    if (message.role === "tool_results") {
      result.push(...message.results.map((toolResult) => ({
        type: "function_call_output",
        call_id: toolResult.tool_call_id,
        output: JSON.stringify({ action_id: toolResult.action_id, ...toolResult.content }),
      })));
      continue;
    }
    if (message.role === "assistant" && "toolCalls" in message) {
      if (options.replayReasoning && !message.syntheticCheckpointReplay) {
        result.push(...reasoningBlocksFor(message.reasoningBlocks, "openai-responses"));
      }
      if (message.content) result.push({ type: "message", role: "assistant", content: message.content });
      result.push(...message.toolCalls.map((call) => ({
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.arguments),
      })));
      continue;
    }
    result.push({ type: "message", role: message.role, content: message.content });
  }
  return appendProviderImageInput(result, options.imageInput || []);
}

export function moonshotCompatibleSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(moonshotCompatibleSchema);
  if (!value || typeof value !== "object") return value;
  const source = value as Record<string, unknown>;
  const alternatives = Array.isArray(source.anyOf)
    ? source.anyOf
    : Array.isArray(source.oneOf)
      ? source.oneOf
      : null;
  if (alternatives) {
    const base = Object.fromEntries(Object.entries(source).filter(([key]) => key !== "anyOf" && key !== "oneOf"));
    return {
      anyOf: alternatives.map((alternative) => {
        const branch = alternative && typeof alternative === "object" && !Array.isArray(alternative)
          ? alternative as Record<string, unknown>
          : {};
        const properties = base.properties && branch.properties &&
          typeof base.properties === "object" && typeof branch.properties === "object"
          ? { ...(base.properties as Record<string, unknown>), ...(branch.properties as Record<string, unknown>) }
          : branch.properties || base.properties;
        const required = [...new Set([
          ...(Array.isArray(base.required) ? base.required : []),
          ...(Array.isArray(branch.required) ? branch.required : []),
        ])];
        return moonshotCompatibleSchema({
          ...base,
          ...branch,
          ...(properties ? { properties } : {}),
          ...(required.length ? { required } : {}),
        });
      }),
    };
  }
  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(source)) {
    if (key === "type" && Array.isArray(nested)) {
      const concrete = nested.filter((item) => item !== "null");
      result.type = concrete.length === 1 ? concrete[0] : concrete;
      continue;
    }
    result[key] = moonshotCompatibleSchema(nested);
  }
  if (Array.isArray(result.enum) && !Array.isArray(result.type)) {
    result.enum = result.enum.filter((item) => item !== null);
    if (!(result.enum as unknown[]).length) delete result.enum;
  }
  if (result.default === null && result.type !== "null") delete result.default;
  return result;
}

export function openAiToolDefinitions(
  workspaceId?: string,
  allowedToolNames?: Iterable<string>,
  dialect: OpenAiToolSchemaDialect = "standard",
  sessionId?: string,
): Array<Record<string, unknown>> {
  return orderedProviderToolDefinitions(workspaceId, allowedToolNames, sessionId).map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: dialect === "moonshot" ? moonshotCompatibleSchema(tool.input_schema) : tool.input_schema,
    },
  }));
}

export function openAiResponseToolDefinitions(
  workspaceId?: string,
  allowedToolNames?: Iterable<string>,
  dialect: OpenAiToolSchemaDialect = "standard",
  sessionId?: string,
): Array<Record<string, unknown>> {
  return orderedProviderToolDefinitions(workspaceId, allowedToolNames, sessionId).map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: dialect === "moonshot" ? moonshotCompatibleSchema(tool.input_schema) : tool.input_schema,
  }));
}

export function providerRequestTools(input: {
  connection: ProviderConnectionRecord;
  model: string;
  workspaceId: string;
  sessionId: string;
  toolsEnabled: boolean;
  allowedToolNames?: Iterable<string>;
  requiredToolName?: string;
  maxNativeWebSearchCalls?: number;
  onToolSchema?: (names: string[], tokens: number, preparationMs: number) => void;
}): Array<Record<string, unknown>> | undefined {
  const preparationStarted = performance.now();
  const names = input.requiredToolName && input.connection.provider.trim().toLowerCase() === "opencode-go"
    ? [input.requiredToolName]
    : input.allowedToolNames;
  const dialect = resolveOpenAiToolSchemaDialect(input.connection, input.model);
  let tools: Array<Record<string, unknown>> = !input.toolsEnabled ? [] : input.connection.protocol === "anthropic-messages"
    ? orderedProviderToolDefinitions(input.workspaceId, names, input.sessionId)
    : input.connection.protocol === "openai-responses"
      ? openAiResponseToolDefinitions(input.workspaceId, names, dialect, input.sessionId)
      : openAiToolDefinitions(input.workspaceId, names, dialect, input.sessionId);
  if (nativeWebSearchEnabled(input.connection) && !input.requiredToolName && (input.maxNativeWebSearchCalls || 0) > 0 &&
    tools.some(tool => tool.type === "function" && tool.name === "web_search")) {
    tools = [...tools.filter(tool => tool.name !== "web_search"), { type: "web_search" }];
  }
  input.onToolSchema?.(tools.map((tool) => String(tool.name || (tool.function as Record<string, unknown> | undefined)?.name || tool.type)),
    tools.length ? Math.ceil(JSON.stringify(tools).length / 4) + 64 : 0, performance.now() - preparationStarted);
  return input.toolsEnabled ? tools : undefined;
}
