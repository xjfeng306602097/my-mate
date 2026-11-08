import type { ProviderConnectionRecord, SessionRecord } from "./types.js";
import { completeConversationAction, createConversationAction } from "./conversation-action-store.js";
import type { ConversationToolResult } from "./conversation-tools.js";
import { registerWebSourcesFailOpen } from "./web-source-store.js";

type SearchConnection = Pick<ProviderConnectionRecord, "protocol" | "metadata"> & Partial<Pick<ProviderConnectionRecord, "base_url">>;

function isOfficialDeepSeekEndpoint(connection: SearchConnection): boolean {
  try { return new URL(connection.base_url || "").hostname.toLowerCase() === "api.deepseek.com"; } catch { return false; }
}

export function nativeWebSearchEnabled(connection: SearchConnection): boolean {
  return connection.protocol === "openai-responses" && connection.metadata.native_web_search === true && !isOfficialDeepSeekEndpoint(connection);
}

export function validateNativeWebSearchSetting(connection: SearchConnection): void {
  const setting = connection.metadata.native_web_search;
  if (setting !== undefined && typeof setting !== "boolean") throw new Error("native_web_search must be a boolean.");
  if (setting === true && isOfficialDeepSeekEndpoint(connection)) {
    throw new Error("The official DeepSeek API does not support built-in web_search, including its Responses endpoint. Use platform Web tools.");
  }
  if (setting === true && connection.protocol !== "openai-responses") {
    throw new Error("Native web search requires an OpenAI Responses endpoint that supports the web_search tool.");
  }
}

export function conversationWebRuntimeContext(connection: SearchConnection, toolsEnabled: boolean): string {
  return `Trusted runtime Web configuration: protocol=${connection.protocol}; provider_native_web_search_enabled=${toolsEnabled && nativeWebSearchEnabled(connection)}; platform_function_tools_enabled=${toolsEnabled}. Platform web_search/web_fetch function calls are executed by this application; provider-native search is a separate server capability. Availability of individual platform tools follows the tool policy and discovery results. When a trusted source URL is already known or available in authorized task/dependency results, use web_fetch directly; web_search is source discovery, not a mandatory first step. Main and Sub Agents follow the same retrieval strategy. Do not invent unknown attachment paths, add unrelated research fields, or repeat searches after infrastructure failure. Verify current facts from actual retrieved content, never model memory. Explain this connection and actual receipts, not intrinsic model ability or vendor chat-app features. Do not infer that a model can never browse merely because native search is disabled here.${isOfficialDeepSeekEndpoint(connection) ? " This endpoint is the official DeepSeek API: its documented Chat Completions supports function tools only, and its Responses API ignores built-in web_search." : ""}`;
}

export interface NativeWebSearchReceipt {
  calls: Array<{ id: string; status: string; action: string; queries: string[] }>;
  citations: Array<{ url: string; title: string; start: number; end: number }>;
  text: string;
}

export function nativeWebSearchReceiptIsUsable(receipt: NativeWebSearchReceipt): boolean {
  return receipt.calls.length > 0 && receipt.calls.every(call => call.status === "completed") &&
    receipt.citations.length > 0 && receipt.text.trim().length > 0;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function citationUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

// A model-written URL alone is not a receipt. Require server tool output and
// URL annotations, and retain the distinction from locally fetched page text.
export function readNativeWebSearchReceipt(body: unknown): NativeWebSearchReceipt | undefined {
  const output = record(body).output;
  if (!Array.isArray(output)) return undefined;
  const calls: NativeWebSearchReceipt["calls"] = [];
  const citations: NativeWebSearchReceipt["citations"] = [];
  let text = "";
  for (const rawItem of output) {
    const item = record(rawItem);
    if (item.type === "web_search_call" && typeof item.id === "string") {
      const action = record(item.action);
      const queries = Array.isArray(action.queries) ? action.queries : [action.query];
      calls.push({ id: item.id, status: String(item.status || "unknown"), action: String(action.type || "search"),
        queries: queries.filter((query): query is string => typeof query === "string").map(query => query.slice(0, 1_000)) });
    }
    if (item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const rawPart of item.content) {
      const part = record(rawPart);
      if (part.type !== "output_text" || typeof part.text !== "string") continue;
      const offset = text.length;
      text += part.text;
      for (const rawAnnotation of Array.isArray(part.annotations) ? part.annotations : []) {
        const annotation = record(rawAnnotation);
        const url = citationUrl(annotation.url);
        const start = annotation.start_index;
        const end = annotation.end_index;
        if (annotation.type !== "url_citation" || !url || typeof start !== "number" || typeof end !== "number" ||
          !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > part.text.length) continue;
        citations.push({ url, title: typeof annotation.title === "string" ? annotation.title.slice(0, 500) : url,
          start: offset + start, end: offset + end });
      }
    }
  }
  return calls.length ? { calls, citations, text } : undefined;
}

export function nativeWebSearchCitationSuffix(receipt: NativeWebSearchReceipt, visibleText: string): string {
  const sources = new Map(receipt.citations.map(citation => [citation.url, citation]));
  const missing = [...sources.values()].filter(source => !visibleText.includes(source.url));
  if (!missing.length) return "";
  // Angle brackets keep parentheses in provider URLs from breaking Markdown.
  const links = missing.map(source => `[${source.title.replace(/[\[\]\\\r\n]/gu, " ")}](<${source.url.replace(/[<>]/gu, encodeURIComponent)}>)`);
  return `\n\n${/[\u3400-\u9fff]/u.test(visibleText) ? "来源" : "Sources"}: ${links.join(" · ")}`;
}

export function persistNativeWebSearchReceipt(input: {
  session: SessionRecord; receipt: NativeWebSearchReceipt; turnRequestId?: string | null;
}): ConversationToolResult {
  const { receipt, session } = input;
  const completed = receipt.calls.every(call => call.status === "completed");
  const query = receipt.calls.flatMap(call => call.queries).join("; ");
  const action = createConversationAction({ workspaceId: session.workspace_id || "default", sessionId: session.session_id,
    toolCallId: receipt.calls[0]!.id, toolName: "web_search", arguments: { query, native: true },
    turnRequestId: input.turnRequestId, riskLevel: "T0", checkpointReadOnly: true });
  const sources = [...new Map(receipt.citations.map(citation => [citation.url, citation])).values()];
  const content = {
    ok: completed, provider: "openai-native", native_search: true, native_search_completed: completed,
    native_search_call_count: receipt.calls.length, server_calls: receipt.calls, query,
    search_status: completed && sources.length ? "results" : completed ? "no_results" : "unavailable",
    ...(completed ? {} : { code: "provider_native_search_failed" }),
    results: sources.map((source, index) => ({ url: source.url, title: source.title, position: index + 1,
      description: receipt.text.slice(source.start, source.end).slice(0, 1_000) })),
    citations: receipt.citations, cited_answer: receipt.text, result_count: sources.length, untrusted_content: true,
  };
  const saved = completeConversationAction({ action, result: content });
  const registration = registerWebSourcesFailOpen({ session, action: saved });
  return { tool_call_id: action.tool_call_id, tool_name: "web_search", action_id: action.action_id,
    is_error: saved.status !== "succeeded", content: registration.result };
}

export function hasNativeWebSearchEvidence(result: ConversationToolResult): boolean {
  return !result.is_error && result.tool_name === "web_search" && result.content.ok === true &&
    result.content.native_search === true && result.content.native_search_completed === true &&
    typeof result.content.cited_answer === "string" && result.content.cited_answer.trim().length > 0 &&
    Array.isArray(result.content.citations) && result.content.citations.length > 0;
}
