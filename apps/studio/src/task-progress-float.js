// Floating Task progress (docs/146 U-03, second pass). It sits over the top
// right of the conversation and takes no layout space: collapsed, a pill with
// the step being worked on and n/m; expanded, a checklist — done steps ticked
// and struck through, the current one highlighted, the rest numbered. It
// starts collapsed; the user's expand/collapse choice is remembered.
import { buildTaskWorkflowGraph } from "./task-workspace-model.js";

const STORAGE_KEY = "my-mate.task-progress-float";

function readPreference() {
  try {
    const value = globalThis.localStorage?.getItem(STORAGE_KEY);
    return value === "expanded" ? true : value === "collapsed" ? false : null;
  } catch {
    return null;
  }
}

let preference = readPreference();

/** The remembered choice: true (expanded), false (collapsed) or null (none yet). */
export function progressFloatPreference() {
  return preference;
}

export function setProgressFloatPreference(expanded) {
  preference = expanded === null ? null : Boolean(expanded);
  try {
    if (preference === null) globalThis.localStorage?.removeItem(STORAGE_KEY);
    else globalThis.localStorage?.setItem(STORAGE_KEY, preference ? "expanded" : "collapsed");
  } catch {
    // Storage can be unavailable (private windows, tests); the choice still holds for this run.
  }
  return preference;
}

const BOUNDARY_KINDS = new Set(["start", "end"]);
const isBoundary = (node) => BOUNDARY_KINDS.has(String(node?.kind || node?.type || "").toLowerCase());

const STEP_STATE = {
  completed: "done",
  skipped: "skipped",
  working: "current",
  waiting_human: "waiting",
  failed: "failed",
};

function planItems(nodes) {
  return nodes
    .filter((node) => !isBoundary(node))
    .map((node, index) => ({
      id: String(node?.node_id || node?.id || `plan-${index + 1}`),
      title: String(node?.name || node?.title || node?.label || node?.node_id || `Step ${index + 1}`),
      state: "pending",
      detail: "",
    }));
}

function stepItems(detail) {
  // Direct work without a checklist only has its objective (and the tool call
  // in flight): that is not a list of steps.
  return buildTaskWorkflowGraph(detail).levels.flat()
    .filter((step) => step.step_id !== "direct-objective" && !String(step.step_id || "").startsWith("action:") && !isBoundary(step.node))
    .map((step) => ({
      id: String(step.graph_id || step.step_id),
      title: String(step.title || "Step"),
      state: step.automatic_retry && step.status === "queued" ? "current" : STEP_STATE[step.status] || "pending",
      detail: step.automatic_retry && step.status === "queued" ? "Retrying automatically" : String(step.agent_name || ""),
    }));
}

/**
 * What the float shows. `proposalNodes` is the plan awaiting review, if any;
 * `needsAction` says the Task is waiting on the user.
 */
export function buildTaskProgressFloatModel({ detail, guidance, needsAction = false, proposalNodes = null, expanded = preference } = {}) {
  const plan = Array.isArray(proposalNodes) && proposalNodes.length > 0;
  const items = plan ? planItems(proposalNodes) : stepItems(detail || {});
  const action = needsAction && guidance?.primaryAction
    ? { action: guidance.primaryAction, label: guidance.primaryLabel || "Open" }
    : null;
  if (!items.length && !action) return { visible: false };
  const done = items.filter((item) => item.state === "done" || item.state === "skipped").length;
  const allDone = items.length > 0 && done === items.length;
  const partialDelivery = !plan && guidance?.statusKey === "partial_delivery";
  const current = items.find((item) => item.state === "waiting" || item.state === "failed") ||
    items.find((item) => item.state === "current") ||
    (plan ? null : items.find((item) => item.state === "pending")) || null;
  const running = !plan && !needsAction && items.some((item) => item.state === "current");
  const parallel = items.filter((item) => item.state === "current").length;
  // Several steps can stop at once: name the first, count the rest (docs/146 U-23).
  const waiting = items.filter((item) => item.state === "waiting").length;
  const pillLabel = plan
    ? "Plan ready for your review"
    : needsAction
      ? current?.state === "waiting" ? current.title : guidance?.title || current?.title || "Needs your decision"
      : partialDelivery ? guidance.statusLabel : allDone ? "All steps done" : current?.title || guidance?.title || "";
  // The count of the other steps stays visible when a long title is cut.
  const others = plan || allDone ? 0 : needsAction ? current?.state === "waiting" ? waiting - 1 : 0 : current?.title ? parallel - 1 : 0;
  const pillMore = others > 0 ? `+${others}` : "";
  return {
    visible: true,
    plan,
    items,
    done,
    total: items.length,
    allDone,
    partialDelivery,
    current,
    running,
    action,
    tone: partialDelivery || needsAction ? guidance?.tone || "warn" : allDone ? "success" : "info",
    statusLabel: guidance?.statusLabel || "",
    pillLabel,
    pillMore,
    pillText: pillMore ? `${pillLabel} ${pillMore}` : pillLabel,
    // Nothing to expand without steps. Expanded, the card covers part of the
    // conversation, so it starts as the pill until the user opens it.
    expandable: items.length > 0,
    expanded: items.length > 0 && expanded === true,
  };
}

function marker(item, index, escapeHtml) {
  if (item.state === "done") return "&#10003;";
  if (item.state === "skipped") return "&#8211;";
  if (item.state === "waiting" || item.state === "failed") return "!";
  if (item.state === "current") return '<i class="task-progress-float-spinner" aria-hidden="true"></i>';
  return escapeHtml(String(index + 1));
}

const STATE_LABEL = { done: "Done", skipped: "Skipped", current: "In progress", waiting: "Needs your decision", failed: "Failed", pending: "Not started" };

function actionButton(action, escapeHtml) {
  return action
    ? `<button class="primary compact-button" type="button" data-action="${escapeHtml(action.action)}">${escapeHtml(action.label)}</button>`
    : "";
}

export function renderTaskProgressFloat(model, escapeHtml) {
  if (!model?.visible) return "";
  const count = model.partialDelivery ? "" : model.plan ? `${model.total} step${model.total === 1 ? "" : "s"}` : model.total ? `${model.done}/${model.total}` : "";
  const toggleLabel = model.expanded ? "Collapse progress" : "Show all steps";
  const toggle = model.expandable
    ? `<button class="icon-button task-progress-float-toggle" type="button" data-action="toggle-task-progress-float" aria-expanded="${model.expanded}" title="${toggleLabel}" aria-label="${toggleLabel}"><i aria-hidden="true"></i></button>`
    : "";
  if (!model.expanded) {
    const pillMarker = model.allDone && !model.partialDelivery ? "&#10003;" : model.action ? "!" : model.running ? '<i class="task-progress-float-spinner" aria-hidden="true"></i>' : "&#8226;";
    return `<section class="task-progress-float is-collapsed ${escapeHtml(model.tone)}" aria-label="Task progress" data-task-progress-float>
      <span class="task-progress-float-marker" aria-hidden="true">${pillMarker}</span>
      <span class="task-progress-float-pill-text" title="${escapeHtml(model.pillText)}">${escapeHtml(model.pillLabel ?? model.pillText)}</span>${model.pillMore ? `<span class="task-progress-float-more">${escapeHtml(model.pillMore)}</span>` : ""}
      ${count ? `<span class="task-progress-float-count">${escapeHtml(count)}</span>` : ""}
      ${actionButton(model.action, escapeHtml)}${toggle}
    </section>`;
  }
  const inlineAction = model.action && model.current?.state === "waiting";
  const list = model.items.map((item, index) => {
    const isCurrent = item === model.current;
    const detail = item.detail || (isCurrent && item.state !== "pending" ? STATE_LABEL[item.state] : "");
    return `<li class="task-progress-float-item is-${item.state} ${isCurrent ? "is-focus" : ""}" ${isCurrent ? 'aria-current="step"' : ""}>
      <span class="task-progress-float-marker" aria-hidden="true">${marker(item, index, escapeHtml)}</span>
      <span class="task-progress-float-copy"><strong>${escapeHtml(item.title)}</strong>${detail ? `<small>${escapeHtml(detail)}</small>` : ""}${detail === STATE_LABEL[item.state] ? "" : `<span class="visually-hidden">${escapeHtml(STATE_LABEL[item.state])}</span>`}${isCurrent && inlineAction ? actionButton(model.action, escapeHtml) : ""}</span>
    </li>`;
  }).join("");
  const summary = model.partialDelivery ? model.statusLabel : model.plan ? `${model.total} step${model.total === 1 ? "" : "s"} · waiting for your review` : `${model.done} of ${model.total} done`;
  return `<section class="task-progress-float is-expanded ${escapeHtml(model.tone)}" aria-label="Task progress" data-task-progress-float>
    <header><span class="task-progress-float-heading"><strong>${model.plan ? "Plan" : "Progress"}</strong><small>${escapeHtml(summary)}</small></span>${toggle}</header>
    ${model.partialDelivery ? "" : `<div class="task-progress-float-bar" role="progressbar" aria-label="Steps done" aria-valuemin="0" aria-valuemax="${model.total}" aria-valuenow="${model.done}"><span style="width:${model.total ? Math.round((model.done / model.total) * 100) : 0}%"></span></div>`}
    <ol class="task-progress-float-list">${list}</ol>
    <footer>${inlineAction ? "" : actionButton(model.action, escapeHtml)}<button class="secondary compact-button" type="button" data-action="open-task-next-step">Details</button></footer>
  </section>`;
}
