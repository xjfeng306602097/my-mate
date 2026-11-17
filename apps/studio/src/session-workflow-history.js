const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const LABELS = { running: "Running", queued: "Queued", waiting_human: "Needs your decision", paused: "Paused", completed: "Completed", failed: "Failed", cancelled: "Cancelled" };
const escapeHtml = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");

function readableSummary(run) {
  const value = String(run.result_summary || "").trim();
  if (value.startsWith("{") || value.startsWith("[")) {
    try {
      const parsed = JSON.parse(value);
      return [parsed?.summary, parsed?.text, run.objective].find(item => typeof item === "string" && item.trim()) || "";
    } catch { return run.objective || ""; }
  }
  return value || run.objective || "";
}

function displayTime(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function sessionWorkflowHistoryModel(items = [], sessionId = "", selectedDagId = "") {
  const runs = [...new Map(items.filter(run => run?.session_id === sessionId && run.workflow_run_id)
    .map(run => [run.workflow_run_id, run])).values()].sort((left, right) =>
    String(right.started_at || right.created_at || "").localeCompare(String(left.started_at || left.created_at || "")) ||
    right.workflow_run_id.localeCompare(left.workflow_run_id));
  const present = run => ({ ...run, selected: run.workflow_run_id === selectedDagId, label: LABELS[run.status] || run.status || "Unknown",
    currentSteps: (run.node_summaries || []).filter(node => ["running", "waiting_human"].includes(node.status)).map(node => node.name).filter(Boolean) });
  return { ongoing: runs.filter(run => !TERMINAL.has(run.status)).map(present), history: runs.filter(run => TERMINAL.has(run.status)).map(present), total: runs.length };
}

export function conversationWorkflowNavigationModel(detail, proposal = null, selection = null) {
  const sessionId = detail?.session?.session_id;
  if (!sessionId) return { sessionId: "", current: null, runs: [], plans: [], count: 0 };
  const current = selection?.embedded && selection.sessionId === sessionId ? selection : null;
  const items = [...(detail.workflow_runs || []), ...(current?.history?.items || [])];
  if (current?.dagId && !current.proposalId && !items.some(run => run.workflow_run_id === current.dagId)) {
    items.push({ workflow_run_id: current.dagId, session_id: sessionId, title: current.runtime?.dag?.title || "Workflow", status: current.runtime?.dag?.status || "Loading" });
  }
  const model = sessionWorkflowHistoryModel(items, sessionId);
  const runs = [...model.ongoing, ...model.history];
  const candidates = [proposal, current?.proposalId ? current.proposal || (proposal?.proposal_id === current.proposalId ? proposal : { proposal_id: current.proposalId, session_id: sessionId, title: "Workflow plan" }) : null];
  const plans = [...new Map(candidates.filter(candidate => candidate?.proposal_id && candidate.session_id === sessionId &&
    (current?.proposalId === candidate.proposal_id || ["draft", "review_ready"].includes(candidate.status)))
    .map(candidate => [candidate.proposal_id, candidate])).values()];
  return { sessionId, current, runs, plans, count: runs.length + plans.filter(plan => !runs.some(run => run.workflow_run_id === plan.compiled_agent_dag_id)).length };
}

const VIEW_ICONS = {
  conversation: '<svg class="task-workflow-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14v10H7l-4 3V4Z"/></svg>',
  workflows: '<svg class="task-workflow-icon" viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="13" y="13" width="5" height="5" rx="1"/><path d="M4.5 7v6a2.5 2.5 0 0 0 2.5 2.5h6M7 4.5h6a2.5 2.5 0 0 1 2.5 2.5v6"/></svg>',
  history: '<svg class="task-workflow-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="M10 5v5l3 2"/></svg>',
  browser: '<svg class="task-workflow-icon" viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="3" width="16" height="14" rx="2"/><path d="M2 7h16M5 5h1m2 0h1"/></svg>',
  chevron: '<svg class="task-workflow-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="m6 8 4 4 4-4"/></svg>',
};

export function renderConversationWorkflowLinks(detail, proposal = null, selection = null, preview = null, workspace = {}) {
  const { sessionId, current, count } = conversationWorkflowNavigationModel(detail, proposal, selection);
  if (!sessionId) return "";
  const browserAvailable = preview?.previewSessionId && preview.taskId === sessionId && preview.status !== "closed";
  const fileId = workspace.activeFileId || "";
  const browserOpen = Boolean(browserAvailable && preview.expanded && !current && !fileId);
  const pages = browserAvailable ? preview.tabs?.length ? preview.tabs : [{ tab_id: preview.activeTabId || "preview", title: preview.url || preview.allowedOrigin || "Web page" }] : [];
  const activePageId = preview?.activeTabId || pages[0]?.tab_id;
  const attributes = (key, selected) => `id="conversation-workflow-tab-${escapeHtml(key)}" role="tab" aria-selected="${selected}" aria-controls="conversation-workflow-panel" tabindex="${selected ? "0" : "-1"}"`;
  return `<nav class="task-conversation-workflows" aria-label="Conversation views">
    <div class="task-conversation-view-tabs" role="tablist" aria-label="Conversation views">
      <button type="button" class="task-conversation-workflow-link is-conversation" ${attributes("conversation", !current && !browserOpen && !fileId)} data-action="return-from-workflow-preview">${VIEW_ICONS.conversation}<span>Conversation</span></button>
      <button type="button" class="task-conversation-workflow-link" ${attributes("workflows", Boolean(current))} data-action="open-conversation-workflows">${VIEW_ICONS.workflows}<span>Workflows</span><span class="task-workflow-view-count">${count}${current?.history?.hasMore ? "+" : ""}</span></button>
      ${(workspace.files || []).map(file => `<div class="workspace-resource-tab"><button type="button" class="task-conversation-workflow-link" ${attributes(`file-${file.id}`, fileId === file.id)} data-action="workspace-file-select" data-file-id="${escapeHtml(file.id)}" title="${escapeHtml(file.name)}"><span aria-hidden="true">▤</span><span>${escapeHtml(file.name)}</span></button><button type="button" class="workspace-tab-close" data-action="workspace-file-close" data-file-id="${escapeHtml(file.id)}" aria-label="Close ${escapeHtml(file.name)}">&times;</button></div>`).join("")}
      ${pages.map(tab => `<div class="workspace-resource-tab ${browserOpen && tab.tab_id === activePageId ? "is-active" : ""}"><button type="button" class="task-conversation-workflow-link" ${attributes(`page-${tab.tab_id}`, browserOpen && tab.tab_id === activePageId)} data-action="browser-tab-switch" data-tab-id="${escapeHtml(tab.tab_id)}" title="${escapeHtml(tab.url || preview.url || "")}">${VIEW_ICONS.browser}<span>${escapeHtml(tab.title || tab.url || "New tab")}</span></button><button type="button" class="workspace-tab-close" data-action="browser-tab-close" data-tab-id="${escapeHtml(tab.tab_id)}" aria-label="Close tab ${escapeHtml(tab.title || "page")}">&times;</button></div>`).join("")}
    </div>
    ${browserAvailable ? `<button type="button" class="workspace-new-tab" data-action="browser-tab-new" aria-label="New browser tab" title="New browser tab">+</button>` : ""}
    <button type="button" class="task-workflow-history-entry" data-action="open-session-workflow-history" data-session-id="${escapeHtml(sessionId)}">${VIEW_ICONS.history}<span>All records</span></button>
  </nav>`;
}

export function renderConversationWorkflowPicker(detail, proposal = null, selection = null) {
  const { sessionId, current, runs, plans } = conversationWorkflowNavigationModel(detail, proposal, selection);
  if (!current || current.historyOnly) return "";
  const selected = current.proposalId ? plans.find(plan => plan.proposal_id === current.proposalId) : runs.find(run => run.workflow_run_id === current.dagId);
  const dag = current.runtime?.dag;
  const title = current.proposal?.title || dag?.title || selected?.title || "Workflow";
  const status = dag?.status || (current.proposalId ? "draft" : selected?.status);
  const tone = status === "completed" ? "success" : status === "failed" ? "danger" : ["waiting_human", "paused", "blocked"].includes(status) ? "warn" : status === "running" ? "info" : "neutral";
  const nodeCount = dag?.nodes?.length ?? current.proposal?.dag_definition?.nodes?.length ?? selected?.progress?.total;
  const runButton = run => `<button type="button" class="conversation-workflow-option" data-action="open-task-workflow-progress" data-session-id="${escapeHtml(sessionId)}" data-dag-id="${escapeHtml(run.workflow_run_id)}" data-conversation-workflow-id="${escapeHtml(run.workflow_run_id)}" aria-pressed="${!current.proposalId && current.dagId === run.workflow_run_id}"><span class="conversation-workflow-option-dot" data-status="${escapeHtml(run.status)}" aria-hidden="true"></span><span><strong>${escapeHtml(run.title || "Task workflow")}</strong><small>${escapeHtml(run.label)}${run.progress ? ` · ${Number(run.progress.completed || 0)} / ${Number(run.progress.total || 0)} completed` : ""}</small></span></button>`;
  return `<header class="workflow-progress-header conversation-workflow-toolbar"><div><small class="conversation-workflow-eyebrow">${dag ? "Execution" : "Plan preview"}</small>
    <details class="conversation-workflow-picker" ${current.pickerOpen ? "open" : ""}><summary aria-label="Choose a workflow" data-action="toggle-conversation-workflow-picker"><strong>${escapeHtml(title)}</strong>${VIEW_ICONS.chevron}</summary>
      <div class="conversation-workflow-menu"><div class="conversation-workflow-menu-scroll">
        ${runs.length ? `<small class="conversation-workflow-menu-label">Executions</small>${runs.map(runButton).join("")}` : ""}
        ${plans.length ? `<small class="conversation-workflow-menu-label">Plans</small>${plans.map(plan => `<button type="button" class="conversation-workflow-option" data-action="preview-proposal-workflow" data-session-id="${escapeHtml(sessionId)}" data-proposal-id="${escapeHtml(plan.proposal_id)}" data-conversation-plan-id="${escapeHtml(plan.proposal_id)}" aria-pressed="${current.proposalId === plan.proposal_id}"><span class="conversation-workflow-option-dot" data-status="draft" aria-hidden="true"></span><span><strong>${escapeHtml(plan.title || "Workflow plan")}</strong><small>${plan.compiled_agent_dag_id ? "Plan · Started" : "Plan · Not started"}</small></span></button>`).join("")}` : ""}
      </div><button type="button" class="conversation-workflow-menu-history" data-action="open-session-workflow-history" data-session-id="${escapeHtml(sessionId)}">${VIEW_ICONS.history}All records</button></div>
    </details>
    <small class="conversation-workflow-meta">${Number.isFinite(nodeCount) ? `${nodeCount} steps` : ""}${dag?.created_at || current.proposal?.created_at ? ` · ${escapeHtml(displayTime(dag?.created_at || current.proposal.created_at))}` : ""}</small></div>
    <span class="conversation-workflow-status ${tone}" data-workflow-progress-status><i aria-hidden="true"></i>${escapeHtml(LABELS[status] || (status === "draft" ? "Not started" : status || "Loading"))}</span>
  </header>`;
}

export function workflowInspectionWorkspace(detail, runtime) {
  if (!detail?.session?.session_id || runtime?.dag?.session_id !== detail.session.session_id) return detail;
  const dag = runtime.dag;
  const delegations = (dag.nodes || []).map(node => {
    const existing = (detail.agent_delegations || []).find(item => item.dag_id === dag.dag_id && item.node_id === node.node_id);
    if (existing) return { ...existing };
    const task = (runtime.tasks || []).find(item => item.task_id === node.task_id);
    const runs = (runtime.agent_runs || []).filter(item => item.workflow_run_id === dag.dag_id && item.node_run_id === node.node_id);
    const run = runs.find(item => item.agent_run_id === task?.assigned_agent_run_id) ||
      [...runs].sort((left, right) => String(right.created_at || "").localeCompare(String(left.created_at || "")))[0];
    const binding = node.binding_snapshot || {};
    return { dag_id: dag.dag_id, node_id: node.node_id, task_id: node.task_id, node_name: node.name,
      objective: task?.objective || node.objective || "", status: node.status, agent_run_id: run?.agent_run_id || null,
      agent_id: binding.agent_id, agent_name: binding.agent_name, model: binding.model, agent_version: binding.agent_version,
      role: binding.agent_role, skills: (binding.skill_policy?.locked_skills || []).map(skill => skill.skill_id),
      child_session_id: run?.session_id || run?.metadata?.child_session_id || null, parent_session_id: dag.session_id,
      output_contract: task?.expected_output || {}, acceptance_criteria: task?.acceptance_criteria || [], verification_steps: task?.verification_steps || [],
      acceptance_result: { status: "not_required", evidence: {} }, inspection_loaded: false, messages: [], actions: [], artifacts: [], events: [],
    };
  });
  return { ...detail, agent_dag: dag, agent_dag_gates: runtime.gates || [], agent_delegations: delegations };
}

export function renderSessionWorkflowHistory(history, { sessionId = "", selectedDagId = "" } = {}) {
  const model = sessionWorkflowHistoryModel(history?.items, sessionId, selectedDagId);
  const renderRun = run => {
    const progress = run.progress || {};
    const counts = Number.isFinite(progress.total) ? `${Number(progress.completed || 0)} completed · ${Number(progress.skipped || 0)} skipped / ${progress.total} steps` : "";
    const tone = run.status === "completed" ? "success" : run.status === "failed" ? "danger" : ["waiting_human", "paused"].includes(run.status) ? "warn" : "neutral";
    return `<article class="session-workflow-run ${run.selected ? "is-selected" : ""}" data-session-workflow-run-id="${escapeHtml(run.workflow_run_id)}" data-workflow-run-status="${escapeHtml(run.status)}"><div class="session-workflow-run-heading"><strong>${escapeHtml(run.title || "Task workflow")}</strong><span class="badge ${tone}">${escapeHtml(run.label)}</span></div>
      <p>${escapeHtml(readableSummary(run))}</p><small>${escapeHtml([counts, `${Number(run.attempt_count || 0)} Agent attempts`, `${Number(run.output_summary?.result_count || 0)} results`].filter(Boolean).join(" · "))}</small>
      ${run.currentSteps.length ? `<small>Current stage: ${escapeHtml(run.currentSteps.join(" · "))}</small>` : ""}
      ${!TERMINAL.has(run.status) && run.current_blocker ? `<small class="session-workflow-blocker">${escapeHtml(run.current_blocker)}</small>` : ""}
      <div class="session-workflow-run-footer"><span><time datetime="${escapeHtml(run.started_at || run.created_at)}">${escapeHtml(displayTime(run.started_at || run.created_at))}</time>${run.finished_at ? ` → <time datetime="${escapeHtml(run.finished_at)}">${escapeHtml(displayTime(run.finished_at))}</time>` : ""}</span><button type="button" class="secondary compact-button" data-action="open-task-workflow-progress" data-session-id="${escapeHtml(sessionId)}" data-dag-id="${escapeHtml(run.workflow_run_id)}" aria-current="${run.selected ? "true" : "false"}">${run.selected ? "Viewing workflow" : TERMINAL.has(run.status) ? "Review workflow" : "View progress"}</button></div></article>`;
  };
  return `<section class="session-workflow-history" aria-label="This conversation's workflows" data-workflow-history-session-id="${escapeHtml(sessionId)}"><header><div><strong>Conversation workflows</strong><small>Each run keeps its own progress, Agent conversations and results.</small></div><button type="button" class="secondary compact-button" data-action="refresh-session-workflow-history" ${history?.loading ? "disabled" : ""}>Refresh list</button></header>
    ${history?.error ? `<p class="alert warn" role="alert">${escapeHtml(history.error)} Saved entries remain available; refresh to retry.</p>` : ""}
    ${model.ongoing.length ? `<div class="session-workflow-group"><h3>In progress · ${model.ongoing.length}</h3>${model.ongoing.map(renderRun).join("")}</div>` : ""}
    ${model.history.length ? `<div class="session-workflow-group"><h3>History · ${model.history.length}${history?.hasMore ? "+" : ""}</h3>${model.history.map(renderRun).join("")}</div>` : ""}
    ${!model.total ? `<p class="muted">${history?.loading ? "Loading conversation workflows…" : "No workflow runs yet. A plan preview is not an execution record."}</p>` : ""}
    ${history?.hasMore ? `<button type="button" class="secondary" data-action="load-more-session-workflows" ${history.loading ? "disabled" : ""}>Load more workflows</button>` : ""}</section>`;
}
