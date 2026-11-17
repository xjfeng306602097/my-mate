import { formatTokenCount } from "./conversation-usage-model.js";

function escapeHtml(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

function measured(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function conversationContextDiagnostics(detail = {}) {
  const content = [...(detail.messages || [])].reverse().find((message) =>
    message.role === "orchestrator" && message.content?.response_source === "provider")?.content;
  const rounds = Array.isArray(content?.round_timings) ? content.round_timings : [];
  const contexts = rounds.map((round) => round.context_cost).filter((cost) =>
    cost?.measurement === "projected_history_not_wire_or_billing" && measured(cost.history_utf8_bytes) &&
    measured(cost.retained_history_utf8_bytes) && cost.retained_history_utf8_bytes <= cost.history_utf8_bytes);
  if (!contexts.length) return null;
  const sum = (values) => values.every(measured) ? values.reduce((total, value) => total + value, 0) : null;
  const bytes = sum(contexts.map((cost) => cost.history_utf8_bytes));
  const retainedBytes = sum(contexts.map((cost) => cost.retained_history_utf8_bytes));
  return {
    rounds: rounds.length, measuredRounds: contexts.length,
    coverage: contexts.length === rounds.length ? "complete" : "partial",
    historyBytes: bytes, retainedBytes, retainedPercent: bytes > 0 ? Math.round(retainedBytes / bytes * 100) : null,
    systemTokensEstimated: sum(rounds.map((round) => round.system_prompt_tokens_estimated)),
    toolSchemaTokensEstimated: sum(rounds.map((round) => round.tool_schema_tokens_estimated)),
    categories: ["task_inputs", "control_messages", "assistant_history", "dependency_results", "other_tool_results"].map((name) => ({
      name, tokensEstimated: sum(contexts.map((cost) => cost.categories?.[name]?.tokens_estimated)),
    })),
  };
}

export function renderConversationDiagnostics(detail, timing, formatDuration) {
  const context = conversationContextDiagnostics(detail);
  const labels = { task_inputs: "Task inputs", control_messages: "Coordination / control", assistant_history: "Assistant history",
    dependency_results: "Dependency results", other_tool_results: "Other tool results" };
  const row = (label, value) => `<div><dt><span>${label}</span></dt><dd>${escapeHtml(value)}</dd></div>`;
  return `${timing.elapsedMs !== null || timing.waitingCategory ? `<section>
    <header><strong>Latest turn timing</strong></header><dl class="sidebar-usage-list compact">
      ${row("Model / network", formatDuration(timing.modelAndNetworkMs))}${row("Tools", formatDuration(timing.toolsMs))}
      ${row("Context preparation", formatDuration(timing.preparationMs))}${row("First visible output", formatDuration(timing.firstVisibleMs))}
      ${row("Compatibility retries", String(timing.technicalRetries ?? "-"))}</dl>
    <small>Latest measured turn only. First output overlaps execution; these values are not a total workflow duration.</small>
    ${timing.waitingCategory ? `<p class="sidebar-usage-warning">Waiting: ${escapeHtml(timing.waitingCategory)}. This is not model processing; wait duration is not measured here.</p>` : ""}</section>` : ""}
    ${context ? `<section data-context-diagnostics><header><strong>Context replay diagnostics</strong></header>
    <dl class="sidebar-usage-list compact">${row("Measured rounds", `${context.measuredRounds} / ${context.rounds} · ${context.coverage}`)}
    ${row("Retained from previous round", `${formatTokenCount(context.retainedBytes)} / ${formatTokenCount(context.historyBytes)} bytes${context.retainedPercent === null ? "" : ` · ${context.retainedPercent}%`}`)}
    ${context.categories.map((category) => row(labels[category.name], `${formatTokenCount(category.tokensEstimated)} est. tokens`)).join("")}
    ${row("System prefix", `${formatTokenCount(context.systemTokensEstimated)} est. tokens`)}
    ${row("Tool schemas", `${formatTokenCount(context.toolSchemaTokensEstimated)} est. tokens`)}</dl>
    <small>Projected history across measured rounds, not wire size or a bill. Retained content may be necessary and may be cached; it is not a token-saving claim. No Agent output is truncated.</small></section>` : ""}`;
}
