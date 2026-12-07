import type { ConversationToolResult, ConversationWebTurnState } from "./conversation-tools.js";
import { BROWSER_DNS_FAILURE, normalizeWebFailureCode } from "./web-network.js";

export function webResearchFinalizationPrompt(): string {
  return "Web research is closed for this turn because its evidence budget was reached or the web infrastructure repeatedly failed. Do not request more web or browser calls. Use the evidence already collected, state any material evidence limitation, continue only with necessary non-web tools, and report unfinished work explicitly rather than claiming completion. If the user requested an original or official source table/document that was not retrieved as complete table or document evidence, explicitly say that it was not obtained; do not present estimates, interpolations, summaries, or navigation links as that source. When complete table or document evidence is available, cite its source URL, reproduce only its supplied values, and do not combine values from different tables as though they were one official table.";
}

const TERMINAL_WEB_INFRASTRUCTURE_ERRORS = new Set([
  "web_tls_certificate_untrusted",
  "web_url_private_blocked",
  "web_url_scheme_blocked",
  "web_url_credentials_blocked",
]);

const TRANSIENT_WEB_INFRASTRUCTURE_ERRORS = new Set([
  "web_fake_ip_resolution_failed",
  "web_dns_failed",
  "web_dns_empty",
  "web_dns_timeout",
  "web_request_failed",
  "web_request_timeout",
  "web_response_read_failed",
  "web_response_timeout",
  "capability_tool_timeout",
  "capability_circuit_open",
  "web_search_unavailable",
  "web_host_circuit_open",
]);

export function isWebInfrastructureFailure(result: Pick<ConversationToolResult, "tool_name" | "is_error" | "content">): boolean {
  const code = String(result.content?.code || "");
  return result.is_error && (result.tool_name === "browser_navigate" && code === BROWSER_DNS_FAILURE ||
    ["web_search", "web_fetch"].includes(result.tool_name) && TRANSIENT_WEB_INFRASTRUCTURE_ERRORS.has(code));
}

export function isWebRecoveryBoundaryFailure(result: Pick<ConversationToolResult, "tool_name" | "is_error" | "content">): boolean {
  if (isWebInfrastructureFailure(result)) return true;
  if (!result.is_error || !["web_search", "web_fetch", "browser_navigate"].includes(result.tool_name)) return false;
  const code = String(result.content?.code || "");
  if (result.tool_name === "browser_navigate") return code === "web_research_budget_reached";
  return TERMINAL_WEB_INFRASTRUCTURE_ERRORS.has(code) ||
    ["web_research_budget_reached", "web_fetch_access_denied", "web_fetch_challenge", "web_fetch_rate_limited", "web_fetch_server_error", "web_fetch_empty_content", "web_document_unreadable", "web_response_too_large", "web_fetch_required_evidence_missing", "web_salary_source_exhausted"].includes(code);
}

export function recordWebInfrastructureFailures(
  state: ConversationWebTurnState,
  results: ConversationToolResult[],
): void {
  for (const result of results) {
    if (result.tool_name === "web_search" && !result.is_error && result.content.ok === true && result.content.search_status === "results" &&
      Array.isArray(result.content.results) && result.content.results.length > 0) {
      state.infrastructure_failures.delete("web_search_refinement");
    }
    if (!result.is_error || !["web_search", "web_fetch"].includes(result.tool_name)) continue;
    const code = normalizeWebFailureCode(result.content?.code, result.content?.message);
    // Fetch circuits describe one origin. Keep alternative sources available;
    // the existing request/tool budgets still bound repeated source failures.
    if (result.tool_name === "web_fetch" && ["capability_circuit_open", "web_host_circuit_open"].includes(code)) continue;
    if (!TERMINAL_WEB_INFRASTRUCTURE_ERRORS.has(code) && !TRANSIENT_WEB_INFRASTRUCTURE_ERRORS.has(code)) continue;
    const failures = (state.infrastructure_failures.get(code) || 0) + 1;
    state.infrastructure_failures.set(code, failures);
    if (result.tool_name === "web_search" && TRANSIENT_WEB_INFRASTRUCTURE_ERRORS.has(code)) {
      const refinableQuery = code === "web_search_unavailable" && result.content.query_refinement_available === true;
      // One off-topic query can justify one refinement. Further refinements
      // need a result or a different evidence strategy before search continues.
      if (refinableQuery) {
        const refinements = (state.infrastructure_failures.get("web_search_refinement") || 0) + 1;
        state.infrastructure_failures.set("web_search_refinement", refinements);
        continue;
      }
      const searchFailures = code === "web_search_unavailable" && !refinableQuery ? 2 : (state.infrastructure_failures.get("web_search") || 0) + 1;
      state.infrastructure_failures.set("web_search", code === "capability_circuit_open" ? Math.max(2, searchFailures) : searchFailures);
      continue;
    }
    // Origin failures are bounded by per-host circuits and the fetch budget.
    // Two unrelated source timeouts must not disable every alternative source.
    if (result.tool_name === "web_fetch" && (code === "web_tls_certificate_untrusted" || TRANSIENT_WEB_INFRASTRUCTURE_ERRORS.has(code)
      || ["web_fetch_required_evidence_missing", "web_salary_source_exhausted"].includes(code))) continue;
    if (TERMINAL_WEB_INFRASTRUCTURE_ERRORS.has(code) || failures >= 2) state.budget_exhausted = true;
  }
}
