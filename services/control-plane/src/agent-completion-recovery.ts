import type { ConversationActionRecord } from "./types.js";
import { BROWSER_DNS_FAILURE } from "./web-network.js";

// Only observation failures qualify. Never automatically replay writes,
// approvals, private-network denials, or an unknown failure class.
const RECOVERABLE_WEB_CODES = new Set([
  "web_document_unreadable", "web_document_timeout", "web_document_too_large",
  "web_request_timeout", "web_response_timeout", "web_request_failed", "web_response_read_failed",
  "web_dns_failed", "web_dns_empty", "web_dns_timeout", "web_fake_ip_resolution_failed",
  "web_search_unavailable", "web_search_challenge", "web_fetch_challenge",
  "web_fetch_access_denied", "web_fetch_rate_limited", "web_fetch_server_error", "web_fetch_http_error",
  "web_fetch_binary_unsupported", "web_response_too_large",
  "web_fetch_required_evidence_missing", "web_salary_source_exhausted",
]);

export interface RecoverableObservation {
  action_id: string;
  tool_name: string;
  error_code: string;
}

export function recoverableCompletionObservations(
  failedActionIds: string[] | undefined,
  actions: Pick<ConversationActionRecord, "action_id" | "tool_name" | "status" | "error_code" | "result">[],
  allowedTools: string[],
): RecoverableObservation[] {
  const ids = [...new Set((failedActionIds || []).filter(Boolean))];
  if (!ids.length) return [];
  const observations: RecoverableObservation[] = [];
  for (const id of ids) {
    const action = actions.find(item => item.action_id === id);
    const code = action?.error_code || action?.result?.code;
    if (!action || action.status !== "failed" || !allowedTools.includes(action.tool_name) || typeof code !== "string") return [];
    const webRead = ["web_fetch", "web_search"].includes(action.tool_name) && RECOVERABLE_WEB_CODES.has(code);
    const browserDns = action.tool_name === "browser_navigate" && code === BROWSER_DNS_FAILURE;
    if (!webRead && !browserDns) return [];
    observations.push({ action_id: id, tool_name: action.tool_name, error_code: code });
  }
  return observations;
}

export const OBSERVATION_RECOVERY_INSTRUCTION = "A read-only source attempt failed. Preserve successful receipts and complete only the remaining acceptance gaps. Change the source or retrieval method instead of repeating failed searches or unreadable documents; prefer a known authoritative HTML/text source or a link actually returned by a readable page. If an exact source is mandatory, recover that source or report the unresolved gap. Do not invent URLs, bypass access controls, repeat completed work, or claim success without verified evidence. Existing permissions and total tool/time/token budgets still apply.";
