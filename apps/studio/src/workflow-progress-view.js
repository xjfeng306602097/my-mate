import { buildDagLayout } from "./dag-layout.js";
import { renderWorkflowTiming } from "./workflow-timing-view.js";
import { buildWorkflowReworkLayout, renderWorkflowReworkEdges, renderWorkflowReworkLegend } from "./workflow-rework-view.js";

function escapeHtml(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

const STATUS_LABELS = { running: "Running", completed: "Completed", waiting_human: "Needs your decision",
  blocked: "Blocked", failed: "Failed", queued: "Queued", skipped: "Skipped", cancelled: "Cancelled",
  paused: "Paused", draft: "Not started", ready: "Ready" };

export function workflowProgressModel(detail, selectedNodeId = "") {
  const dag = detail?.dag;
  if (!dag?.dag_id) return null;
  const nodes = Array.isArray(dag.nodes) ? dag.nodes : [];
  const gates = (detail.gates || []).filter(gate => gate.status === "pending");
  const edges = new Map();
  const addEdge = (from, to) => {
    if (from && to) edges.set(JSON.stringify([from, to]), { id: JSON.stringify([from, to]), from, to });
  };
  for (const edge of dag.edges || []) addEdge(edge.from_node_id, edge.to_node_id);
  for (const node of nodes) for (const dependency of node.depends_on || []) addEdge(dependency, node.node_id);
  const steps = nodes.map(node => {
    const gate = gates.find(item => item.node_id === node.node_id);
    const status = gate ? "waiting_human" : node.status || "queued";
    const dependencies = [...edges.values()].filter(edge => edge.to === node.node_id).map(edge => edge.from);
    const ready = status === "queued" && dependencies.every(id => nodes.find(item => item.node_id === id)?.status === "completed");
    const revision = Number(node.metadata?.rework_history?.length || 0);
    return { ...node, status, gate, dependencies, revision, ready, label: STATUS_LABELS[status] || status,
      tone: status === "completed" ? "success" : status === "running" ? "info" :
        ["waiting_human", "blocked", "paused"].includes(status) ? "warn" : status === "failed" ? "danger" : "neutral" };
  });
  const current = steps.filter(node => ["running", "waiting_human", "blocked", "failed"].includes(node.status));
  const selected = steps.find(node => node.node_id === selectedNodeId) || current[0] || steps.find(node => node.ready) || steps[0] || null;
  return { dag, steps, edges: [...edges.values()], current, selected, executing: dag.status === "running",
    completed: steps.filter(node => node.status === "completed").length,
    skipped: steps.filter(node => node.status === "skipped").length,
    label: STATUS_LABELS[dag.status] || dag.status || "Unknown" };
}

export function renderWorkflowProgressPanel(detail, { selectedNodeId = "", compact = false, header = "", expandedNodeId = "" } = {}) {
  const finalStep = compact && detail?.dag?.status === "completed" ? [...(detail.dag.nodes || [])].reverse().find(node => node.status === "completed") : null;
  const model = workflowProgressModel(detail, selectedNodeId || finalStep?.node_id);
  if (!model) return "";
  const { dag, steps, selected } = model;
  const layout = buildDagLayout(steps.map((node, order) => ({ id: node.node_id, order, width: compact ? 216 : 232, height: compact ? node.revision ? 132 : 104 : 148 })), model.edges,
    { columnGap: compact ? 116 : 56, rowGap: compact ? 24 : 32, minWidth: 280, minHeight: 210, centerColumns: compact });
  const positions = new Map(layout.nodes.map(node => [node.id, node]));
  const reworkLayout = buildWorkflowReworkLayout(steps, layout);
  const nodeById = new Map(steps.map(node => [node.node_id, node]));
  const route = selected?.binding_snapshot || {};
  const activeSummary = dag.status === "paused" ? "Workflow paused; completed results are saved." :
    dag.status === "completed" ? "All workflow steps are settled." : dag.status === "cancelled" ? "Execution stopped; recorded results are retained." :
    model.current.length ? model.current.map(node => `${node.name}: ${node.label}`).join(" · ") :
    dag.status === "failed" ? "Execution stopped; recorded results are retained." : "Waiting for the scheduler or dependencies.";
  const rework = steps.filter(node => node.revision);
  const transition = rework.flatMap(node => node.metadata.rework_history)
    .filter(entry => nodeById.has(entry.source_node_id) && entry.target_node_ids?.some(nodeId => nodeById.has(nodeId)))
    .sort((left, right) => String(left.recorded_at || "").localeCompare(String(right.recorded_at || ""))).at(-1);
  const transitionTargets = [...new Set(transition?.target_node_ids || [])].map(nodeId => nodeById.get(nodeId)).filter(Boolean);
  const transitionFeedback = transition?.human_feedback || (transition?.feedback || []).filter(item => typeof item === "string").join("\n");
  const transitionReturn = nodeById.get(transition?.return_to_node_id);
  const transitionNotice = transition ? `<details class="workflow-progress-transition" data-workflow-transition-source="${escapeHtml(transition.source_node_id)}" data-workflow-transition-key="${escapeHtml(JSON.stringify([transition.source_node_id, transition.round, transition.recorded_at]))}"><summary><span>最近流转 · 第 ${Number(transition.round) || 1} 轮返工</span><strong>${escapeHtml(nodeById.get(transition.source_node_id).name)} → ${escapeHtml(transitionTargets.map(node => node.name).join("、"))}</strong><small>查看返工原因与回流位置</small></summary><div>${transitionFeedback ? `<p>${escapeHtml(transitionFeedback)}</p>` : ""}<p>${transitionReturn ? `返工完成后回到 ${escapeHtml(transitionReturn.name)}；` : ""}未选中的节点保留原结果。</p>${Number.isFinite(Date.parse(transition.recorded_at)) ? `<time datetime="${escapeHtml(transition.recorded_at)}">${escapeHtml(new Date(transition.recorded_at).toLocaleString())}</time>` : ""}</div></details>` : "";
  const attention = steps.filter(node => ["waiting_human", "blocked", "failed"].includes(node.status)).length;
  const running = model.executing ? steps.filter(node => node.status === "running").length : 0;
  const tone = dag.status === "completed" ? "success" : dag.status === "failed" ? "danger" : ["waiting_human", "paused", "blocked"].includes(dag.status) ? "warn" : model.executing ? "info" : "neutral";
  const inspector = selected ? `<p>${escapeHtml(selected.objective || "No task description recorded.")}</p><small>Depends on: ${escapeHtml(selected.dependencies.map(id => nodeById.get(id)?.name || id).join(", ") || "Start node")}</small>${route.model ? `<small>Model: ${escapeHtml(route.model)}${route.provider_connection_id ? ` · ${escapeHtml(route.provider_connection_id)}` : ""}</small>` : ""}${selected.gate ? `<p class="workflow-progress-decision"><strong>Waiting for you</strong> ${escapeHtml(selected.gate.prompt || "Review this step in the conversation to continue.")}</p>` : ""}${selected.task_id && ["agent_task", "review_loop", "reviewer"].includes(selected.kind) && !["queued", "skipped"].includes(selected.status) ? `<button class="secondary" type="button" data-action="open-agent-delegation-conversation" data-dag-id="${escapeHtml(dag.dag_id)}" data-node-id="${escapeHtml(selected.node_id)}">Open Agent conversation</button>` : ""}` : "";
  return `<section class="workflow-progress-panel ${compact ? "is-compact" : ""}" aria-label="Workflow execution progress" data-workflow-progress-dag-id="${escapeHtml(dag.dag_id)}" data-workflow-status="${escapeHtml(dag.status)}">
    ${header || `<header class="workflow-progress-header"><div><small class="workflow-progress-eyebrow">Workflow progress</small><strong>${escapeHtml(dag.title || "Task workflow")}</strong></div><span class="badge ${tone}" data-workflow-progress-status>${escapeHtml(model.label)}</span></header>`}
    ${compact ? `<div class="conversation-workflow-progress" role="status" aria-live="polite" aria-atomic="true"><span><strong>${model.completed} / ${steps.length} completed</strong>${model.skipped ? ` · ${model.skipped} skipped` : ""}<span class="conversation-workflow-stage"> · ${escapeHtml(activeSummary)}</span></span><progress aria-label="Resolved workflow steps" max="${Math.max(1, steps.length)}" value="${model.completed + model.skipped}"></progress></div>` : `<div class="workflow-progress-overview"><div class="workflow-progress-current" role="status" aria-live="polite" aria-atomic="true"><strong>Current stage</strong><span>${escapeHtml(activeSummary)}</span><div class="workflow-progress-counts"><span><b>${running}</b> running</span><span class="${attention ? "has-attention" : ""}"><b>${attention}</b> need attention</span><span><b>${steps.filter(node => node.status === "queued").length}</b> queued</span></div></div>
    <div class="workflow-progress-completion"><strong>${model.completed + model.skipped}<small> / ${steps.length} settled</small></strong><progress aria-label="Resolved workflow steps" max="${Math.max(1, steps.length)}" value="${model.completed + model.skipped}"></progress><span>${model.completed} completed · ${model.skipped} skipped / ${steps.length} steps</span></div></div>
    <div class="workflow-progress-legend" aria-label="Workflow status legend">${["running", "completed", "waiting_human", "failed", "queued", "skipped"].map(status => `<span data-status="${status}"><i aria-hidden="true"></i>${STATUS_LABELS[status]}</span>`).join("")}</div>`}
    ${transitionNotice}
    ${renderWorkflowReworkLegend(reworkLayout)}
    ${renderWorkflowTiming(detail)}
    <div class="workflow-progress-surface" role="region" tabindex="0" aria-label="Scrollable live workflow map"><div class="workflow-progress-canvas" style="width:${reworkLayout.width}px;height:${reworkLayout.height}px">
      <svg viewBox="0 0 ${reworkLayout.width} ${reworkLayout.height}" aria-hidden="true">${layout.edges.filter(edge => edge.valid).map(edge => {
        const from = nodeById.get(edge.from), to = nodeById.get(edge.to);
        const active = model.executing && from?.status === "completed" && to?.status === "running";
        const waiting = from?.status === "completed" && to?.status === "waiting_human";
        const completed = from?.status === "completed" && to?.status === "completed";
        const related = selected && (edge.from === selected.node_id || edge.to === selected.node_id);
        const bend = (edge.fromX + edge.toX) / 2;
        const curve = `M ${edge.fromX} ${edge.fromY} C ${bend} ${edge.fromY}, ${bend} ${edge.toY}, ${edge.toX} ${edge.toY}`;
        return `<g class="workflow-progress-edge ${active ? "is-active" : waiting ? "is-waiting" : completed ? "is-completed" : ""} ${related ? "is-related" : ""}" data-workflow-edge-from="${escapeHtml(edge.from)}" data-workflow-edge-to="${escapeHtml(edge.to)}"><path class="workflow-progress-edge-track" d="${curve}"></path>${active ? `<path class="workflow-progress-edge-flow" d="${curve}" pathLength="100"></path>` : ""}<path d="M ${edge.toX - 7} ${edge.toY - 4} L ${edge.toX} ${edge.toY} L ${edge.toX - 7} ${edge.toY + 4}"></path></g>`;
      }).join("")}${renderWorkflowReworkEdges(reworkLayout)}</svg>
      ${steps.map((node, index) => {
        const position = positions.get(node.node_id);
        const binding = node.binding_snapshot || {};
        return `<button type="button" class="workflow-progress-node tone-${node.tone} ${model.executing && node.status === "running" ? "is-executing" : ""} ${selected?.node_id === node.node_id ? "selected" : ""}" data-action="select-workflow-progress-node" data-dag-id="${escapeHtml(dag.dag_id)}" data-node-id="${escapeHtml(node.node_id)}" data-status="${escapeHtml(node.status)}" aria-pressed="${selected?.node_id === node.node_id}" aria-label="${escapeHtml(`${node.name}, ${node.label}`)}" style="left:${position.x}px;top:${position.y}px"><span class="workflow-progress-node-heading"><span class="workflow-progress-node-status"><i aria-hidden="true"></i>${escapeHtml(node.label)}</span><span class="workflow-progress-node-index" aria-hidden="true">${String(index + 1).padStart(2, "0")}</span></span><strong>${escapeHtml(node.name || node.node_id)}</strong><small title="${escapeHtml(binding.model || "")}">${escapeHtml(binding.model || String(node.kind || "step").replaceAll("_", " "))}</small>${node.revision ? `<small>Revision ${node.revision} · previous results saved</small>` : ""}</button>`;
      }).join("")}
    </div></div>
    ${selected ? compact ? `<details class="workflow-progress-inspector" aria-label="Selected workflow step" data-workflow-selected-node="${escapeHtml(selected.node_id)}" ${selected.gate || expandedNodeId === selected.node_id ? "open" : ""}><summary><span><strong>${escapeHtml(selected.name || selected.node_id)}</strong><small>${escapeHtml(route.model || selected.kind)} · ${escapeHtml(selected.label)}</small></span><span>Step details <span aria-hidden="true">↗</span></span></summary><div class="workflow-progress-inspector-body">${inspector}</div></details>` : `<section class="workflow-progress-inspector" aria-label="Selected workflow step" data-workflow-selected-node="${escapeHtml(selected.node_id)}"><header><strong>${escapeHtml(selected.name || selected.node_id)}</strong><span class="badge ${selected.tone}">${escapeHtml(selected.label)}</span></header>${inspector}</section>` : ""}
    ${rework.length ? `<details class="workflow-progress-revisions"><summary>Revisions · ${rework.length} affected steps</summary>${rework.map(node => `<p>${escapeHtml(node.name)} · revision ${node.revision} · previous results preserved</p>`).join("")}</details>` : ""}
  </section>`;
}
