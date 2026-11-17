import type { AgentDagRecord, AgentRunRecord } from "./types.js";

/** Observed node work only: excludes human waits, scheduler gaps and final delivery outside graph nodes. */
export function agentDagCriticalPath(dag: AgentDagRecord, runs: AgentRunRecord[]) {
  const nodes = dag.nodes || [];
  const weights = new Map(nodes.map(node => [node.node_id, 0]));
  const observedNodes = new Set<string>();
  let incomplete = nodes.some(node => !["completed", "skipped", "cancelled", "failed"].includes(node.status));
  for (const run of new Map(runs.map(run => [run.agent_run_id, run])).values()) {
    if (run.workflow_run_id !== dag.dag_id || !run.node_run_id || !weights.has(run.node_run_id)) continue;
    const elapsed = Date.parse(run.finished_at || "") - Date.parse(run.started_at || "");
    if (!Number.isFinite(elapsed) || elapsed < 0) { incomplete = true; continue; }
    observedNodes.add(run.node_run_id);
    weights.set(run.node_run_id, weights.get(run.node_run_id)! + elapsed);
  }
  if (nodes.some(node => (node.kind || "agent_task") === "agent_task" && ["completed", "failed"].includes(node.status) && !observedNodes.has(node.node_id))) incomplete = true;
  const dependencies = new Map(nodes.map(node => {
    const pins = node.metadata?.dependency_result_bindings;
    const selected = pins && typeof pins === "object" ? Object.keys(pins) : [];
    const parents = selected.length ? selected : [...node.depends_on, ...(dag.edges || []).filter(edge => edge.to_node_id === node.node_id).map(edge => edge.from_node_id)];
    return [node.node_id, [...new Set(parents)].filter(id => weights.has(id))];
  }));
  const paths = new Map<string, { node_ids: string[]; work_ms: number }>();
  const pending = new Set(weights.keys());
  while (pending.size) {
    let progressed = false;
    for (const id of pending) {
      const parents = dependencies.get(id)!;
      if (parents.some(parent => !paths.has(parent))) continue;
      const longest = parents.map(parent => paths.get(parent)!).sort((a, b) => b.work_ms - a.work_ms)[0];
      paths.set(id, { node_ids: [...(longest?.node_ids || []), id], work_ms: (longest?.work_ms || 0) + weights.get(id)! });
      pending.delete(id); progressed = true;
    }
    if (!progressed) { incomplete = true; break; }
  }
  const longest = [...paths.values()].sort((a, b) => b.work_ms - a.work_ms)[0];
  const bottleneck = [...weights].sort((a, b) => b[1] - a[1])[0];
  const observed = Boolean(longest && longest.work_ms > 0);
  return { measurement: "observed_node_work_lower_bound" as const, coverage: !observed ? "unavailable" : incomplete ? "partial" : "complete",
    node_ids: observed ? longest!.node_ids : [], work_ms: observed ? longest!.work_ms : null,
    bottleneck_node_id: bottleneck?.[1] ? bottleneck[0] : null };
}
