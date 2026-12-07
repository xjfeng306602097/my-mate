import {
  agentFieldLabel,
  buildAgentEventConversation,
  buildSubAgentConversationPresentation,
  visibleAgentResultEntries,
  subAgentResultPreview,
} from "./agent-conversation-presenter.js";
import { formatClock, renderAgentRunLiveStatus } from "./agent-run-live-status.js";
import { isAgentDelegationRunning } from "./agent-run-status-model.js";
import { renderWorkflowGate } from "./workflow-gate-view.js";
import { renderDrawerSteeringPanel, renderSteeringHistoryChips } from "./subagent-steering-view.js";
import {
  agentStepInspectionPresentation,
  effectiveAgentDelegationForInspection,
  pendingAgentDagGateForStep,
  resolveAgentDelegationForNode,
  runtimeBudgetGateModel,
} from "./task-workspace-model.js";

const DEFAULT_LABELS = Object.freeze({
  started: "Started",
  queued: "Queued",
  accepted: "Accepted",
  running: "Working",
  working: "Working",
  waiting_human: "Needs your decision",
  blocked: "Needs your decision",
  incomplete: "Incomplete",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  skipped: "Skipped",
});

const EVENT_LABELS = Object.freeze({
  "agent.started": "Agent started",
  "agent.progress": "Progress update",
  "agent.message.completed": "Agent replied",
  "tool.started": "Tool started",
  "tool.waiting_approval": "Approval requested",
  "tool.completed": "Tool completed",
  "tool.failed": "Tool failed",
  "checkpoint.saved": "Checkpoint saved",
  "artifact.created": "Artifact created",
  "handoff.returned": "Returned to Orchestrator",
  "agent.completed": "Completed",
  "agent.failed": "Failed",
  "agent.cancelled": "Cancelled",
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
  if (["waiting", "waiting_human", "pending", "blocked", "incomplete"].includes(value)) return "warn";
  if (["running", "working", "in_progress"].includes(value)) return "info";
  return "neutral";
}

function defaultStatusLabel(status) {
  return DEFAULT_LABELS[String(status || "")] || String(status || "Queued");
}

function pendingGatePresentation(gate = {}) {
  const category = String(gate.category || "").toLowerCase();
  if (category === "dispatch_receipt") {
    return {
      title: "Previous attempt needs review",
      badge: "Manual recovery required",
      detail: "The previous attempt has no verifiable result. Abandon it to let My Mate try to resume the workflow.",
    };
  }
  if (category === "provider_configuration") {
    return {
      title: "Provider setup required",
      badge: "Model action required",
      detail: "Configure or enable the selected Provider before this Agent can continue.",
    };
  }
  if (category === "workspace_runtime") {
    return {
      title: "Workspace runtime unavailable",
      badge: "Runtime action required",
      detail: "The isolated Workspace runtime must be ready before this Agent can continue.",
    };
  }
  if (category === "workspace_authorization") {
    return {
      title: "Desktop authorization required",
      badge: "Desktop action required",
      detail: "Authorize the requested Workspace capability in My Mate Desktop before continuing.",
    };
  }
  if (category === "artifact_authorization") {
    return {
      title: "File generation is waiting for authorization",
      badge: "Prepared report saved",
      detail: "Review the Task Workspace or file-generation authorization in My Mate Desktop. Continue to generate the saved report; completed research and synthesis will be reused.",
    };
  }
  if (category === "completion_contract") {
    return {
      title: "Verification required",
      badge: "Review required",
      detail: "The Agent has not satisfied its completion contract yet. Review the result before continuing.",
    };
  }
  if (category === "loop_limit") {
    return {
      title: "Execution limit reached",
      badge: "Decision required",
      detail: "Choose whether this controlled loop should continue, accept a partial result, or stop.",
    };
  }
  return {
    title: "Needs your decision",
    badge: "Action required",
    detail: "This Agent needs a decision before it can continue.",
  };
}

function defaultMarkdown(value) {
  return `<p>${defaultEscapeHtml(value)}</p>`;
}

function defaultTurnTimeline() {
  return "";
}

function eventTone(event) {
  if (event?.status === "succeeded") return "success";
  if (event?.status === "failed" || event?.status === "cancelled") return "danger";
  if (event?.status === "running") return "info";
  if (event?.status === "waiting") return "warn";
  return "neutral";
}

function readableValue(value, escapeHtml, depth = 0) {
  if (value === null || value === undefined || value === "") return '<span class="muted">Not provided</span>';
  if (typeof value === "boolean") return `<span>${value ? "Yes" : "No"}</span>`;
  if (typeof value === "number") return `<span>${escapeHtml(String(value))}</span>`;
  if (typeof value === "string") return `<p>${escapeHtml(value)}</p>`;
  if (Array.isArray(value)) {
    if (!value.length) return '<span class="muted">None</span>';
    return `<ul class="agent-readable-list">${value.map((item) => `<li>${readableValue(item, escapeHtml, depth + 1)}</li>`).join("")}</ul>`;
  }
  const entries = visibleAgentResultEntries(value, depth);
  if (!entries.length) return '<span class="muted">No user-facing result</span>';
  return `<dl class="agent-readable-fields ${depth ? "nested" : ""}">${entries.map(([key, item]) => `
    <div><dt>${escapeHtml(agentFieldLabel(key))}</dt><dd>${readableValue(item, escapeHtml, depth + 1)}</dd></div>
  `).join("")}</dl>`;
}

function resultView(result, { escapeHtml, renderMarkdown, title = "Result" } = {}) {
  if (!result) return "";
  return `<section class="agent-readable-result" data-conversation-search-item>
    <header><strong>${escapeHtml(title)}</strong><span class="badge success">Returned</span></header>
    <div class="agent-readable-result-body" data-conversation-search-text>${result.structured
      ? `${result.narrative ? renderMarkdown(result.narrative) : ""}${readableValue(result.structured, escapeHtml)}`
      : `<div class="conversation-markdown">${renderMarkdown(result.text)}</div>`}</div>
  </section>`;
}

function conversationPresentationView(presentation, { escapeHtml, formatWorkspaceTimestamp, renderMarkdown, agentName = "Agent", live = false } = {}) {
  const assignment = presentation.assignment
    ? `<article class="agent-conversation-entry assignment" data-conversation-search-item><header><strong>Task assigned</strong><span>Orchestrator</span></header><p data-conversation-search-text>${escapeHtml(presentation.assignment)}</p></article>`
    : "";
  const conversation = (presentation.conversation || []).map((entry) => `<article class="agent-conversation-entry ${entry.role}" data-conversation-search-item>
    <header><strong>${entry.role === "user" ? "You" : escapeHtml(agentName || "Agent")}</strong><span>${entry.role === "user" ? "Instruction" : entry.final ? "Final reply" : entry.source === "event" ? (live ? "Live update" : "Work update") : entry.source === "progress" ? "Progress" : "Update"}${entry.created_at ? ` / ${escapeHtml(formatWorkspaceTimestamp(entry.created_at))}` : ""}</span></header>
    ${entry.role === "agent" ? `<div class="conversation-markdown" data-conversation-search-text>${entry.structured
      ? `${entry.narrative ? renderMarkdown(entry.narrative) : ""}${readableValue(entry.structured, escapeHtml)}`
      : renderMarkdown(entry.text)}</div>` : `<p data-conversation-search-text>${escapeHtml(entry.text)}</p>`}
  </article>`).join("");
  return `<div class="agent-conversation-thread">${assignment}${conversation}</div>`;
}

export function createAgentInspectionView(dependencies = {}) {
  const escapeHtml = dependencies.escapeHtml || defaultEscapeHtml;
  const formatWorkspaceTimestamp = dependencies.formatWorkspaceTimestamp || ((value) => String(value || ""));
  const renderMarkdown = dependencies.renderMarkdown || defaultMarkdown;
  const statusTone = dependencies.statusTone || defaultStatusTone;
  const statusLabel = dependencies.statusLabel || defaultStatusLabel;
  const buildPresentation = dependencies.buildSubAgentConversationPresentation || buildSubAgentConversationPresentation;
  const buildEventConversation = dependencies.buildAgentEventConversation || buildAgentEventConversation;
  const inspectionPresentation = dependencies.agentStepInspectionPresentation || agentStepInspectionPresentation;
  const getPendingGate = dependencies.pendingAgentDagGateForStep || pendingAgentDagGateForStep;
  const getEffectiveItem = dependencies.effectiveAgentDelegationForInspection || effectiveAgentDelegationForInspection;
  const getDelegation = dependencies.resolveAgentDelegationForNode || resolveAgentDelegationForNode;
  const historyTimeline = dependencies.cachedConversationHistoryTimeline || (() => ({ turns: [] }));
  const renderTurnTimeline = dependencies.renderConversationTurnTimelineBlock || defaultTurnTimeline;
  const isActionLoading = dependencies.isActionLoading || (() => false);
  const getPlanning = dependencies.getPlanning || (() => false);
  const getGateDrafts = dependencies.getGateDrafts || (() => ({}));
  const getSteeringDraft = dependencies.getSteeringDraft || (() => ({}));
  const getSteeringFeedback = dependencies.getSteeringFeedback || (() => ({ error: "", notice: "" }));

  function streamState(inspectionState = {}) {
    return {
      status: inspectionState.streamStatus || "idle",
      error: inspectionState.streamError || "",
    };
  }

  function renderRunState(status) {
    const tone = statusTone(status);
    const running = isAgentDelegationRunning(status);
    const label = statusLabel(status);
    return `<span class="badge agent-delegation-run-state ${tone} ${running ? "is-running" : ""}" data-agent-delegation-status title="${escapeHtml(running ? "Agent is actively processing this task" : label)}">
      <span class="status-dot ${tone} ${running ? "agent-running-indicator" : ""}" aria-hidden="true"></span>
      <span>${escapeHtml(label)}</span>
    </span>`;
  }

  function renderConversationPresentation(presentation, options = {}) {
    return conversationPresentationView(presentation, {
      escapeHtml,
      formatWorkspaceTimestamp,
      renderMarkdown,
      ...options,
    });
  }

  function renderResult(result, options = {}) {
    return resultView(result, { escapeHtml, renderMarkdown, ...options });
  }

  function renderActivityTimeline(item, options = {}) {
    const rawEvents = Array.isArray(item.events) ? item.events : [];
    const events = rawEvents.filter((event) => event.type !== "agent.message.delta" && event.type !== "agent.reasoning.delta");
    const reasoningProgress = rawEvents
      .filter((event) => event.type === "agent.reasoning.delta")
      .map((event) => String(event.payload?.progress || "Agent reasoning activity recorded.").trim())
      .filter(Boolean)
      .at(-1) || "";
    const thinkingBlock = reasoningProgress
      ? `<article class="agent-activity-event is-thinking">
          <span class="status-dot info" aria-hidden="true"></span>
          <div><header><strong>Thinking progress</strong><time>Recorded</time></header><p>${escapeHtml(reasoningProgress)}</p></div>
        </article>`
      : "";
    const reviewer = String(item.role || item.agent_role || "").toLowerCase() === "reviewer";
    const latestSummary = String(options.suppressText || item.latest_summary || "").trim();
    const narrativeEvents = reviewer || options.suppressNarrative
      ? []
      : buildEventConversation(rawEvents)
        .filter((entry) => entry.source === "event")
        .filter((entry) => !latestSummary || entry.text !== latestSummary)
        .map((entry, index) => ({
          event_id: `narrative:${entry.sequence || index}`,
          sequence: Number(entry.sequence || 0),
          type: "agent.narrative",
          status: isAgentDelegationRunning(item.status) ? "running" : "succeeded",
          summary: entry.text,
          created_at: entry.created_at || "",
        }));
    const processEvents = [...events, ...narrativeEvents]
      .sort((left, right) => Number(left.sequence || 0) - Number(right.sequence || 0));
    const activeSequence = isAgentDelegationRunning(item.status) ? Number(processEvents.at(-1)?.sequence || 0) : 0;
    const historical = !processEvents.length
      ? `<div class="agent-live-empty"><strong>${escapeHtml(statusLabel(item.status))}</strong><p>No live events were recorded for this historical Agent run.</p></div>`
      : "";
    return `<div class="agent-activity-timeline" data-agent-activity-timeline>
      ${thinkingBlock}
      ${processEvents.map((event) => {
        const tone = eventTone(event);
        const toolName = typeof event.payload?.tool_name === "string" ? event.payload.tool_name : "";
        const running = activeSequence > 0 && Number(event.sequence || 0) === activeSequence;
        const phase = typeof event.payload?.phase === "string" ? event.payload.phase : "";
        const label = event.type === "agent.narrative"
          ? "Agent update"
          : phase === "steering_queued"
            ? "Steering queued"
            : phase === "steering_applied"
              ? "Steering applied"
              : phase === "steering_interrupted"
                ? "Redirecting with steering"
                : EVENT_LABELS[event.type] || "Agent activity";
        return `<article class="agent-activity-event ${tone} ${event.type === "agent.narrative" ? "is-narrative" : ""} ${running ? "is-running" : ""}">
          <span class="status-dot ${tone} ${running ? "agent-running-indicator" : ""}" aria-hidden="true"></span>
          <div><header><strong>${escapeHtml(label)}</strong><time>${escapeHtml(formatWorkspaceTimestamp(event.created_at))}</time></header><p>${escapeHtml(event.summary || label)}</p>${toolName ? `<small>${escapeHtml(toolName)}</small>` : ""}</div>
        </article>`;
      }).join("")}
      ${historical}
    </div>`;
  }

  function renderActivityPanel(item, options = {}) {
    const actions = Array.isArray(item.actions) ? item.actions : [];
    return `${renderActivityTimeline(item, options)}${actions.length ? `<section class="agent-delegation-actions"><header><strong>Commands and tools</strong><small>${escapeHtml(`${actions.length} recorded action${actions.length === 1 ? "" : "s"}`)}</small></header><p class="agent-delegation-section-hint">Inputs and raw results are available when you need to inspect a step.</p>${actions.map((action) => `<details><summary><span class="status-dot ${action.status === "succeeded" ? "success" : action.status === "failed" ? "danger" : "warn"}"></span><span>${escapeHtml(action.tool_name || "Agent action")}</span><small>${escapeHtml(action.status || "running")}</small></summary><div class="agent-action-readable"><div><strong>Input</strong>${readableValue(action.arguments || {}, escapeHtml)}</div>${action.result ? `<div><strong>Output</strong>${readableValue(action.result, escapeHtml)}</div>` : ""}${action.error_code ? `<div><strong>Error</strong><p>${escapeHtml(action.error_code)}</p></div>` : ""}</div></details>`).join("")}</section>` : ""}`;
  }

  function renderStepReceipt(item) {
    const resultOutput = item?.result_output && typeof item.result_output === "object" ? item.result_output : {};
    const deliverables = Array.isArray(resultOutput.deliverables)
      ? resultOutput.deliverables.filter((entry) => typeof entry === "string" && entry.trim())
      : [];
    const changedFiles = Array.isArray(item?.changed_files) ? item.changed_files : [];
    const acceptanceCriteria = Array.isArray(item?.acceptance_criteria) ? item.acceptance_criteria : [];
    const verificationSteps = Array.isArray(item?.verification_steps) ? item.verification_steps : [];
    const acceptance = item?.acceptance_result || {};
    const acceptanceStatus = String(acceptance.status || "pending");
    const evidence = acceptance.evidence && typeof acceptance.evidence === "object" ? acceptance.evidence : {};
    const executionContractOnly = acceptanceStatus === "verified" && evidence.verification_scope === "execution_contract" && evidence.independent_review === false;
    const hasEvidence = Object.keys(evidence).length > 0;
    if (!item?.latest_result_id && !deliverables.length && !changedFiles.length && !acceptanceCriteria.length) return "";
    return `<section class="agent-step-receipt">
      <header><span><small>Step receipt</small><strong>${escapeHtml(item.latest_result_id ? "Result registered" : "Expected result")}</strong></span><span class="badge ${acceptanceStatus === "verified" ? "success" : acceptanceStatus === "rejected" ? "danger" : "warn"}">${escapeHtml(executionContractOnly ? "Execution contract checked" : acceptanceStatus)}</span></header>
      ${executionContractOnly ? '<p class="muted">Execution requirements passed; facts have not been independently reviewed.</p>' : ""}
      ${deliverables.length ? `<div class="agent-step-receipt-group"><small>Deliverables</small><ul>${deliverables.map((entry) => `<li>${escapeHtml(entry)}</li>`).join("")}</ul></div>` : ""}
      ${changedFiles.length ? `<div class="agent-step-receipt-group"><small>Changed files</small><div class="agent-step-file-list">${changedFiles.map((file) => file.change_set_id ? `<button type="button" data-action="open-workspace-diff-preview" data-change-set-id="${escapeHtml(file.change_set_id)}" data-path="${escapeHtml(file.relative_path || "")}"><code>${escapeHtml(file.relative_path || "Changed file")}</code><span>${escapeHtml(`${file.kind || "modified"} / +${Number(file.added_lines || 0)} -${Number(file.deleted_lines || 0)}`)}</span></button>` : `<span><code>${escapeHtml(file.relative_path || "Changed file")}</code><small>${escapeHtml(file.kind || "modified")}</small></span>`).join("")}</div></div>` : ""}
      ${acceptanceCriteria.length ? `<details class="agent-step-acceptance"><summary>Acceptance and verification</summary><div><small>Acceptance criteria</small><ul>${acceptanceCriteria.map((criterion) => `<li>${escapeHtml(criterion)}</li>`).join("")}</ul>${verificationSteps.length ? `<small>Verification steps</small><ul>${verificationSteps.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ul>` : ""}${hasEvidence ? `<small>Recorded evidence</small>${readableValue(evidence, escapeHtml)}` : ""}</div></details>` : ""}
    </section>`;
  }

  function renderOutputsPanel(item, presentation) {
    const artifactCount = Array.isArray(item.artifacts) ? item.artifacts.length : 0;
    return `<div class="agent-outputs-panel">
      <header class="agent-panel-heading"><div><strong>Outputs</strong><small>Results and files returned by this Agent</small></div>${artifactCount ? `<span class="badge neutral">${escapeHtml(`${artifactCount} file${artifactCount === 1 ? "" : "s"}`)}</span>` : ""}</header>
      ${renderResult(presentation.result, { title: "Latest result" })}
      ${renderStepReceipt(item)}
      ${item.artifacts?.length ? `<section class="agent-delegation-artifacts"><strong>Artifacts</strong>${item.artifacts.map((artifact) => artifact.uri ? `<a href="${escapeHtml(artifact.uri)}" download>${escapeHtml(artifact.name || "Artifact")}</a>` : `<span>${escapeHtml(artifact.name || "Artifact")}</span>`).join("")}</section>` : ""}
      ${!presentation.result && !item.latest_result_id && !item.artifacts?.length ? '<div class="agent-live-empty"><strong>No outputs yet.</strong><p>This Agent has not returned a result or file.</p></div>' : ""}
    </div>`;
  }

  function renderConversationPanel(item, presentation, inspectionState = {}) {
    const inspection = inspectionPresentation(item, item);
    const timeline = historyTimeline(item.messages, item.actions);
    const stateMessage = inspectionState.error
      ? `<div class="alert danger inline-alert" role="alert"><strong>Agent history unavailable</strong><span>${escapeHtml(inspectionState.error)}</span><button class="secondary" type="button" data-action="retry-agent-delegation-inspection">Retry</button></div>`
      : inspectionState.status === "loading" || (inspectionState.status === "idle" && item.inspection_loaded === false)
        ? '<div class="agent-live-empty" role="status"><strong>Loading Agent history...</strong><p>Conversation, tools, and lifecycle events are loading in the background.</p></div>'
        : "";
    return `${stateMessage}<section class="agent-conversation-transcript" data-agent-conversation-transcript><header><strong>Conversation</strong></header>${renderConversationPresentation(presentation, {
      agentName: item.agent_name,
      live: !["completed", "failed", "cancelled", "blocked"].includes(String(item.status || "")),
    })}</section>
      <section class="agent-conversation-process"><header><strong>Execution record</strong><small>Progress and tools for this Agent</small></header>${renderActivityPanel(item, { suppressText: presentation.result?.text, suppressNarrative: true })}</section>
      ${(timeline.turns || []).map((turn) => renderTurnTimeline(turn)).join("")}
      ${!presentation.assignment && !presentation.conversation?.length && !presentation.result ? `<div class="agent-live-empty"><strong>${escapeHtml(inspection.label)}</strong><p>${escapeHtml(inspection.detail)}</p></div>` : ""}`;
  }

  function renderRuntimeBudgetGate(detail, gate, nodeId, busy) {
    const model = runtimeBudgetGateModel(gate);
    const dagId = gate.dag_id || detail?.agent_dag?.dag_id || "";
    const node = (detail?.agent_dag?.nodes || []).find((item) => item.node_id === (gate.node_id || nodeId));
    const gid = escapeHtml(gate.gate_id);
    const button = (decision, label, cls) => `<button class="${cls}" type="button" data-action="resolve-task-agent-dag-gate" data-dag-id="${escapeHtml(dagId)}" data-gate-id="${gid}" data-decision="${decision}" ${busy ? "disabled" : ""}>${escapeHtml(label)}</button>`;
    const extend = model.options.includes("extend")
      ? `<label class="runtime-budget-extend"><span class="visually-hidden">延长时长</span><select data-runtime-budget-extend="${gid}" ${busy ? "disabled" : ""}>${model.extendChoices.map((seconds) => `<option value="${seconds}" ${seconds === model.defaultExtendSeconds ? "selected" : ""}>${Math.round(seconds / 60)} 分钟</option>`).join("")}</select></label>${button("extend", `延长 ${Math.round(model.defaultExtendSeconds / 60)} 分钟继续`, "primary")}`
      : "";
    return `<section class="agent-step-acceptance task-agent-gate-control runtime-budget-gate" data-task-agent-gate-id="${gid}" data-runtime-budget-gate>
      <header><strong>${escapeHtml(node?.name || gate.node_id || nodeId || "Agent")}：运行预算已用完</strong><span class="badge warn">等待你的决定</span></header>
      <p>已用 <b>${escapeHtml(formatClock(model.usedSeconds))}</b> / 预算 <b>${escapeHtml(formatClock(model.budgetSeconds))}</b></p>
      <small data-runtime-budget-partial>${model.partialAvailable ? "已有部分结果，可直接接受。" : "目前还没有可用的部分结果。"}</small>
      <div class="agent-gate-actions">${extend}${model.options.includes("accept_partial") ? button("accept_partial", "接受部分结果", "secondary") : ""}${model.options.includes("retry") ? button("retry", "重试", "secondary") : ""}${button("stop", "停止", "secondary danger-action")}</div>
    </section>`;
  }

  function renderPendingGate(detail, nodeId) {
    const gate = getPendingGate(detail, nodeId);
    if (!gate) return "";
    const presentation = pendingGatePresentation(gate);
    const continueLabel = gate.category === "workspace_runtime" ? "Retry after runtime is ready" : gate.category === "artifact_authorization" ? "Generate saved report" : "Continue";
    const resolving = isActionLoading("resolve-task-agent-dag-gate", gate.gate_id);
    const dagId = gate.dag_id || detail?.agent_dag?.dag_id || "";
    const isDispatchReceipt = gate.category === "dispatch_receipt";
    if (gate.category === "runtime_budget") return renderRuntimeBudgetGate(detail, gate, nodeId, resolving || getPlanning());
    if (gate.gate_type === "input" && !gate.category && Object.keys(gate.input_schema?.properties || {}).length) {
      return renderWorkflowGate(gate, { ...detail.agent_dag, dag_id: dagId }, {
        escapeHtml, saving: resolving || getPlanning(), drafts: getGateDrafts(), taskControls: true,
      });
    }
    return `<details class="agent-step-acceptance task-agent-gate-control" data-task-agent-gate-id="${escapeHtml(gate.gate_id)}">
      <summary><span>${escapeHtml(presentation.title)}</span><span class="badge warn">${escapeHtml(presentation.badge)}</span></summary>
      <div><p>${escapeHtml(isDispatchReceipt ? presentation.detail : gate.prompt || presentation.detail)}</p><small>${escapeHtml(`${gate.gate_type || "approval"}${gate.category ? ` / ${gate.category}` : ""}`)}</small>${gate.gate_type === "input" && !isDispatchReceipt ? `<label class="agent-gate-input"><span>Response</span><textarea rows="2" data-task-gate-response="${escapeHtml(gate.gate_id)}" placeholder="Add a response (optional)"></textarea></label>` : ""}<div class="agent-gate-actions">${isDispatchReceipt ? `<button class="secondary danger-action" type="button" data-action="resolve-task-agent-dag-gate" data-dag-id="${escapeHtml(dagId)}" data-gate-id="${escapeHtml(gate.gate_id)}" data-decision="abandon" ${resolving || getPlanning() ? "disabled" : ""}>${resolving ? "Abandoning..." : "Abandon previous attempt"}</button>` : `<button class="secondary danger-action" type="button" data-action="resolve-task-agent-dag-gate" data-dag-id="${escapeHtml(dagId)}" data-gate-id="${escapeHtml(gate.gate_id)}" data-decision="stop" ${resolving || getPlanning() ? "disabled" : ""}>Reject</button><button class="primary" type="button" data-action="resolve-task-agent-dag-gate" data-dag-id="${escapeHtml(dagId)}" data-gate-id="${escapeHtml(gate.gate_id)}" data-decision="continue" ${resolving || getPlanning() ? "disabled" : ""}>${escapeHtml(resolving ? "Submitting..." : gate.gate_type === "input" && gate.category !== "artifact_authorization" ? "Submit" : continueLabel === "Continue" ? "Approve" : continueLabel)}</button>`}</div></div>
    </details>`;
  }

  function renderSummaryPanel(item, presentation, detail) {
    const blocker = ["waiting_human", "blocked", "failed"].includes(String(item.status || "").toLowerCase())
      ? item.latest_summary || "This Agent needs attention before it can continue."
      : "";
    return `<div class="agent-summary-panel">
      <section><small>Objective</small><p>${escapeHtml(item.objective || item.node_name || "No objective provided.")}</p></section>
      <section><small>${["completed", "succeeded"].includes(String(item.status || "").toLowerCase()) ? "Final summary" : "Current summary"}</small><div class="conversation-markdown">${presentation.result?.structured ? readableValue(presentation.result.structured, escapeHtml) : renderMarkdown(item.latest_summary || subAgentResultPreview(presentation))}</div></section>
      ${blocker ? `<section class="agent-summary-blocker"><small>Blocker</small><p>${escapeHtml(blocker)}</p></section>` : ""}
      ${renderPendingGate(detail, item.node_id)}
      <div class="agent-summary-facts"><span><small>Status</small>${renderRunState(item.status)}</span><span><small>Outputs</small><strong>${escapeHtml(String((item.artifacts || []).length))}</strong></span><span><small>Conversation</small><strong>${escapeHtml(String((item.messages || []).length))}</strong></span></div>
      ${!(item.artifacts || []).length ? renderStepReceipt(item) : ""}
      ${(item.artifacts || []).length ? renderOutputsPanel(item, presentation) : ""}
    </div>`;
  }

  function streamLabel(stream) {
    if (stream.status === "open") return "Live";
    if (stream.status === "error") return "Reconnecting";
    if (stream.status === "connecting") return "Connecting";
    return "Recorded";
  }

  function renderModal(detail = {}, inspectionState = {}) {
    const dagId = inspectionState.dagId || "";
    const nodeId = inspectionState.nodeId || "";
    if (!nodeId || inspectionState.sessionId !== detail?.session?.session_id) return "";
    const rawItem = getDelegation(detail, { dagId, nodeId });
    if (!rawItem) return "";
    const item = getEffectiveItem(rawItem, detail);
    const presentation = buildPresentation({
      messages: Array.isArray(item.messages) ? item.messages : [],
      objective: item.objective,
      latestSummary: item.latest_summary,
      latestResult: item.latest_result || item.result_output,
      events: item.events,
    });
    const selectedTab = ["conversation", "outputs"].includes(inspectionState.tab) ? inspectionState.tab : "conversation";
    const inspection = inspectionPresentation(item, item);
    const stream = streamState(inspectionState);
    return `<div class="agent-delegation-backdrop">
      <section class="agent-delegation-drawer prototype-secondary-surface" role="dialog" aria-modal="true" aria-label="${escapeHtml(item.role_label || item.node_name)} conversation" data-agent-delegation-drawer data-dag-id="${escapeHtml(dagId)}" data-node-id="${escapeHtml(nodeId)}">
        <header class="agent-delegation-drawer-header"><div><span class="task-start-kicker">Agent details</span><h3>${escapeHtml(item.role_label || item.node_name)}</h3><p class="agent-drawer-context"><span>${escapeHtml(item.agent_name || "Agent")}</span><span>${escapeHtml(item.model || "Model unavailable")}</span></p></div><button class="icon-button" type="button" data-action="close-agent-delegation-conversation" title="Close" aria-label="Close Agent work">&#10005;</button></header>
        <div class="agent-delegation-drawer-meta"><div class="agent-delegation-current-work">${renderRunState(item.status)}<span>${escapeHtml(item.objective || item.node_name)}</span></div>${renderAgentRunLiveStatus(item, { escapeHtml })}<span class="agent-event-stream-state ${stream.status}" data-agent-event-stream-state title="${escapeHtml(stream.error || "Agent activity stream")}">${escapeHtml(streamLabel(stream))}</span></div>
        <nav class="agent-delegation-tabs" role="tablist" aria-label="Agent task views">
          ${[["conversation", "Conversation"], ["outputs", "Outputs"]].map(([tab, label]) => `<button id="agent-delegation-tab-${tab}" type="button" role="tab" aria-controls="agent-delegation-panel-${tab}" tabindex="${selectedTab === tab ? "0" : "-1"}" aria-selected="${selectedTab === tab}" class="${selectedTab === tab ? "active" : ""}" data-action="select-agent-delegation-tab" data-tab="${tab}">${label}</button>`).join("")}
        </nav>
        <div class="agent-delegation-drawer-body">
          <section id="agent-delegation-panel-conversation" role="tabpanel" aria-labelledby="agent-delegation-tab-conversation" class="agent-delegation-tab-panel ${selectedTab === "conversation" ? "active" : ""}" data-agent-conversation-panel>${renderConversationPanel(item, presentation, inspectionState)}</section>
          <section id="agent-delegation-panel-outputs" role="tabpanel" aria-labelledby="agent-delegation-tab-outputs" class="agent-delegation-tab-panel ${selectedTab === "outputs" ? "active" : ""}" data-agent-outputs-panel>${renderOutputsPanel(item, presentation)}</section>
        </div>
        ${(() => {
          const feedback = getSteeringFeedback(item.task_id);
          const busy = isActionLoading("subagent-steer", item.task_id) || isActionLoading("subagent-interrupt", item.task_id);
          const steeringHtml = renderDrawerSteeringPanel(item, detail, getSteeringDraft(item.task_id), {
            escapeHtml,
            busy,
            error: feedback.error,
            notice: feedback.notice,
          });
          return steeringHtml ? `<section class="subagent-steering-host" data-agent-steering-panel>${steeringHtml}</section>` : `<section class="subagent-steering-host" data-agent-steering-panel hidden></section>`;
        })()}
        <footer class="agent-delegation-drawer-footer"><span data-agent-delegation-footer-state>${escapeHtml(item.child_session_id ? "This Agent has a separate task." : inspection.detail)}</span><div data-agent-delegation-footer-actions>${item.child_session_id ? `<button class="primary" type="button" data-action="open-agent-delegation-task" data-session-id="${escapeHtml(item.child_session_id)}">Open full task</button>` : ""}<button class="secondary" type="button" data-action="close-agent-delegation-conversation">Close</button></div></footer>
      </section>
    </div>`;
  }

  function refreshLiveStatus(drawer, item) {
    const element = drawer?.querySelector?.("[data-agent-live-status]");
    if (element) element.outerHTML = renderAgentRunLiveStatus(item, { escapeHtml });
  }

  /** Cheap per-second tick: patches only the phase/timer strip. */
  function tickLiveStatus(documentRef, detail, inspectionState) {
    const drawer = documentRef.querySelector("[data-agent-delegation-drawer]");
    if (!drawer || !inspectionState?.nodeId) return false;
    const rawItem = getDelegation(detail, { dagId: inspectionState.dagId, nodeId: inspectionState.nodeId });
    if (!rawItem) return false;
    const item = getEffectiveItem(rawItem, detail);
    refreshLiveStatus(drawer, item);
    return isAgentDelegationRunning(item.status);
  }

  function refreshLiveSurface(documentRef, detail, inspectionState) {
    const drawer = documentRef.querySelector("[data-agent-delegation-drawer]");
    if (!drawer || !inspectionState?.nodeId) return;
    const rawItem = getDelegation(detail, { dagId: inspectionState.dagId, nodeId: inspectionState.nodeId });
    if (!rawItem) return;
    const item = getEffectiveItem(rawItem, detail);
    const presentation = buildPresentation({
      messages: Array.isArray(item.messages) ? item.messages : [],
      objective: item.objective,
      latestSummary: item.latest_summary,
      latestResult: item.latest_result || item.result_output,
      events: item.events,
    });
    const conversation = drawer.querySelector("[data-agent-conversation-panel]");
    const outputs = drawer.querySelector("[data-agent-outputs-panel]");
    const runState = drawer.querySelector("[data-agent-delegation-status]");
    const footerState = drawer.querySelector("[data-agent-delegation-footer-state]");
    const footerActions = drawer.querySelector("[data-agent-delegation-footer-actions]");
    const streamStateElement = drawer.querySelector("[data-agent-event-stream-state]");
    if (conversation && inspectionState.tab === "conversation") conversation.innerHTML = renderConversationPanel(item, presentation, inspectionState);
    if (outputs) outputs.innerHTML = renderOutputsPanel(item, presentation);
    const steeringPanel = drawer.querySelector("[data-agent-steering-panel]");
    if (steeringPanel) {
      const activeFocused = Boolean(documentRef.activeElement && steeringPanel.contains(documentRef.activeElement));
      const statusHost = steeringPanel.querySelector("[data-agent-steering-status-host]");
      const currentState = steeringPanel.querySelector("[data-subagent-steering-state]")?.dataset?.subagentSteeringState || "";
      const nextFeedback = getSteeringFeedback(item.task_id);
      const nextBusy = isActionLoading("subagent-steer", item.task_id) || isActionLoading("subagent-interrupt", item.task_id);
      const nextHtml = renderDrawerSteeringPanel(item, detail, getSteeringDraft(item.task_id), {
        escapeHtml,
        busy: nextBusy,
        error: nextFeedback.error,
        notice: nextFeedback.notice,
      });
      const nextStateMatch = nextHtml.match(/data-subagent-steering-state="([^"]+)"/u)?.[1] || "";
      if (statusHost && currentState === nextStateMatch && currentState === "active") {
        statusHost.innerHTML = renderSteeringHistoryChips(item.steering, { escapeHtml });
      } else if (!activeFocused) {
        steeringPanel.innerHTML = nextHtml;
        steeringPanel.hidden = !nextHtml;
      }
    }
    if (runState) runState.outerHTML = renderRunState(item.status);
    refreshLiveStatus(drawer, item);
    if (footerState) footerState.textContent = item.child_session_id ? "Full Agent task available" : inspectionPresentation(item, item).detail;
    if (footerActions) footerActions.innerHTML = `${item.child_session_id ? `<button class="primary" type="button" data-action="open-agent-delegation-task" data-session-id="${escapeHtml(item.child_session_id)}">Open full task</button>` : ""}<button class="secondary" type="button" data-action="close-agent-delegation-conversation">Close</button>`;
    if (drawer) {
      if (isAgentDelegationRunning(item.status)) drawer.setAttribute("aria-busy", "true");
      else drawer.removeAttribute("aria-busy");
    }
    if (streamStateElement) {
      const stream = streamState(inspectionState);
      streamStateElement.textContent = streamLabel(stream);
      streamStateElement.className = `agent-event-stream-state ${stream.status}`;
      streamStateElement.title = stream.error || "Agent activity stream";
    }
  }

  return {
    renderAgentActivityPanel: renderActivityPanel,
    renderAgentActivityTimeline: renderActivityTimeline,
    renderAgentConversationPanel: renderConversationPanel,
    renderAgentDelegationConversationModal: renderModal,
    renderAgentDelegationRunState: renderRunState,
    renderAgentOutputsPanel: renderOutputsPanel,
    renderPendingTaskAgentDagGate: renderPendingGate,
    renderAgentReadableValue: (value, depth = 0) => readableValue(value, escapeHtml, depth),
    renderAgentStepReceipt: renderStepReceipt,
    renderAgentSummaryPanel: renderSummaryPanel,
    refreshAgentDelegationLiveSurface: refreshLiveSurface,
    tickAgentDelegationLiveStatus: tickLiveStatus,
  };
}
