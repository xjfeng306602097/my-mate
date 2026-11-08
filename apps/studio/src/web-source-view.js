export function renderWebCitationPanel(message, escapeHtml) {
  const citations = Array.isArray(message?.content?.citations) ? message.content.citations : [];
  const check = message?.content?.citation_check && typeof message.content.citation_check === "object" ? message.content.citation_check : null;
  const warnings = (Array.isArray(check?.unknown_labels) ? check.unknown_labels.map((label) => `Unknown ${label}`) : [])
    .concat(Array.isArray(check?.unregistered_urls) && check.unregistered_urls.length ? [`${check.unregistered_urls.length} unregistered URL${check.unregistered_urls.length === 1 ? "" : "s"}`] : []);
  if (!citations.length && !warnings.length) return "";
  return `<details class="conversation-web-citations" data-conversation-search-item><summary>Sources${citations.length ? ` · ${citations.length}` : ""}${warnings.length ? ` · ${escapeHtml(warnings.join(", "))}` : ""}</summary><div class="conversation-web-citation-list">${citations.map((citation) => `<a href="${escapeHtml(citation.url || "#")}" target="_blank" rel="noreferrer" class="conversation-web-citation"><b>${escapeHtml(citation.label || "S?")}</b><span>${escapeHtml(citation.title || citation.url || "Source")}</span></a>`).join("")}${warnings.map((warning) => `<span class="conversation-web-citation-warning">${escapeHtml(warning)}</span>`).join("")}</div></details>`;
}
