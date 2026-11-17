import { createHash } from "node:crypto";
import type { ProviderConversationMessage } from "./conversation-provider.js";

type ContextCategory = "task_inputs" | "control_messages" | "assistant_history" | "dependency_results" | "other_tool_results";
export interface ConversationContextCost {
  measurement: "projected_history_not_wire_or_billing";
  categories: Record<ContextCategory, { utf8_bytes: number; tokens_estimated: number }>;
  history_utf8_bytes: number;
  retained_history_utf8_bytes: number;
}

export function conversationContextCost(
  history: ProviderConversationMessage[],
  previous: ProviderConversationMessage[],
  estimateTokens: (text: string) => number,
): ConversationContextCost {
  const fragments = (messages: ProviderConversationMessage[]): Array<{ category: ContextCategory; text: string }> => messages.flatMap<{ category: ContextCategory; text: string }>((message) => {
    if (message.role === "tool_results") return message.results.map((result) => ({
      category: result.tool_name === "agent_dependency_result_read" ? "dependency_results" as const : "other_tool_results" as const,
      text: JSON.stringify(result),
    }));
    return [{ category: message.role === "assistant" ? "assistant_history" as const
      : message.origin === "control_plane" || message.origin === "context_snapshot" ? "control_messages" as const : "task_inputs" as const,
      text: message.role === "assistant" ? `${message.content}\n${message.reasoningContent || ""}${"toolCalls" in message ? `\n${JSON.stringify(message.toolCalls)}` : ""}` : message.content }];
  });
  const fingerprint = (item: { category: ContextCategory; text: string }) => `${item.category}:${createHash("sha256").update(item.text).digest("hex")}`;
  const retained = new Map<string, number>();
  for (const item of fragments(previous)) {
    const key = fingerprint(item);
    retained.set(key, (retained.get(key) || 0) + 1);
  }
  const categories = Object.fromEntries(["task_inputs", "control_messages", "assistant_history", "dependency_results", "other_tool_results"]
    .map((key) => [key, { utf8_bytes: 0, tokens_estimated: 0 }])) as ConversationContextCost["categories"];
  let historyBytes = 0;
  let retainedBytes = 0;
  for (const item of fragments(history)) {
    const bytes = Buffer.byteLength(item.text, "utf8");
    categories[item.category].utf8_bytes += bytes;
    categories[item.category].tokens_estimated += estimateTokens(item.text);
    historyBytes += bytes;
    const key = fingerprint(item);
    const count = retained.get(key) || 0;
    if (count > 0) { retainedBytes += bytes; retained.set(key, count - 1); }
  }
  return { measurement: "projected_history_not_wire_or_billing", categories,
    history_utf8_bytes: historyBytes, retained_history_utf8_bytes: retainedBytes };
}
