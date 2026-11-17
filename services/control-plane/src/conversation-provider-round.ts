import { createInlineToolCallStreamFilter, parseInlineToolCalls } from "./provider-inline-tool-calls.js";
import { lifecycleEvent } from "./lifecycle-tracing.js";
import { traceProviderRound } from "./conversation-provider-tracing.js";

import { resolveProviderModelLimits } from "./provider-connection-store.js";

import { getProviderDescriptor } from "@my-mate/shared-types/provider-descriptor";

import { prepareProviderImageInput } from "./conversation-image-evidence.js";

import { type ConversationToolCall } from "./conversation-tools.js";

import type { ProviderConnectionRecord } from "./types.js";

import { nativeWebSearchCitationSuffix, nativeWebSearchReceiptIsUsable, type NativeWebSearchReceipt } from "./provider-native-web-search.js";

import type { ProviderConversationMessage, ConversationFinishReason } from './conversation-provider.js';

import type { ProviderRoundResult } from './conversation-provider-wire.js';

import {
  providerRequestTools,
  anthropicCachedRequestParts,
  anthropicMessages,
  anthropicPromptCacheEnabled,
  openAiChatCachedTokens,
  openAiPromptCacheKey,
  isDeepSeekThinkingModel,
  readSseEvents,
  throwIfProviderStreamError,
  assertSelectedModelUsed,
  normalizeAnthropicFinishReason,
  parseToolArguments,
  openAiResponseInput,
  readOpenAiResponse,
  openAiMessages,
  replayCheckpointAsEvidence,
  hasSyntheticCheckpointReplay,
  normalizeOpenAiFinishReason,
  readAnthropicText,
  readOpenAiText,
  resolveReasoningSettings,
  anthropicThinkingParam,
  anthropicThinkingReplayable,
  readAnthropicReasoningBlocks,
  openAiResponsesReasoningParams,
  readOpenAiReasoningItem,
  type ReasoningBlock,
} from './conversation-provider-wire.js';

import {
  providerUrl,
  fetchProviderResponse,
  conversationSignal,
  rejectsThinkingToolChoice,
  providerHttpFailure,
  openAiCompatibleHeaders,
  rejectsThinkingReasoningContinuation,
} from './conversation-provider-http.js';



function anthropicRequestParts(
  connection: ProviderConnectionRecord,
  system: string,
  messages: Array<Record<string, unknown>>,
): { system: string | Array<Record<string, unknown>>; messages: Array<Record<string, unknown>> } {
  return anthropicPromptCacheEnabled(connection) ? anthropicCachedRequestParts(system, messages) : { system, messages };
}

export function streamProviderRound(input: Parameters<typeof streamProviderRoundImpl>[0]): Promise<ProviderRoundResult> {
  const started = performance.now();
  const timing: NonNullable<ProviderRoundResult["stream_timing"]> = {
    first_content_ms: null, first_reasoning_ms: null, stream_callback_ms: 0, stream_chunks: 0, stream_characters: 0,
  };
  const callback = async (execute: () => void | Promise<void>) => {
    const start = performance.now();
    try { await execute(); } finally { timing.stream_callback_ms += performance.now() - start; }
  };
  return traceProviderRound(input, async () => {
    try {
      const result = await streamProviderRoundImpl({ ...input,
        onDelta: async text => {
          if (text && timing.first_content_ms === null) {
            timing.first_content_ms = performance.now() - started;
            lifecycleEvent("gen_ai.first_output");
          }
          timing.stream_chunks++;
          timing.stream_characters += text.length;
          await callback(() => input.onDelta(text));
        },
        onReasoningDelta: async text => {
          if (text && timing.first_reasoning_ms === null) {
            timing.first_reasoning_ms = performance.now() - started;
            lifecycleEvent("gen_ai.first_reasoning");
          }
          await callback(() => input.onReasoningDelta?.(text));
        },
      });
      return { ...result, stream_timing: timing };
    } catch (error) {
      if (error && typeof error === "object") Object.assign(error, { provider_stream_timing: timing });
      throw error;
    } finally {
      lifecycleEvent("my_mate.stream.timing", Object.fromEntries(Object.entries(timing)
        .filter(([, value]) => value !== null).map(([key, value]) => [`my_mate.${key}`, value!])));
    }
  });
}

async function streamProviderRoundImpl(input: {
  connection: ProviderConnectionRecord;
  apiKey: string;
  sessionId: string;
  model: string;
  system: string;
  history: ProviderConversationMessage[];
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  onDelta: (text: string) => void | Promise<void>;
  onReasoningActivity?: () => void | Promise<void>;
  onReasoningDelta?: (text: string) => void | Promise<void>;
  workspaceId: string;
  toolsEnabled: boolean;
  allowedToolNames?: Iterable<string>;
  requiredToolName?: string;
  maxNativeWebSearchCalls?: number;
  requireNativeWebEvidence?: boolean;
  omitRequiredToolChoice?: boolean;
  firstResponseTimeoutMs: number;
  maxOutputTokens?: number;
  /** Finalization rounds ask thinking-mode models (DeepSeek) to skip reasoning; retried once without it on a 4xx. */
  disableThinking?: boolean;
  /** Fired when the stream starts producing a tool call (used to avoid aborting a round that already committed to one). */
  onToolCallActivity?: () => void;
  onToolSchema?: (names: string[], tokens: number, preparationMs: number) => void;
}): Promise<ProviderRoundResult> {
  const tools = providerRequestTools(input);
  const imageInput = prepareProviderImageInput(input);
  let responseModel: string | null = null;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let cacheReadTokens: number | null = null;
  let cacheWriteTokens: number | null = null;
  let reasoningTokens: number | null = null;
  let finishReason: ConversationFinishReason = "unknown";
  let text = "";
  let toolCalls: ConversationToolCall[] = [];
  let nativeWebSearch: NativeWebSearchReceipt | undefined;
  let compatibilityRetries = 0;
  let requiredToolChoiceOmitted = input.omitRequiredToolChoice === true;
  let reasoningOutputCharacters = 0;
  let malformedSseFrames = 0;
  let reasoningActivityReported = false;
  let reasoningContent = "";
  let reasoningBlocks: ReasoningBlock[] = [];
  let inlineToolCallMarkup: ProviderRoundResult["inlineToolCallMarkup"];
  const bufferNativeText = tools?.some(tool => tool.type === "web_search") === true;
  const inlineFilter = createInlineToolCallStreamFilter();
  const emitVisible = async (visible: string) => {
    if (!visible) return;
    text += visible;
    if (!bufferNativeText) await input.onDelta(visible);
  };
  const emit = async (delta: string) => {
    if (!delta) return;
    await emitVisible(inlineFilter.push(delta));
  };
  const observeReasoning = async (delta: unknown) => {
    if (typeof delta !== "string" || !delta) return;
    reasoningContent += delta;
    reasoningOutputCharacters += delta.length;
    await input.onReasoningDelta?.(delta);
    if (reasoningActivityReported) return;
    reasoningActivityReported = true;
    await input.onReasoningActivity?.();
  };

  let response: Response;
  const descriptor = getProviderDescriptor(input.connection.agent_runtime);
  const modelLimits = resolveProviderModelLimits(input.connection, input.model);
  if (input.maxOutputTokens !== undefined) modelLimits.max_output_tokens = Math.min(modelLimits.max_output_tokens, input.maxOutputTokens);
  if (input.connection.protocol === "anthropic-messages") {
    const requestUrl = providerUrl(input.connection.base_url!, "/v1/messages");
    const thinking = input.disableThinking || !anthropicThinkingReplayable(input.history) ? undefined
      : anthropicThinkingParam(resolveReasoningSettings(input.connection), modelLimits.max_output_tokens);
    const requestBody = (omitRequiredToolChoice = input.omitRequiredToolChoice === true) => ({
        model: input.model,
        max_tokens: modelLimits.max_output_tokens,
        stream: true,
        ...(thinking ? { thinking } : {}),
        ...anthropicRequestParts(input.connection, input.system, anthropicMessages(input.history, imageInput, { replayThinking: !!thinking })),
        tools,
        // Extended thinking only allows tool_choice auto/none.
        tool_choice: input.requiredToolName && !omitRequiredToolChoice && !thinking
          ? { type: "tool", name: input.requiredToolName }
          : undefined,
      });
    requiredToolChoiceOmitted ||= isDeepSeekThinkingModel(input.model, input.connection.provider) || !!thinking;
    const sendRequest = (omitRequiredToolChoice = requiredToolChoiceOmitted) => fetchProviderResponse(input.fetchImpl, requestUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": input.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(requestBody(omitRequiredToolChoice)),
      signal: conversationSignal(input.signal),
    }, input.firstResponseTimeoutMs);
    response = await sendRequest();
    if (!response.ok && input.requiredToolName && !requiredToolChoiceOmitted && await rejectsThinkingToolChoice(response)) {
      compatibilityRetries += 1;
      requiredToolChoiceOmitted = true;
      response = await sendRequest(true);
    }
    if (!response.ok) {
      const detail = (await response.text()).replace(/\s+/gu, " ").trim().slice(0, 500);
      const failure = providerHttpFailure({ connection: input.connection, model: input.model, response, detail, imageInput: imageInput.length > 0 });
      Object.assign(failure, {
        provider_compatibility_retries: compatibilityRetries,
        reasoning_output_characters: reasoningOutputCharacters,
      });
      throw failure;
    }
    const toolCallParts = new Map<number, { id: string; name: string; argumentsJson: string; input: Record<string, unknown> }>();
    const thinkingParts = new Map<number, Record<string, unknown>>();
    malformedSseFrames += await readSseEvents(response, async (event) => {
      throwIfProviderStreamError(event);
      const type = typeof event.type === "string" ? event.type : "";
      if (type === "message_start") {
        const message = event.message && typeof event.message === "object" && !Array.isArray(event.message)
          ? event.message as Record<string, unknown>
          : {};
        const usage = message.usage && typeof message.usage === "object" && !Array.isArray(message.usage)
          ? message.usage as Record<string, unknown>
          : {};
        responseModel = typeof message.model === "string" ? message.model : responseModel;
        if (responseModel) assertSelectedModelUsed(input.model, responseModel);
        inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : inputTokens;
        cacheReadTokens = typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : cacheReadTokens;
        cacheWriteTokens = typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : cacheWriteTokens;
      }
      if (type === "content_block_delta") {
        const delta = event.delta && typeof event.delta === "object" && !Array.isArray(event.delta)
          ? event.delta as Record<string, unknown>
          : {};
        if (delta.type === "text_delta" && typeof delta.text === "string") await emit(delta.text);
        const thinkingIndex = typeof event.index === "number" ? event.index : 0;
        const thinkingPart = thinkingParts.get(thinkingIndex);
        if (thinkingPart && delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          thinkingPart.thinking = String(thinkingPart.thinking || "") + delta.thinking;
          await observeReasoning(delta.thinking);
        }
        if (thinkingPart && delta.type === "signature_delta" && typeof delta.signature === "string") {
          thinkingPart.signature = String(thinkingPart.signature || "") + delta.signature;
        }
        if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const index = typeof event.index === "number" ? event.index : 0;
          const part = toolCallParts.get(index);
          if (part) part.argumentsJson += delta.partial_json;
        }
      }
      if (type === "content_block_start") {
        const index = typeof event.index === "number" ? event.index : 0;
        const block = event.content_block && typeof event.content_block === "object" && !Array.isArray(event.content_block)
          ? event.content_block as Record<string, unknown>
          : {};
        if (block.type === "thinking") {
          thinkingParts.set(index, { type: "thinking", thinking: typeof block.thinking === "string" ? block.thinking : "", signature: typeof block.signature === "string" ? block.signature : "" });
          if (typeof block.thinking === "string" && block.thinking) await observeReasoning(block.thinking);
        }
        if (block.type === "redacted_thinking" && typeof block.data === "string") {
          thinkingParts.set(index, { type: "redacted_thinking", data: block.data });
        }
        if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
          toolCallParts.set(index, {
            id: block.id,
            name: block.name,
            argumentsJson: "",
            input: block.input && typeof block.input === "object" && !Array.isArray(block.input)
              ? block.input as Record<string, unknown>
              : {},
          });
        }
      }
      if (type === "message_delta") {
        const delta = event.delta && typeof event.delta === "object" && !Array.isArray(event.delta)
          ? event.delta as Record<string, unknown>
          : {};
        const usage = event.usage && typeof event.usage === "object" && !Array.isArray(event.usage)
          ? event.usage as Record<string, unknown>
          : {};
        outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : outputTokens;
        const normalized = normalizeAnthropicFinishReason(delta.stop_reason);
        if (normalized !== "unknown") finishReason = normalized;
      }
    });
    toolCalls = [...toolCallParts.values()].map((part) => ({
      id: part.id,
      name: part.name,
      arguments: part.argumentsJson ? parseToolArguments(part.argumentsJson) : part.input,
    }));
    reasoningBlocks = readAnthropicReasoningBlocks([...thinkingParts.entries()].sort((a, b) => a[0] - b[0]).map(([, part]) => part));
  } else if (input.connection.protocol === "openai-responses") {
    const responsesReasoning = input.disableThinking ? null : resolveReasoningSettings(input.connection);
    response = await fetchProviderResponse(input.fetchImpl, providerUrl(input.connection.base_url!, "/v1/responses"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify({
        model: input.model,
        max_output_tokens: descriptor?.max_output_tokens
          ? Math.min(modelLimits.max_output_tokens, descriptor.max_output_tokens)
          : modelLimits.max_output_tokens,
        stream: true,
        instructions: input.system,
        prompt_cache_key: openAiPromptCacheKey(input.connection, input.sessionId),
        ...openAiResponsesReasoningParams(responsesReasoning),
        input: openAiResponseInput(input.history, { imageInput, replayReasoning: !!responsesReasoning }),
        tools,
        max_tool_calls: tools?.some(tool => tool.type === "web_search") ? input.maxNativeWebSearchCalls : undefined,
        tool_choice: input.requiredToolName ? { type: "function", name: input.requiredToolName } : undefined,
      }),
      signal: conversationSignal(input.signal),
    }, input.firstResponseTimeoutMs);
    if (!response.ok) {
      const detail = (await response.text()).replace(/\s+/gu, " ").trim().slice(0, 500);
      const failure = providerHttpFailure({ connection: input.connection, model: input.model, response, detail, imageInput: imageInput.length > 0 });
      Object.assign(failure, {
        provider_compatibility_retries: compatibilityRetries,
        reasoning_output_characters: reasoningOutputCharacters,
      });
      throw failure;
    }
    const toolCallParts = new Map<number, { id: string; name: string; argumentsJson: string }>();
    const reasoningItems = new Map<number, ReasoningBlock>();
    malformedSseFrames += await readSseEvents(response, async (event) => {
      const type = typeof event.type === "string" ? event.type : "";
      if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
        await observeReasoning(event.delta);
      }
      if (type === "response.failed") {
        const failed = event.response && typeof event.response === "object" && !Array.isArray(event.response)
          ? event.response as Record<string, unknown>
          : {};
        throwIfProviderStreamError({ type: "error", error: failed.error || event.error || failed });
      }
      throwIfProviderStreamError(event);
      const responseValue = event.response && typeof event.response === "object" && !Array.isArray(event.response)
        ? event.response as Record<string, unknown>
        : null;
      if (responseValue && typeof responseValue.model === "string") {
        responseModel = responseValue.model;
        assertSelectedModelUsed(input.model, responseModel);
      }
      if (type === "response.output_text.delta" && typeof event.delta === "string") await emit(event.delta);
      if (type === "response.web_search_call.in_progress" || type === "response.web_search_call.searching") {
        await input.onReasoningActivity?.();
      }
      if (type === "response.output_item.added" || type === "response.output_item.done") {
        const index = typeof event.output_index === "number" ? event.output_index : 0;
        const item = event.item && typeof event.item === "object" && !Array.isArray(event.item)
          ? event.item as Record<string, unknown>
          : {};
        if (type === "response.output_item.done") {
          const reasoningItem = readOpenAiReasoningItem(item);
          if (reasoningItem) reasoningItems.set(index, reasoningItem);
        }
        if (item.type === "function_call") {
          const existing = toolCallParts.get(index) || { id: "", name: "", argumentsJson: "" };
          if (typeof item.call_id === "string" && item.call_id.trim()) existing.id = item.call_id;
          else if (!existing.id && typeof item.id === "string") existing.id = item.id;
          if (typeof item.name === "string") existing.name = item.name;
          if (typeof item.arguments === "string" && item.arguments) existing.argumentsJson = item.arguments;
          toolCallParts.set(index, existing);
        }
      }
      if (type === "response.function_call_arguments.delta" && typeof event.delta === "string") {
        const index = typeof event.output_index === "number" ? event.output_index : 0;
        const existing = toolCallParts.get(index) || { id: "", name: "", argumentsJson: "" };
        existing.argumentsJson += event.delta;
        toolCallParts.set(index, existing);
      }
      if (type === "response.function_call_arguments.done" && typeof event.arguments === "string") {
        const index = typeof event.output_index === "number" ? event.output_index : 0;
        const existing = toolCallParts.get(index) || { id: "", name: "", argumentsJson: "" };
        existing.argumentsJson = event.arguments;
        toolCallParts.set(index, existing);
      }
      if ((type === "response.completed" || type === "response.incomplete") && responseValue) {
        const parsed = readOpenAiResponse(responseValue);
        nativeWebSearch = parsed.nativeWebSearch;
        responseModel = parsed.responseModel || responseModel;
        inputTokens = parsed.inputTokens ?? inputTokens;
        outputTokens = parsed.outputTokens ?? outputTokens;
        cacheReadTokens = parsed.cacheReadTokens ?? cacheReadTokens;
        cacheWriteTokens = parsed.cacheWriteTokens ?? cacheWriteTokens;
        reasoningTokens = parsed.reasoningTokens ?? reasoningTokens;
        finishReason = parsed.finishReason;
        if (parsed.toolCalls.length) toolCalls = parsed.toolCalls;
        if (parsed.reasoningBlocks?.length) reasoningBlocks = parsed.reasoningBlocks;
        if (parsed.text && !text) await emit(parsed.text);
      }
    });
    if (!reasoningBlocks.length && reasoningItems.size) {
      reasoningBlocks = [...reasoningItems.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item);
    }
    if (!toolCalls.length) {
      toolCalls = [...toolCallParts.values()]
        .filter((part) => part.id && part.name)
        .map((part) => ({
          id: part.id,
          name: part.name,
          arguments: parseToolArguments(part.argumentsJson),
        }));
    }
  } else if (input.connection.protocol === "openai-compatible" || input.connection.protocol === "codex-appserver") {
    const requestUrl = providerUrl(input.connection.base_url!, "/v1/chat/completions");
    // OpenCode Go currently accepts the OpenAI-compatible request shape but
    // ignores a named function choice for some models (the response is prose
    // with finish_reason=stop). Its gateway does honor the generic required
    // choice when the required function is the only projected tool. Keep the
    // server-side required-tool contract strict while using that wire form.
    const openCodeGoRequiredTool = input.requiredToolName &&
      input.connection.provider.trim().toLowerCase() === "opencode-go"
      ? input.requiredToolName
      : null;
    let forceCheckpointEvidence = false;
    let thinkingDisabledSent = input.disableThinking === true && isDeepSeekThinkingModel(input.model, input.connection.provider);
    const requestBody = (compatibilityMode = false, omitRequiredToolChoice = input.omitRequiredToolChoice === true) => ({
        model: input.model,
        ...(thinkingDisabledSent ? { thinking: { type: "disabled" } } : {}),
        max_tokens: descriptor?.max_output_tokens
          ? Math.min(modelLimits.max_output_tokens, descriptor.max_output_tokens)
          : modelLimits.max_output_tokens,
        stream: true,
        // Some OpenAI-compatible providers reject stream_options. The shared
        // descriptor makes that exception explicit without embedding a vendor
        // name in the hot path; missing usage remains unavailable, never added
        // to an estimate.
        stream_options: compatibilityMode || descriptor?.stream_usage === false ? undefined : { include_usage: true },
        messages: openAiMessages([
          { role: "system", content: input.system },
          ...input.history,
        ] as ProviderConversationMessage[], {
          emptyAssistantToolContent: compatibilityMode,
          checkpointReplayAsEvidence: replayCheckpointAsEvidence(input.history, input.model, input.connection.provider),
          imageInput,
          forceCheckpointEvidence,
        }),
        prompt_cache_key: openAiPromptCacheKey(input.connection, input.sessionId),
        tools,
        tool_choice: input.requiredToolName && !omitRequiredToolChoice
          ? openCodeGoRequiredTool
            ? "required"
            : { type: "function", function: { name: input.requiredToolName } }
          : undefined,
      });
    const sendRequest = (compatibilityMode = false, omitRequiredToolChoice = input.omitRequiredToolChoice === true) => fetchProviderResponse(input.fetchImpl, requestUrl, {
        method: "POST",
        headers: openAiCompatibleHeaders({
          connection: input.connection,
          apiKey: input.apiKey,
          sessionId: input.sessionId,
        }),
        body: JSON.stringify(requestBody(compatibilityMode, omitRequiredToolChoice)),
        signal: conversationSignal(input.signal),
      }, input.firstResponseTimeoutMs);
    response = await sendRequest(false, requiredToolChoiceOmitted);
    if (!response.ok && thinkingDisabledSent && response.status >= 400 && response.status < 500 &&
      response.status !== 401 && response.status !== 403 && response.status !== 429) {
      // The per-request thinking switch is not guaranteed by every gateway.
      // Retry the same finalization request once without it.
      compatibilityRetries += 1;
      thinkingDisabledSent = false;
      response = await sendRequest(false, requiredToolChoiceOmitted);
    }
    if (!response.ok && input.requiredToolName && !requiredToolChoiceOmitted && await rejectsThinkingToolChoice(response)) {
      compatibilityRetries += 1;
      requiredToolChoiceOmitted = true;
      response = await sendRequest(false, true);
    }
    if (!response.ok && await rejectsThinkingReasoningContinuation(response) && hasSyntheticCheckpointReplay(input.history) && !forceCheckpointEvidence) {
      // Some DeepSeek-compatible gateways reject a reconstructed assistant
      // tool turn even when its reasoning_content is exact. Project the
      // durable results as user evidence once; tools are never re-executed.
      compatibilityRetries += 1;
      forceCheckpointEvidence = true;
      response = await sendRequest(false, requiredToolChoiceOmitted);
    }
    const hasToolContinuation = input.history.some((message) => message.role === "tool_results");
    if (!response.ok && response.status === 400 && hasToolContinuation) {
      // A number of OpenAI-compatible gateways accept tool calls but reject
      // the standards-compliant null assistant content or stream_options on
      // the continuation request. Retry the model-only continuation once with
      // the conservative wire form; completed tools are never re-executed.
      compatibilityRetries += 1;
      response = await sendRequest(true, requiredToolChoiceOmitted);
    }
    if (!response.ok) {
      const detail = (await response.text()).replace(/\s+/gu, " ").trim().slice(0, 500);
      const failure = providerHttpFailure({ connection: input.connection, model: input.model, response, detail, imageInput: imageInput.length > 0 });
      Object.assign(failure, {
        provider_compatibility_retries: compatibilityRetries,
        reasoning_output_characters: reasoningOutputCharacters,
      });
      throw failure;
    }
    const toolCallParts = new Map<number, { id: string; name: string; argumentsJson: string }>();
    malformedSseFrames += await readSseEvents(response, async (event) => {
      throwIfProviderStreamError(event);
      responseModel = typeof event.model === "string" ? event.model : responseModel;
      if (responseModel) assertSelectedModelUsed(input.model, responseModel);
      const choices = Array.isArray(event.choices) ? event.choices : [];
      const first = choices[0] && typeof choices[0] === "object" && !Array.isArray(choices[0])
        ? choices[0] as Record<string, unknown>
        : {};
      const delta = first.delta && typeof first.delta === "object" && !Array.isArray(first.delta)
        ? first.delta as Record<string, unknown>
        : {};
      if (typeof delta.content === "string") await emit(delta.content);
      await observeReasoning(delta.reasoning_content ?? delta.reasoning);
      const deltaToolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
      for (const item of deltaToolCalls) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const raw = item as Record<string, unknown>;
        const index = typeof raw.index === "number" ? raw.index : 0;
        const fn = raw.function && typeof raw.function === "object" && !Array.isArray(raw.function)
          ? raw.function as Record<string, unknown>
          : {};
        input.onToolCallActivity?.();
        const existing = toolCallParts.get(index) || { id: "", name: "", argumentsJson: "" };
        if (typeof raw.id === "string") existing.id = raw.id;
        if (typeof fn.name === "string") existing.name += fn.name;
        if (typeof fn.arguments === "string") existing.argumentsJson += fn.arguments;
        toolCallParts.set(index, existing);
      }
      const normalized = normalizeOpenAiFinishReason(first.finish_reason);
      if (normalized !== "unknown") finishReason = normalized;
      const usage = event.usage && typeof event.usage === "object" && !Array.isArray(event.usage)
        ? event.usage as Record<string, unknown>
        : {};
      const promptDetails = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object" && !Array.isArray(usage.prompt_tokens_details)
        ? usage.prompt_tokens_details as Record<string, unknown>
        : {};
      const completionDetails = usage.completion_tokens_details && typeof usage.completion_tokens_details === "object" && !Array.isArray(usage.completion_tokens_details)
        ? usage.completion_tokens_details as Record<string, unknown>
        : {};
      inputTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : inputTokens;
      outputTokens = typeof usage.completion_tokens === "number" ? usage.completion_tokens : outputTokens;
      cacheReadTokens = openAiChatCachedTokens(usage) ?? cacheReadTokens;
      reasoningTokens = typeof completionDetails.reasoning_tokens === "number" ? completionDetails.reasoning_tokens : reasoningTokens;
    });
    toolCalls = [...toolCallParts.values()].map((part) => ({
      id: part.id,
      name: part.name,
      arguments: parseToolArguments(part.argumentsJson),
    }));
  } else {
    throw new Error(`Protocol ${input.connection.protocol} does not support conversational HTTP turns.`);
  }
  // Streaming providers report the model in the first event when they report
  // it at all.  The assertion above runs as soon as that event arrives, before
  // any text or tool side effect is accepted.  Do not refer to the non-stream
  // `parsed` response here: it does not exist on this execution path.
  if (responseModel) assertSelectedModelUsed(input.model, responseModel);
  const held = inlineFilter.finish();
  await emitVisible(held.tail);
  if (held.captured) {
    const inline = parseInlineToolCalls(held.captured);
    if (inline.visibleText) await emitVisible(`${text && !/\s$/u.test(text) ? "\n\n" : ""}${inline.visibleText}`);
    if (!toolCalls.length) {
      if (inline.calls.length && input.toolsEnabled) {
        toolCalls = inline.calls;
        finishReason = "tool_calls";
        inlineToolCallMarkup = "parsed";
      } else {
        inlineToolCallMarkup = inline.calls.length ? "tools_closed" : "malformed";
      }
    }
  }
  if (nativeWebSearch || (bufferNativeText && input.requireNativeWebEvidence && !toolCalls.length)) {
    // Validate annotations before publishing a server-search answer. Otherwise
    // a later local fallback appends a correction to already visible guesses.
    text = nativeWebSearch && nativeWebSearchReceiptIsUsable(nativeWebSearch) && nativeWebSearch.calls.length <= (input.maxNativeWebSearchCalls || 0)
      ? text + nativeWebSearchCitationSuffix(nativeWebSearch, text) : "";
  }
  if (bufferNativeText && text) await input.onDelta(text);
  return {
    nativeWebSearch,
    nativeWebSearchOffered: bufferNativeText,
    inlineToolCallMarkup,
    text,
    responseModel,
    inputTokens,
    outputTokens,
    finishReason,
    toolCalls,
    compatibilityRetries,
    reasoningOutputCharacters,
    malformedSseFrames,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    requiredToolChoiceOmitted,
    reasoningContent,
    ...(reasoningBlocks.length ? { reasoningBlocks } : {}),
  };
}

export function generateProviderRound(input: Parameters<typeof generateProviderRoundImpl>[0]): Promise<ProviderRoundResult> {
  return traceProviderRound(input, () => generateProviderRoundImpl(input));
}

async function generateProviderRoundImpl(input: {
  connection: ProviderConnectionRecord;
  apiKey: string;
  sessionId: string;
  model: string;
  system: string;
  history: ProviderConversationMessage[];
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  workspaceId: string;
  toolsEnabled: boolean;
  allowedToolNames?: Iterable<string>;
  requiredToolName?: string;
  maxNativeWebSearchCalls?: number;
  requireNativeWebEvidence?: boolean;
  omitRequiredToolChoice?: boolean;
  firstResponseTimeoutMs: number;
  maxOutputTokens?: number;
  /** Finalization rounds ask thinking-mode models (DeepSeek) to skip reasoning; retried once without it on a 4xx. */
  disableThinking?: boolean;
  /** Fired when the stream starts producing a tool call (used to avoid aborting a round that already committed to one). */
  onToolCallActivity?: () => void;
  onToolSchema?: (names: string[], tokens: number, preparationMs: number) => void;
}): Promise<ProviderRoundResult> {
  const tools = providerRequestTools(input);
  const imageInput = prepareProviderImageInput(input);
  let response: Response;
  let parsed: ProviderRoundResult;
  let compatibilityRetries = 0;
  const descriptor = getProviderDescriptor(input.connection.agent_runtime);
  const modelLimits = resolveProviderModelLimits(input.connection, input.model);
  if (input.maxOutputTokens !== undefined) modelLimits.max_output_tokens = Math.min(modelLimits.max_output_tokens, input.maxOutputTokens);
  if (input.connection.protocol === "anthropic-messages") {
    const requestUrl = providerUrl(input.connection.base_url!, "/v1/messages");
    const maxTokens = descriptor?.max_output_tokens
      ? Math.min(modelLimits.max_output_tokens, descriptor.max_output_tokens)
      : modelLimits.max_output_tokens;
    const thinking = input.disableThinking || !anthropicThinkingReplayable(input.history) ? undefined
      : anthropicThinkingParam(resolveReasoningSettings(input.connection), maxTokens);
    const requestBody = (omitRequiredToolChoice = input.omitRequiredToolChoice === true) => ({
        model: input.model,
        max_tokens: maxTokens,
        ...(thinking ? { thinking } : {}),
        ...anthropicRequestParts(input.connection, input.system, anthropicMessages(input.history, imageInput, { replayThinking: !!thinking })),
        tools,
        tool_choice: input.requiredToolName && !omitRequiredToolChoice && !thinking
          ? { type: "tool", name: input.requiredToolName }
          : undefined,
      });
    let requiredToolChoiceOmitted = input.omitRequiredToolChoice === true || isDeepSeekThinkingModel(input.model, input.connection.provider) || !!thinking;
    const sendRequest = (omitRequiredToolChoice = requiredToolChoiceOmitted) => fetchProviderResponse(input.fetchImpl, requestUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": input.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(requestBody(omitRequiredToolChoice)),
      signal: conversationSignal(input.signal),
    }, input.firstResponseTimeoutMs);
    response = await sendRequest();
    if (!response.ok && input.requiredToolName && !requiredToolChoiceOmitted && await rejectsThinkingToolChoice(response)) {
      compatibilityRetries += 1;
      requiredToolChoiceOmitted = true;
      response = await sendRequest(true);
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) throw providerHttpFailure({ connection: input.connection, model: input.model, response, detail: JSON.stringify(body), imageInput: imageInput.length > 0 });
    parsed = readAnthropicText(body);
    parsed.requiredToolChoiceOmitted = requiredToolChoiceOmitted;
  } else if (input.connection.protocol === "openai-responses") {
    const responsesReasoning = input.disableThinking ? null : resolveReasoningSettings(input.connection);
    response = await fetchProviderResponse(input.fetchImpl, providerUrl(input.connection.base_url!, "/v1/responses"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify({
        model: input.model,
        max_output_tokens: modelLimits.max_output_tokens,
        stream: false,
        ...openAiResponsesReasoningParams(responsesReasoning),
        instructions: input.system,
        prompt_cache_key: openAiPromptCacheKey(input.connection, input.sessionId),
        input: openAiResponseInput(input.history, {
          checkpointReplayAsEvidence: replayCheckpointAsEvidence(input.history, input.model, input.connection.provider),
          imageInput,
          replayReasoning: !!responsesReasoning,
        }),
        tools,
        max_tool_calls: tools?.some(tool => tool.type === "web_search") ? input.maxNativeWebSearchCalls : undefined,
        tool_choice: input.requiredToolName ? { type: "function", name: input.requiredToolName } : undefined,
      }),
      signal: conversationSignal(input.signal),
    }, input.firstResponseTimeoutMs);
    const body = await response.json().catch(() => null);
    if (!response.ok) throw providerHttpFailure({ connection: input.connection, model: input.model, response, detail: JSON.stringify(body), imageInput: imageInput.length > 0 });
    parsed = readOpenAiResponse(body);
  } else if (input.connection.protocol === "openai-compatible" || input.connection.protocol === "codex-appserver") {
    const openCodeGoRequiredTool = input.requiredToolName &&
      input.connection.provider.trim().toLowerCase() === "opencode-go"
      ? input.requiredToolName
      : null;
    const requestUrl = providerUrl(input.connection.base_url!, "/v1/chat/completions");
    let thinkingDisabledSent = input.disableThinking === true && isDeepSeekThinkingModel(input.model, input.connection.provider);
    const requestBody = (omitRequiredToolChoice = input.omitRequiredToolChoice === true) => ({
        model: input.model,
        ...(thinkingDisabledSent ? { thinking: { type: "disabled" } } : {}),
        max_tokens: modelLimits.max_output_tokens,
        messages: openAiMessages([
          { role: "system", content: input.system },
          ...input.history,
        ] as ProviderConversationMessage[], {
          checkpointReplayAsEvidence: replayCheckpointAsEvidence(input.history, input.model, input.connection.provider),
          imageInput,
        }),
        prompt_cache_key: openAiPromptCacheKey(input.connection, input.sessionId),
        tools,
        tool_choice: input.requiredToolName && !omitRequiredToolChoice
          ? openCodeGoRequiredTool
            ? "required"
            : { type: "function", function: { name: input.requiredToolName } }
          : undefined,
      });
    const sendRequest = (omitRequiredToolChoice = input.omitRequiredToolChoice === true) => fetchProviderResponse(input.fetchImpl, requestUrl, {
      method: "POST",
      headers: openAiCompatibleHeaders({
        connection: input.connection,
        apiKey: input.apiKey,
        sessionId: input.sessionId,
      }),
      body: JSON.stringify(requestBody(omitRequiredToolChoice)),
      signal: conversationSignal(input.signal),
    }, input.firstResponseTimeoutMs);
    let requiredToolChoiceOmitted = input.omitRequiredToolChoice === true;
    response = await sendRequest(requiredToolChoiceOmitted);
    if (!response.ok && thinkingDisabledSent && response.status >= 400 && response.status < 500 &&
      response.status !== 401 && response.status !== 403 && response.status !== 429) {
      compatibilityRetries += 1;
      thinkingDisabledSent = false;
      response = await sendRequest(requiredToolChoiceOmitted);
    }
    if (!response.ok && input.requiredToolName && !requiredToolChoiceOmitted && await rejectsThinkingToolChoice(response)) {
      compatibilityRetries += 1;
      requiredToolChoiceOmitted = true;
      response = await sendRequest(true);
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) throw providerHttpFailure({ connection: input.connection, model: input.model, response, detail: JSON.stringify(body), imageInput: imageInput.length > 0 });
    parsed = readOpenAiText(body);
    parsed.compatibilityRetries = (parsed.compatibilityRetries || 0) + compatibilityRetries;
    parsed.requiredToolChoiceOmitted = requiredToolChoiceOmitted;
  } else {
    throw new Error(`Protocol ${input.connection.protocol} does not support conversational HTTP turns.`);
  }
  const inline = parseInlineToolCalls(parsed.text);
  if (inline.markup) {
    parsed.text = inline.visibleText;
    if (!parsed.toolCalls.length) {
      if (inline.calls.length && input.toolsEnabled) {
        parsed.toolCalls = inline.calls;
        parsed.finishReason = "tool_calls";
        parsed.inlineToolCallMarkup = "parsed";
      } else {
        parsed.inlineToolCallMarkup = inline.calls.length ? "tools_closed" : "malformed";
      }
    }
  }
  if (parsed.nativeWebSearch || (tools?.some(tool => tool.type === "web_search") && input.requireNativeWebEvidence && !parsed.toolCalls.length)) {
    parsed.text = parsed.nativeWebSearch && nativeWebSearchReceiptIsUsable(parsed.nativeWebSearch) && parsed.nativeWebSearch.calls.length <= (input.maxNativeWebSearchCalls || 0)
    ? parsed.text + nativeWebSearchCitationSuffix(parsed.nativeWebSearch, parsed.text) : "";
  }
  return {
    ...parsed,
    nativeWebSearchOffered: tools?.some(tool => tool.type === "web_search") === true,
    compatibilityRetries: (parsed.compatibilityRetries || 0) + compatibilityRetries,
    finishReason: parsed.finishReason,
  };
}
