import {
  buildTaskTimeline,
  filterTaskTimeline,
  taskTimelineFilters,
} from "./task-timeline-model.js";
import { TASK_ACTIVITY_FILTERS, normalizeTaskActivityFilter } from "./task-activity-store.js";

const DEFAULT_LABELS = Object.freeze({
  all: "All",
  conversation: "Conversation",
  workflows: "Workflows",
  agents: "Agents",
  tools: "Tools",
  files: "Files",
  decisions: "Decisions",
});

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function defaultStatusTone(status) {
  const value = String(status || "").toLowerCase();
  if (["completed", "succeeded", "success"].includes(value)) return "success";
  if (["failed", "cancelled", "rejected"].includes(value)) return "danger";
  if (["waiting", "waiting_human", "pending", "blocked"].includes(value)) return "warn";
  if (["running", "in_progress"].includes(value)) return "info";
  return "neutral";
}

function defaultTaskStatusLabel(status) {
  const labels = {
    queued: "Queued",
    ready: "Ready",
    provisioning: "Preparing",
    dispatching: "Starting",
    running: "Running",
    in_progress: "Running",
    waiting_human: "Needs your decision",
    waiting_input: "Needs your decision",
    pending_approval: "Needs your decision",
    completed: "Completed",
    succeeded: "Completed",
    failed: "Failed",
    cancelled: "Cancelled",
    blocked: "Needs your decision",
    skipped: "Skipped",
  };
  const normalized = String(status || "queued").toLowerCase();
  return labels[normalized] || "In progress";
}

function taskTimelineItemAction(item, detail, escapeHtml) {
  if (item.kind === "workflow" && item.dagId) {
    return `data-action="open-task-workflow-detail" data-dag-id="${escapeHtml(item.dagId)}"`;
  }
  if (item.nodeId) {
    return `data-action="open-agent-delegation-conversation" data-dag-id="${escapeHtml(item.dagId || detail?.agent_dag?.dag_id || "")}" data-node-id="${escapeHtml(item.nodeId)}"`;
  }
  if (item.changeSetId) {
    return `data-action="open-workspace-diff-preview" data-change-set-id="${escapeHtml(item.changeSetId)}" data-path="${escapeHtml(item.relativePath || "")}"`;
  }
  if (item.artifactId) {
    return `data-action="open-artifact-preview" data-artifact-id="${escapeHtml(item.artifactId)}"`;
  }
  if (item.group === "decisions") return 'data-action="open-task-inbox"';
  return "";
}

function taskWorkflowDagFromSummary(dagId, detail = {}) {
  const dags = [...(detail.agent_dags || []), ...(detail.agent_dag ? [detail.agent_dag] : [])];
  const legacy = dags.find((dag) => dag?.dag_id === dagId) || null;
  if (legacy) return legacy;
  const run = (detail.workflow_runs || []).find((candidate) => candidate?.workflow_run_id === dagId) || null;
  return run ? {
    dag_id: run.workflow_run_id,
    title: run.title,
    objective: run.objective,
    status: run.status,
    created_at: run.created_at,
    updated_at: run.updated_at,
    nodes: run.node_summaries || [],
    budget_usage: {},
  } : null;
}

export function createTaskActivityView(dependencies = {}) {
  const escapeHtml = dependencies.escapeHtml || defaultEscapeHtml;
  const formatWorkspaceTimestamp = dependencies.formatWorkspaceTimestamp || ((value) => String(value || ""));
  const statusTone = dependencies.statusTone || defaultStatusTone;
  const taskStatusLabel = dependencies.taskStatusLabel || defaultTaskStatusLabel;
  const buildTimeline = dependencies.buildTaskTimeline || buildTaskTimeline;
  const filterTimeline = dependencies.filterTaskTimeline || filterTaskTimeline;
  const timelineFilters = dependencies.taskTimelineFilters || taskTimelineFilters;

  function renderTimeline(detail = {}, ui = {}) {
    const timeline = detail?.timeline_summary || {};
    const items = buildTimeline(detail || {}, { limit: 120, summaryOnly: timeline.loaded !== true });
    if (!items.length && !timeline.loading && !timeline.error) return "";
    const filter = normalizeTaskActivityFilter(ui.taskTimelineFilter);
    const counts = timelineFilters(items);
    const filtered = filterTimeline(items, filter);
    const visible = ui.taskTimelineExpanded ? filtered : filtered.slice(0, 8);
    return `<details class="task-activity-panel" data-workspace-focus="task-activity" aria-label="Task activity" ${ui.taskTimelineExpanded ? "open" : ""}>
    <summary class="task-activity-heading"><div><span class="task-start-kicker">Activity</span><h3>Recent activity</h3><p>Agent work, decisions, and outputs. Open for the full timeline.</p></div><span class="badge neutral">${escapeHtml(String(items.length))}</span></summary>
    <div class="task-activity-filters" role="tablist" aria-label="Filter task activity">
      ${Object.entries(DEFAULT_LABELS).filter(([id]) => id === "all" || id === filter || Number(counts[id] || 0) > 0).map(([id, label]) => `<button id="task-activity-tab-${id}" type="button" role="tab" aria-controls="task-activity-panel" tabindex="${filter === id ? "0" : "-1"}" aria-selected="${filter === id}" class="${filter === id ? "selected" : ""}" data-action="set-task-timeline-filter" data-filter="${id}">${escapeHtml(label)}<span>${escapeHtml(String(counts[id] || 0))}</span></button>`).join("")}
    </div>
    <div id="task-activity-panel" class="task-activity-list" role="tabpanel" aria-labelledby="task-activity-tab-${filter}">
      ${timeline.loading ? '<div class="agent-live-empty" role="status"><strong>Loading Timeline...</strong></div>' : ""}
      ${timeline.error ? `<div class="alert danger inline-alert" role="alert">${escapeHtml(timeline.error)}</div>` : ""}
      ${visible.map((item) => {
        const action = taskTimelineItemAction(item, detail, escapeHtml);
        const tag = action ? "button" : "article";
        return `<${tag} class="task-activity-item ${escapeHtml(item.tone)}" ${action} ${action ? 'type="button"' : ""}>
          <span class="task-activity-marker"><span class="status-dot ${escapeHtml(item.tone)} ${item.status === "running" ? "agent-running-indicator" : ""}"></span></span>
          <span class="task-activity-copy"><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.summary)}</small></span>
          <span class="task-activity-meta"><span>${escapeHtml(DEFAULT_LABELS[item.group] || item.group)}</span><time>${escapeHtml(formatWorkspaceTimestamp(item.timestamp))}</time></span>
        </${tag}>`;
      }).join("") || '<div class="task-activity-empty">No activity matches this filter.</div>'}
    </div>
    ${filtered.length > 8 ? `<button class="task-activity-toggle" type="button" data-action="toggle-task-timeline">${ui.taskTimelineExpanded ? "Show recent activity" : `Show all ${filtered.length}`}</button>` : ""}
    ${timeline.has_more ? '<button class="task-activity-toggle" type="button" data-action="load-more-task-timeline">Load more activity</button>' : ""}
  </details>`;
  }

  function renderWorkflowInspection(detail = {}, inspection = {}) {
    if (!inspection.dagId || inspection.sessionId !== detail?.session?.session_id) return "";
    const loaded = inspection.detail || null;
    const workflowRun = loaded?.workflow_run || (detail.workflow_runs || [])
      .find((run) => run?.workflow_run_id === inspection.dagId) || null;
    const dag = loaded?.dag || taskWorkflowDagFromSummary(inspection.dagId, detail);
    if (!dag) return "";
    const workflowDags = Array.isArray(loaded?.workflow?.dags) && loaded.workflow.dags.length
      ? loaded.workflow.dags
      : [dag];
    const nodes = workflowDags.flatMap((workflowDag) =>
      (Array.isArray(workflowDag.nodes) ? workflowDag.nodes : []).map((node) => ({
        ...node,
        workflow_dag_id: workflowDag.dag_id,
        workflow_dag_title: workflowDag.title || "",
      }))
    );
    const agentRuns = Array.isArray(loaded?.workflow?.agent_runs)
      ? loaded.workflow.agent_runs
      : Array.isArray(loaded?.attempts?.items)
        ? loaded.attempts.items
        : Array.isArray(loaded?.agent_runs) ? loaded.agent_runs : [];
    const tasks = Array.isArray(loaded?.workflow?.tasks)
      ? loaded.workflow.tasks
      : Array.isArray(loaded?.tasks) ? loaded.tasks : [];
    const gates = Array.isArray(loaded?.workflow?.gates)
      ? loaded.workflow.gates
      : Array.isArray(loaded?.gates) ? loaded.gates : [];
    const aggregation = loaded?.aggregation || null;
    const presentedStatus = workflowRun?.status || dag.status;
    const terminal = ["completed", "failed", "cancelled"].includes(String(presentedStatus || ""));
    const progress = workflowRun?.progress || null;
    const progressCount = (key) => {
      const value = Number(progress?.[key]);
      return progress && Number.isFinite(value) ? value : 0;
    };
    const completedCount = progressCount("completed") + progressCount("skipped");
    const runningCount = progressCount("running");
    const waitingCount = progressCount("waiting");
    const failedCount = progressCount("failed");
    const cancelledCount = progressCount("cancelled");
    const totalCount = Number(workflowRun?.progress?.total ?? nodes.length) || nodes.length;
    const remainingCount = Math.max(0, totalCount - completedCount);
    const currentWork = waitingCount > 0
      ? `${waitingCount} decision${waitingCount === 1 ? "" : "s"} needs attention`
      : runningCount > 0
        ? `${runningCount} step${runningCount === 1 ? "" : "s"} in progress`
        : failedCount > 0
          ? `${failedCount} step${failedCount === 1 ? "" : "s"} needs recovery`
          : terminal
            ? "Workflow finished"
            : "Preparing the next step";
    const nodeRows = nodes.map((node) => {
      const nodeDagId = node.workflow_dag_id || dag.dag_id;
      const delegation = (detail.agent_delegations || []).find((item) => item.dag_id === nodeDagId && item.node_id === node.node_id) || null;
      const task = tasks.find((item) => item.task_id === node.task_id) || null;
      const gate = gates.find((item) => item.dag_id === nodeDagId && item.node_id === node.node_id) || null;
      const runs = agentRuns.filter((run) => run.workflow_run_id === nodeDagId && run.node_run_id === node.node_id);
      const latestRun = [...runs].sort((left, right) => Number(right.attempt || 0) - Number(left.attempt || 0))[0] || null;
      const inspectable = Boolean(delegation?.agent_run_id || delegation?.child_session_id);
      return `<article class="task-workflow-step ${escapeHtml(String(node.status || "queued"))}">
      <span class="status-dot ${escapeHtml(statusTone(node.status || "queued"))}"></span>
      <div><strong>${escapeHtml(node.name || task?.title || "Workflow step")}</strong><small>${escapeHtml(delegation?.latest_summary || gate?.prompt || task?.objective || node.objective || taskStatusLabel(node.status || "queued"))}</small></div>
      <div class="task-workflow-step-meta"><span class="badge ${escapeHtml(statusTone(node.status || "queued"))}">${escapeHtml(taskStatusLabel(node.status || "queued"))}</span>${nodeDagId !== dag.dag_id ? `<small>${escapeHtml(node.workflow_dag_title || "Child workflow")}</small>` : ""}${gate ? `<small>${escapeHtml(`Gate: ${taskStatusLabel(gate.status || "pending")}`)}</small>` : ""}${runs.length > 1 ? `<small>${escapeHtml(`${runs.length} attempts`)}</small>` : ""}${latestRun?.error_code ? `<details class="task-technical-details"><summary>Technical details</summary><code>${escapeHtml(latestRun.error_code)}</code></details>` : ""}</div>
      ${inspectable ? `<button class="secondary compact-button" type="button" data-action="open-agent-delegation-conversation" data-dag-id="${escapeHtml(nodeDagId)}" data-node-id="${escapeHtml(node.node_id)}">Open Agent</button>` : ""}
    </article>`;
    }).join("");
    const presentedStatusLabel = taskStatusLabel(presentedStatus || "queued");
    const finalResult = workflowRun?.result_summary || aggregation?.summary
      ? `<p>${escapeHtml(workflowRun?.result_summary || aggregation.summary)}</p>`
      : terminal
        ? `<p>${escapeHtml(["completed", "succeeded"].includes(String(presentedStatus)) ? "Workflow completed. The final Main Agent result is recorded with this run." : `Workflow ended with status ${presentedStatusLabel}.`)}</p>`
        : `<p>This workflow is still executing. Open it again to refresh the latest node results.</p>`;
    const drawerTitleId = `task-workflow-inspection-title-${escapeHtml(dag.dag_id)}`;
    return `<div class="agent-delegation-backdrop task-workflow-inspection-backdrop" data-task-workflow-inspection-backdrop data-action="close-task-workflow-detail">
    <section class="task-workflow-inspection-drawer prototype-secondary-surface" role="dialog" aria-modal="true" aria-labelledby="${drawerTitleId}" data-task-workflow-inspection-drawer data-dag-id="${escapeHtml(dag.dag_id)}">
      <header class="agent-delegation-drawer-header"><div><span class="task-start-kicker">Workflow details</span><h3 id="${drawerTitleId}">${escapeHtml(dag.title || "Workflow")}</h3><p>${escapeHtml(dag.objective || "Review the plan, progress, and outputs for this Task.")}</p></div><button class="icon-button" type="button" data-action="close-task-workflow-detail" title="Close workflow details" aria-label="Close workflow details">&#10005;</button></header>
      <div class="task-workflow-inspection-body">
        ${inspection.loading ? '<div class="agent-live-empty" role="status"><strong>Loading Workflow details...</strong><p>Nodes, attempts, gates, and the final result are loading on demand.</p></div>' : ""}
        ${inspection.error ? `<div class="alert danger" role="alert"><span>${escapeHtml(inspection.error)}</span><button class="secondary" type="button" data-action="retry-task-workflow-detail" data-dag-id="${escapeHtml(dag.dag_id)}">Retry</button></div>` : ""}
        ${!inspection.loading && !inspection.error ? `<section class="task-workflow-run-summary"><header><div><span class="task-start-kicker">Workflow progress</span><h4>${escapeHtml(currentWork)}</h4></div><span class="badge ${escapeHtml(statusTone(presentedStatus))}">${escapeHtml(presentedStatusLabel)}</span></header><div class="task-workflow-progress-copy"><strong>${escapeHtml(`${completedCount} of ${totalCount} steps complete`)}</strong><span>${escapeHtml(remainingCount ? `${remainingCount} remaining` : "No remaining steps")}</span></div><div class="task-workflow-progress-bar" role="progressbar" aria-label="Workflow progress" aria-valuemin="0" aria-valuemax="${escapeHtml(String(totalCount))}" aria-valuenow="${escapeHtml(String(completedCount))}"><span style="width:${escapeHtml(String(totalCount ? Math.min(100, completedCount / totalCount * 100) : 0))}%"></span></div><dl><div><dt>Running</dt><dd>${escapeHtml(String(runningCount))}</dd></div><div><dt>Waiting</dt><dd>${escapeHtml(String(waitingCount))}</dd></div><div><dt>Needs recovery</dt><dd>${escapeHtml(String(failedCount))}</dd></div></dl><small>Updated ${escapeHtml(formatWorkspaceTimestamp(workflowRun?.updated_at || dag.updated_at))}</small></section><section class="task-workflow-final-result"><header><strong>${terminal ? "Final result" : "Current result"}</strong><span class="badge ${escapeHtml(statusTone(presentedStatus))}">${escapeHtml(presentedStatusLabel)}</span></header>${finalResult}</section><section class="task-workflow-steps"><header><strong>Workflow steps</strong><small>${escapeHtml(`${nodes.length} steps${workflowDags.length > 1 ? ` · ${workflowDags.length} workflows` : ""} · ${workflowRun?.attempt_count ?? agentRuns.length} Agent runs${gates.length ? ` · ${gates.length} approval${gates.length === 1 ? "" : "s"}` : ""}`)}</small></header>${nodeRows || '<div class="task-activity-empty">No Workflow steps were recorded.</div>'}</section>` : ""}
      </div>
      <footer class="agent-delegation-drawer-footer"><details class="task-workflow-technical-record"><summary>Technical record</summary><code>${escapeHtml(`Run ${dag.dag_id}`)}</code></details><button class="secondary" type="button" data-action="close-task-workflow-detail">Close</button></footer>
    </section>
  </div>`;
  }

  function mountWorkflowInspectionSurface(documentRef, detail, inspection) {
    const html = renderWorkflowInspection(detail, inspection);
    const existing = documentRef.querySelector("[data-task-workflow-inspection-backdrop]");
    if (!html) {
      existing?.remove();
      return;
    }
    if (existing) existing.outerHTML = html;
    else documentRef.getElementById("root")?.insertAdjacentHTML("beforeend", html);
  }

  return {
    renderTaskActivityTimeline: renderTimeline,
    renderTaskWorkflowInspectionModal: renderWorkflowInspection,
    mountTaskWorkflowInspectionSurface: mountWorkflowInspectionSurface,
  };
}

export { taskWorkflowDagFromSummary };
