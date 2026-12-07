const statusLabels = {
  pending: "Pending",
  verified: "Source matched",
  not_found: "No evidence found",
  source_unavailable: "Source unavailable",
};

export function renderResearchCoverage(nodes, escapeHtml, plan = false) {
  const rows = (nodes || []).flatMap(node => {
    const requirements = node.output_contract?.research_requirements;
    if (!Array.isArray(requirements)) return [];
    const findings = !plan && Array.isArray(node.metadata?.research_findings) ? node.metadata.research_findings : [];
    return requirements.map(requirement => ({ ...requirement, ...findings.find(row => row.id === requirement.id) }));
  });
  if (!rows.length) return "";
  const required = rows.filter(row => row.required);
  const verified = required.filter(row => row.status === "verified").length;
  const open = rows.filter(row => row.status !== "verified").length;
  const summary = plan ? `${rows.length} evidence items · ${required.length} required`
    : required.length ? `${verified}/${required.length} required source matches · ${open} open` : `${rows.length - open} source matches · ${open} open`;
  return `<details class="task-supporting-outputs" data-research-coverage${open && !plan ? " open" : ""}><summary>Research evidence <span>${escapeHtml(summary)}</span></summary><ul>${rows.map(row => {
    const status = plan ? row.required ? "Required" : "If available" : statusLabels[row.status] || "Pending";
    const value = row.status === "verified" ? [[row.value, row.unit].filter(Boolean).join(" "), row.observed_at, row.basis].filter(Boolean).join(" · ") : row.reason;
    const source = typeof row.source_url === "string" && /^https?:\/\//iu.test(row.source_url)
      ? ` <a href="${escapeHtml(row.source_url)}" target="_blank" rel="noreferrer">Open source</a>` : "";
    return `<li><strong>${escapeHtml(`${row.scope} · ${row.metric}`)}</strong> <span>${escapeHtml(`${row.period} · ${status}`)}</span>${value ? ` <small>${escapeHtml(value)}</small>` : ""}${source}</li>`;
  }).join("")}</ul></details>`;
}
