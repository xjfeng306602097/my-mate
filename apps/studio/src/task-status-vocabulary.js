// One user-facing vocabulary for Task state (docs/146 U-01).
//
// A single stuck Task used to be described with seven different words on one
// screen (Awaiting confirmation, Blocked, Waiting for approval, Waiting for your
// decision, Waiting for you, "1 decisions need you", Monitor execution) because
// every surface derived its own label. Every Task-level surface now maps its
// facts to one of these keys and renders only this label and tone.

export const USER_TASK_STATUS = Object.freeze({
  new: Object.freeze({ label: "New task", tone: "neutral" }),
  ready: Object.freeze({ label: "Ready", tone: "neutral" }),
  in_progress: Object.freeze({ label: "In progress", tone: "info" }),
  waiting_reply: Object.freeze({ label: "Waiting for your reply", tone: "warn" }),
  needs_decision: Object.freeze({ label: "Needs your decision", tone: "warn" }),
  // Sandbox changes the user can apply whenever they like; My Mate can keep
  // working on them meanwhile (docs/146 U-24).
  changes_ready: Object.freeze({ label: "Changes ready to apply", tone: "info" }),
  paused: Object.freeze({ label: "Paused", tone: "warn" }),
  completed: Object.freeze({ label: "Completed", tone: "success" }),
  failed: Object.freeze({ label: "Failed", tone: "danger" }),
  cancelled: Object.freeze({ label: "Cancelled", tone: "neutral" }),
});

export function userTaskStatus(key) {
  const normalized = Object.hasOwn(USER_TASK_STATUS, key) ? key : "ready";
  return { key: normalized, ...USER_TASK_STATUS[normalized] };
}

const RAW_STATUS_KEYS = new Map([
  ["draft", "ready"], ["ready", "ready"], ["idle", "ready"], ["briefing", "ready"], ["ready_to_run", "in_progress"],
  ["planning", "in_progress"], ["queued", "in_progress"], ["running", "in_progress"], ["dispatching", "in_progress"],
  ["provisioning", "in_progress"], ["active", "in_progress"],
  ["waiting_human", "needs_decision"], ["waiting_input", "needs_decision"], ["awaiting_approval", "needs_decision"],
  ["awaiting_acceptance", "needs_decision"], ["blocked", "needs_decision"], ["waiting", "needs_decision"],
  ["paused", "paused"], ["resumable", "paused"],
  ["completed", "completed"], ["succeeded", "completed"], ["success", "completed"], ["done", "completed"],
  ["failed", "failed"], ["error", "failed"], ["timed_out", "failed"], ["timeout", "failed"],
  ["cancelled", "cancelled"], ["canceled", "cancelled"],
]);

/** Map a raw Session / DAG / run status (plus inventory hints) to a user status key. */
export function userTaskStatusKeyFromRaw(status, hints = {}) {
  if (hints.acceptancePending || hints.receiptGate) return "needs_decision";
  const raw = String(status || "").trim().toLowerCase();
  const key = RAW_STATUS_KEYS.get(raw) || "ready";
  if (key === "needs_decision" && hints.changesReady) return "changes_ready";
  if (key === "completed" && hints.awaitingReply) return "waiting_reply";
  return key;
}

const STEP_STATUS_LABELS = new Map([
  ["queued", "Queued"], ["pending", "Queued"], ["ready", "Queued"], ["draft", "Queued"],
  ["running", "Running"], ["dispatching", "Running"], ["provisioning", "Running"], ["active", "Running"],
  ["completed", "Completed"], ["succeeded", "Completed"], ["success", "Completed"], ["accepted", "Completed"],
  ["failed", "Failed"], ["error", "Failed"], ["timed_out", "Failed"],
  ["waiting_human", "Needs your decision"], ["blocked", "Needs your decision"], ["waiting", "Needs your decision"],
  ["awaiting_approval", "Needs your decision"],
  ["paused", "Paused"], ["skipped", "Skipped"], ["cancelled", "Cancelled"], ["canceled", "Cancelled"],
]);

/** Label for one workflow step. Steps use the same words as Tasks where they overlap. */
export function workflowStepStatusLabel(status) {
  const raw = String(status || "").trim().toLowerCase();
  return STEP_STATUS_LABELS.get(raw) || (raw ? raw.replaceAll("_", " ").replace(/^./u, (c) => c.toUpperCase()) : "Queued");
}

/**
 * The Task list only has compact facts for unopened Tasks. A Task the user has
 * opened keeps the status its page derived until the list item changes again.
 */
export function createTaskUserStatusCache() {
  const bySession = new Map();
  return {
    remember(detail, guidance) {
      const sessionId = detail?.session?.session_id;
      if (sessionId && guidance?.statusKey) {
        bySession.set(sessionId, { key: guidance.statusKey, updatedAt: String(detail.session.updated_at || "") });
      }
    },
    keyFor(item, rawStatus, hints) {
      const cached = bySession.get(item?.session_id || "");
      if (cached && (!item?.updated_at || String(item.updated_at) <= cached.updatedAt)) return cached.key;
      return userTaskStatusKeyFromRaw(rawStatus, hints);
    },
  };
}
