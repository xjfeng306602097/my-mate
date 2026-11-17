import type { ConversationToolCall, ConversationToolResult } from "./conversation-tools.js";
import type { ProviderRoundResult } from "./conversation-provider-wire.js";
import type { ProviderConnectionRecord, SessionRecord } from "./types.js";
import type { ConversationProviderReply } from "./conversation-provider.js";
import { lifecycleEvent, traceFailure, withLifecycleSpan, withSessionLifecycleTrace } from "./lifecycle-tracing.js";

export function traceLoopCompaction(snapshot: { estimatedTokensBefore: number; estimatedTokensAfter: number; prunedToolResults: number }): void {
  lifecycleEvent("my_mate.context.compacted", { "my_mate.context_tokens_before": snapshot.estimatedTokensBefore,
    "my_mate.context_tokens_after": snapshot.estimatedTokensAfter, "my_mate.pruned_tool_results": snapshot.prunedToolResults });
}

export function traceProviderInvocation(session: SessionRecord, execute: () => Promise<ConversationProviderReply>): Promise<ConversationProviderReply> {
  return withSessionLifecycleTrace(session, "invoke_agent provider_loop", async span => {
    const reply = await execute();
    span.setAttribute("my_mate.outcome", reply.evidence.completion_contract.status);
    return reply;
  });
}

export function traceConversationTool(call: ConversationToolCall, execute: () => Promise<ConversationToolResult>): Promise<ConversationToolResult> {
  return withLifecycleSpan(`execute_tool ${call.name}`, { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": call.name,
    "gen_ai.tool.call.id": call.id }, async span => {
    const result = await execute();
    if (result.action_id) span.setAttribute("my_mate.action_id", result.action_id);
    if (result.is_error) traceFailure(span, { code: typeof result.content.code === "string" ? result.content.code : "tool_failed" });
    return result;
  });
}

export function traceProviderRound(input: { model: string; connection: ProviderConnectionRecord }, execute: () => Promise<ProviderRoundResult>): Promise<ProviderRoundResult> {
  return withLifecycleSpan(`chat ${input.model}`, { "gen_ai.operation.name": "chat", "gen_ai.request.model": input.model,
    "gen_ai.provider.name": input.connection.provider }, async span => {
    const round = await execute();
    for (const [key, value] of Object.entries(round.stream_timing || {})) {
      if (typeof value === "number") span.setAttribute(`my_mate.${key}`, value);
    }
    span.setAttribute("gen_ai.response.finish_reasons", [round.finishReason]);
    for (const call of round.toolCalls) span.addEvent("gen_ai.tool.call", { "gen_ai.tool.name": call.name, "gen_ai.tool.call.id": call.id });
    for (const [key, value] of Object.entries({ "gen_ai.response.model": round.responseModel,
      "gen_ai.usage.input_tokens": round.inputTokens, "gen_ai.usage.output_tokens": round.outputTokens,
      "gen_ai.usage.cache_read.input_tokens": round.cacheReadTokens, "gen_ai.usage.cache_creation.input_tokens": round.cacheWriteTokens })) {
      if (value !== null && value !== undefined) span.setAttribute(key, value);
    }
    return round;
  });
}

export function traceProviderRouteSwitch(input: { from_connection_id: string; from_model: string; to_connection_id: string; to_model: string;
  reason: string; attempt: number; cross_vendor: boolean }): void {
  lifecycleEvent("my_mate.provider.route_switch", { "my_mate.from_connection_id": input.from_connection_id, "my_mate.from_model": input.from_model,
    "my_mate.to_connection_id": input.to_connection_id, "my_mate.to_model": input.to_model, "my_mate.switch_reason": input.reason,
    "my_mate.switch_attempt": input.attempt, "my_mate.cross_vendor": input.cross_vendor });
}
