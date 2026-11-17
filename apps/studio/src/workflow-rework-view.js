function escapeHtml(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

export function workflowReworkPolicy(nodes, source) {
  const policy = source.rework || source.config?.rework;
  if (!policy || (source.kind || source.type) !== "human_gate" || source.human_gate?.category || source.config?.human_gate?.category) return policy || null;
  const returnNode = nodes.find(node => (node.node_id || node.id) === policy.return_to_node_id);
  const scope = policy.allowed_target_node_ids?.length ? policy : returnNode?.rework || returnNode?.config?.rework;
  if (!scope?.allowed_target_node_ids?.length) return policy;
  return { ...policy, allowed_target_node_ids: scope.allowed_target_node_ids, target_node_ids_path: "target_node_ids",
    return_to_node_id: scope.return_to_node_id || policy.return_to_node_id,
    max_rounds: policy.max_rounds == null ? scope.max_rounds : Math.min(policy.max_rounds, scope.max_rounds ?? policy.max_rounds) };
}

export function buildWorkflowReworkLayout(nodes, layout) {
  const positions = new Map(layout.nodes.map(node => [node.id, node]));
  const labels = new Map(nodes.map(node => [node.node_id || node.id, node.name || node.node_id || node.id]));
  const edges = [];
  for (const source of nodes) {
    const policy = workflowReworkPolicy(nodes, source);
    const sourceId = source.node_id || source.id;
    const from = positions.get(sourceId);
    if (!policy || !from || from.invalid) continue;
    const targets = policy.target_node_ids_path && policy.allowed_target_node_ids?.length
      ? policy.allowed_target_node_ids : [policy.return_to_node_id];
    for (const targetId of new Set(targets)) {
      const to = positions.get(targetId);
      if (!to || to.invalid) continue;
      const human = (source.kind || source.type) === "human_gate";
      const direct = human && Boolean(policy.target_node_ids_path && policy.allowed_target_node_ids?.length);
      const label = human ? direct ? "驳回后定向返工" : "驳回后调整" : "按需返工";
      const laneY = layout.bounds.contentHeight + 32 + edges.length * 38;
      const fromX = from.x + from.width;
      const fromY = from.y + from.height * 0.62;
      const toX = to.x + to.width;
      const toY = to.y + to.height * (human ? 0.82 : 0.66);
      const exitX = fromX + 12;
      const entryX = toX + (human ? 28 : 14);
      const labelX = (exitX + entryX) / 2;
      edges.push({ from: sourceId, to: targetId, human, direct, label, laneY, labelX,
        title: `${labels.get(sourceId)} → ${labels.get(targetId)}：${label}；${policy.when?.path || "decision"} ${policy.when?.operator || ""} ${JSON.stringify(policy.when?.value) ?? ""}。返工完成回到 ${labels.get(policy.return_to_node_id) || policy.return_to_node_id}，未选中节点保留结果。`,
        path: `M ${fromX} ${fromY} H ${exitX} V ${laneY} H ${entryX} V ${toY} H ${toX}`,
        arrow: `M ${toX + 7} ${toY - 4} L ${toX} ${toY} L ${toX + 7} ${toY + 4}`,
        maxX: Math.max(exitX, entryX, labelX + 58) + 12 });
    }
  }
  return { edges, width: Math.max(layout.width, ...edges.map(edge => edge.maxX)),
    height: edges.length ? Math.max(layout.height, edges.at(-1).laneY + 24) : layout.height };
}

export function renderWorkflowReworkEdges(rework) {
  return rework.edges.map(edge => `<g class="workflow-rework-edge ${edge.human ? "is-human" : ""}" data-workflow-rework-from="${escapeHtml(edge.from)}" data-workflow-rework-to="${escapeHtml(edge.to)}"><title>${escapeHtml(edge.title)}</title><path class="workflow-rework-track" d="${edge.path}"></path><path class="workflow-rework-arrow" d="${edge.arrow}"></path><rect x="${edge.labelX - 58}" y="${edge.laneY - 11}" width="116" height="22" rx="11"></rect><text x="${edge.labelX}" y="${edge.laneY + 4}" text-anchor="middle">${escapeHtml(edge.label)}</text></g>`).join("");
}

export function renderWorkflowReworkLegend(rework) {
  return rework.edges.length ? `<p class="workflow-rework-legend"><span><i aria-hidden="true"></i>正常流转</span><span><i class="is-rework" aria-hidden="true"></i>按需返工路径</span><small>虚线表示可选回退，不代表全部重跑；Agent 按反馈选择需要调整的节点，未选中结果保留。${rework.edges.some(edge => edge.direct) ? "人工驳回后，主 Agent 直接分派选中的开发节点；修改完成再进入 Review 和人工验收。" : ""}</small><span class="sr-only">${rework.edges.map(edge => escapeHtml(edge.title)).join("；")}</span></p>` : "";
}
