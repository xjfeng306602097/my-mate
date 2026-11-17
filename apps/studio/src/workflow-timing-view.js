function formatDuration(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "Not measured";
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)} s`;
  return `${Math.floor(value / 60_000)} min ${Math.round(value % 60_000 / 1000)} s`;
}

export function renderWorkflowTiming(detail) {
  const timing = detail?.timing;
  if (timing?.measurement !== "agent_run_and_gate_spans_not_provider_latency") return "";
  const rows = [["Workflow elapsed", timing.elapsed_ms], ["Agent run spans", timing.execution_span_ms],
    ["Decision windows", timing.gate_wait_ms], ["Execution / decision overlap", timing.execution_gate_overlap_ms],
    ["Unattributed", timing.unattributed_ms], ["Node execution spans", timing.phases?.node_ms],
    ["Main coordination spans", timing.phases?.coordination_ms], ["Final delivery spans", timing.phases?.aggregation_ms],
    ["Longest dependency path: observed node work", timing.critical_path?.work_ms]];
  const coverage = ["complete", "partial", "unavailable"].includes(timing.coverage) ? timing.coverage : "unavailable";
  return `<details class="workflow-progress-inspector" data-workflow-timing><summary><strong>Workflow timing</strong><span>${formatDuration(timing.elapsed_ms)} · ${coverage} coverage</span></summary>
    <div class="workflow-progress-inspector-body"><dl class="sidebar-usage-list compact">${rows.map(([label, value]) => `<div><dt>${label}</dt><dd>${formatDuration(value)}</dd></div>`).join("")}</dl>
    <small>Parallel spans are counted once. Run spans include tools and processing, not just model latency. Decision windows may overlap execution; phase spans are not additive or a critical path. Unattributed time is not automatically scheduler delay. Final delivery is included.</small>
    ${coverage !== "complete" ? "<p>Some timestamps are missing or incomplete. Unmeasured work is not zero-cost or zero-duration.</p>" : ""}</div></details>`;
}
