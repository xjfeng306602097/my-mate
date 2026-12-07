// Harness Workbench UI components (Codex / cc-haha inspired):
// 1. Compact topbar high-frequency Harness controls (Diff +N/-M, Terminal)
// 2. Single-row Live Sub-Agent swimlane strip linked directly to Drawer & Steering

import { isSteerableDelegation } from "./subagent-steering-client.js";

const NON_EXECUTABLE_KINDS = new Set([
  "start",
  "end",
  "condition",
  "join",
  "combine",
  "wait",
  "human_gate",
  "approval",
  "human_input",
  "fanout",
]);

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function summarizeWorkspaceChangeStats(detail) {
  const changeSet = detail?.workspace_change_set || null;
  const changes = Array.isArray(changeSet?.changes) ? changeSet.changes : [];
  if (!changeSet?.change_set_id || !changes.length) return null;
  let added = 0;
  let deleted = 0;
  for (const change of changes) {
    if (Number.isFinite(Number(change?.added_lines))) {
      added += Number(change.added_lines);
    } else if (Array.isArray(change?.diff?.lines)) {
      added += change.diff.lines.filter((line) => line?.kind === "added").length;
    }
    if (Number.isFinite(Number(change?.deleted_lines))) {
      deleted += Number(change.deleted_lines);
    } else if (Array.isArray(change?.diff?.lines)) {
      deleted += change.diff.lines.filter((line) => line?.kind === "deleted").length;
    }
  }
  return {
    changeSetId: String(changeSet.change_set_id),
    status: String(changeSet.status || "pending"),
    fileCount: changes.length,
    firstPath: String(changes[0]?.relative_path || ""),
    added,
    deleted,
  };
}

/**
 * Renders the compact Harness command pills placed in the active Task topbar
 * (Diff summary quick-open + Workspace Terminal toggle).
 */
export function renderTopbarHarnessControls({
  detail = null,
  terminalOpen = false,
  escapeHtml = defaultEscapeHtml,
} = {}) {
  if (!detail?.session?.session_id) return "";
  const esc = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  const diffStats = summarizeWorkspaceChangeStats(detail);
  const diffButton = diffStats
    ? `<button type="button" class="harness-topbar-btn harness-topbar-diff-btn${diffStats.status === "pending" ? " is-pending" : ""}" ` +
      `data-action="open-workspace-diff-preview" data-change-set-id="${esc(diffStats.changeSetId)}" data-path="${esc(diffStats.firstPath)}" ` +
      `title="Inspect ${esc(String(diffStats.fileCount))} changed file${diffStats.fileCount === 1 ? "" : "s"}">` +
      `<span class="harness-topbar-diff-label">Diff</span>` +
      `<span class="harness-topbar-diff-count">${esc(String(diffStats.fileCount))}</span>` +
      `${diffStats.added ? `<b class="is-added">+${esc(String(diffStats.added))}</b>` : ""}` +
      `${diffStats.deleted ? `<b class="is-deleted">-${esc(String(diffStats.deleted))}</b>` : ""}` +
      `</button>`
    : "";

  const isTermOpen = Boolean(terminalOpen);
  const terminalButton =
    `<button type="button" class="harness-topbar-btn harness-topbar-term-btn${isTermOpen ? " is-active" : ""}" ` +
    `data-action="toggle-workspace-terminal" aria-pressed="${isTermOpen ? "true" : "false"}" ` +
    `title="${isTermOpen ? "Hide workspace terminal (Ctrl/Cmd+J)" : "Open workspace terminal (Ctrl/Cmd+J)"}">` +
    `<span class="harness-topbar-term-glyph" aria-hidden="true">&gt;_</span>` +
    `<span>Terminal</span>` +
    `</button>`;

  return `${diffButton}${terminalButton}`;
}

function delegationTone(status) {
  const s = String(status || "").toLowerCase();
  if (["running", "working", "accepted", "in_progress"].includes(s)) return "info";
  if (["completed", "succeeded"].includes(s)) return "success";
  if (["blocked", "waiting_human", "paused"].includes(s)) return "warn";
  if (["failed", "cancelled"].includes(s)) return "danger";
  return "neutral";
}

function delegationShortState(status) {
  const s = String(status || "").toLowerCase();
  if (["running", "working", "accepted", "in_progress"].includes(s)) return "Running";
  if (s === "queued") return "Queued";
  if (["blocked", "waiting_human"].includes(s)) return "Waiting";
  if (s === "paused") return "Paused";
  if (["completed", "succeeded"].includes(s)) return "Done";
  if (s === "failed") return "Failed";
  if (s === "cancelled") return "Cancelled";
  if (s === "skipped") return "Skipped";
  return s || "Queued";
}

function executableDelegationsForStrip(detail) {
  const delegations = Array.isArray(detail?.agent_delegations) ? detail.agent_delegations : [];
  if (!delegations.length) return [];
  const activeDagId = detail?.agent_dag?.dag_id || "";
  const scoped = activeDagId
    ? delegations.filter((item) => !item?.dag_id || item.dag_id === activeDagId)
    : delegations;
  const nodeKindById = new Map(
    (Array.isArray(detail?.agent_dag?.nodes) ? detail.agent_dag.nodes : []).map((node) => [
      node?.node_id,
      String(node?.kind || node?.node_kind || "").toLowerCase(),
    ]),
  );
  return scoped.filter((item) => {
    if (!item || !item.node_id) return false;
    const kind = String(item.node_kind || nodeKindById.get(item.node_id) || "").toLowerCase();
    return !NON_EXECUTABLE_KINDS.has(kind);
  });
}

/**
 * Renders the single-row Live Sub-Agent Swimlane Strip docked above the active
 * conversation scroll area. Surfaces active/delegated Sub-Agents at a glance
 * with one-click Drawer inspection and one-click Steering targeting for
 * unfinished nodes only.
 */
export function renderLiveAgentSwimlaneStrip({
  detail = null,
  activeTargetTaskId = "",
  escapeHtml = defaultEscapeHtml,
} = {}) {
  const esc = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  const items = executableDelegationsForStrip(detail);
  if (!items.length) return "";

  const unfinished = items.filter((item) => !["completed", "succeeded", "cancelled", "skipped"].includes(String(item.status || "").toLowerCase()));
  // Keep single finished tasks unobtrusive; show strip whenever work is in-flight
  // or a multi-agent DAG (2+ agents) ran in this conversation.
  if (!unfinished.length && items.length < 2) return "";

  const completedCount = items.filter((item) => ["completed", "succeeded", "skipped"].includes(String(item.status || "").toLowerCase())).length;
  const runningCount = items.filter((item) => ["running", "working", "accepted", "in_progress"].includes(String(item.status || "").toLowerCase())).length;
  const summaryTone = runningCount > 0
    ? "info"
    : unfinished.some((item) => ["failed"].includes(String(item.status || "").toLowerCase()))
      ? "danger"
      : unfinished.length > 0
        ? "warn"
        : "success";

  const chips = items.map((item) => {
    const status = String(item.status || "queued").toLowerCase();
    const tone = delegationTone(status);
    const isRunning = ["running", "working", "accepted", "in_progress"].includes(status);
    const steerable = isSteerableDelegation(item, detail);
    const isTargeted = Boolean(activeTargetTaskId && item.task_id && activeTargetTaskId === item.task_id);
    const pendingSteer = Number(item.steering?.pending_count || 0);
    const label = item.node_name || item.agent_name || item.node_id;
    const stateLabel = delegationShortState(status);
    const dagId = item.dag_id || detail?.agent_dag?.dag_id || "";

    return (
      `<div class="harness-agent-chip is-${esc(tone)}${isRunning ? " is-running" : ""}${isTargeted ? " is-targeted" : ""}" data-agent-strip-node="${esc(item.node_id)}">` +
      `<button type="button" class="harness-agent-chip-open" data-action="open-agent-delegation-conversation" ` +
      `data-dag-id="${esc(dagId)}" data-node-id="${esc(item.node_id)}" ` +
      `title="${esc(`${label} · ${stateLabel}${item.latest_summary ? ` — ${item.latest_summary}` : ""}`)}">` +
      `<span class="status-dot ${esc(tone)}${isRunning ? " is-running" : ""}" aria-hidden="true"></span>` +
      `<span class="harness-agent-chip-name">${esc(label)}</span>` +
      `<span class="harness-agent-chip-state">${esc(stateLabel)}</span>` +
      `${pendingSteer > 0 ? `<span class="harness-agent-chip-steer-count" title="${esc(`${pendingSteer} queued steering instruction${pendingSteer === 1 ? "" : "s"}`)}">${esc(String(pendingSteer))}</span>` : ""}` +
      `</button>` +
      `${steerable && item.task_id
        ? `<button type="button" class="harness-agent-chip-steer${isTargeted ? " is-active" : ""}" ` +
          `data-action="select-main-steering-target" data-dag-id="${esc(dagId)}" data-task-id="${esc(item.task_id)}" data-focus-composer="true" ` +
          `title="${esc(isTargeted ? `Currently steering ${label}` : `Steer ${label} from main composer`)}" ` +
          `aria-label="${esc(`Steer ${label}`)}" aria-pressed="${isTargeted ? "true" : "false"}">&#8627;</button>`
        : ""}` +
      `</div>`
    );
  }).join("");

  return (
    `<section class="harness-agent-strip" data-harness-agent-strip="true" aria-label="Active Sub-Agents">` +
    `<div class="harness-agent-strip-meta">` +
    `<span class="status-dot ${esc(summaryTone)}${runningCount > 0 ? " is-running" : ""}" aria-hidden="true"></span>` +
    `<strong>Agents</strong>` +
    `<span class="harness-agent-strip-ratio">${esc(`${completedCount}/${items.length}`)}</span>` +
    `</div>` +
    `<div class="harness-agent-strip-list" role="list">${chips}</div>` +
    `</section>`
  );
}
