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
  partial_delivery: Object.freeze({ label: "Partial delivery", tone: "warn" }),
  completed: Object.freeze({ label: "Completed", tone: "success" }),
  failed: Object.freeze({ label: "Failed", tone: "danger" }),
  cancelled: Object.freeze({ label: "Cancelled", tone: "neutral" }),
});

export function userTaskStatus(key, item = null) {
  const normalized = Object.hasOwn(USER_TASK_STATUS, key) ? key : "ready";
  const status = USER_TASK_STATUS[normalized];
  const missing = item?.agent_dag_partial_repair?.paths?.length ?? item?.agent_dag_missing_input_count;
  const coverage = item?.agent_dag_research_coverage ?? taskDelivery(item)?.research_coverage;
  const details = normalized === "partial_delivery" ? [
    Number.isSafeInteger(missing) && missing > 0 ? `${missing} missing ${missing === 1 ? "file" : "files"}` : "",
    Number.isSafeInteger(coverage?.verified) && Number.isSafeInteger(coverage?.total) && coverage.verified >= 0 && coverage.verified < coverage.total
      ? `${coverage.verified}/${coverage.total} indicators verified` : "",
  ].filter(Boolean) : [];
  const label = [status.label, ...details].join(" · ");
  return { key: normalized, ...status, label };
}

const RAW_STATUS_KEYS = new Map([
  ["draft", "ready"], ["ready", "ready"], ["idle", "ready"], ["briefing", "ready"], ["ready_to_run", "in_progress"],
  ["planning", "in_progress"], ["queued", "in_progress"], ["running", "in_progress"], ["in_progress", "in_progress"], ["dispatching", "in_progress"],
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
  if (key === "ready" && hints.activeConversation) return "in_progress";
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

export function taskDagStatus(item) {
  const status = String(item?.agent_dag?.status || item?.session?.metadata?.latest_agent_dag_status || item?.metadata?.latest_agent_dag_status || "").trim().toLowerCase();
  if (status) return status;
  const intent = item?.session?.metadata?.latest_orchestrator_intent || item?.metadata?.latest_orchestrator_intent;
  return intent === "agent_dag_paused" ? "paused" : "";
}

export function taskDelivery(item) {
  const dag = item?.agent_dag;
  const metadata = item?.session?.metadata || item?.metadata;
  const currentDagId = metadata?.latest_agent_dag_id || dag?.dag_id;
  if (!currentDagId || (dag && dag.dag_id !== currentDagId)) return null;
  const stored = metadata?.agent_dag_delivery || item?.agent_dag_delivery;
  return dag?.aggregation?.delivery || item?.agent_dag_aggregation?.delivery ||
    (stored?.dag_id === currentDagId ? stored : null);
}

export function hasPartialTaskDelivery(item) {
  if (item?.agent_dag_partial_delivery === true) return true;
  const delivery = taskDelivery(item);
  return delivery?.status === "partial" && delivery.partial_accepted === true;
}

export function isTaskConversationAfterCompletedDag(detail) {
  const checkpoint = detail?.task_checkpoint;
  const dag = detail?.agent_dag;
  const sessionId = detail?.session?.session_id;
  if (taskDagStatus(detail) !== "completed" || !checkpoint ||
    (checkpoint.session_id && checkpoint.session_id !== sessionId) ||
    (dag.session_id && dag.session_id !== sessionId)) return false;
  const sourceId = checkpoint.source_user_message_id;
  if (sourceId && dag.source_message_id && sourceId === dag.source_message_id) return false;
  const checkpointStarted = Date.parse(checkpoint.created_at);
  const dagFinished = Date.parse(dag.updated_at);
  if (Number.isFinite(checkpointStarted) && Number.isFinite(dagFinished)) return checkpointStarted > dagFinished;
  return Boolean(sourceId && dag.source_message_id && sourceId !== dag.source_message_id);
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
    keyFor(item, rawStatus, hints, detail = null) {
      const currentDetail = detail?.session?.session_id === item?.session_id ? detail : null;
      const dagStatus = taskDagStatus(currentDetail) || taskDagStatus(item);
      if (dagStatus === "paused") return "paused";
      if (isTaskConversationAfterCompletedDag(currentDetail)) hints = { ...hints, acceptancePending: false };
      const currentKey = userTaskStatusKeyFromRaw(rawStatus, hints);
      if (dagStatus === "completed") {
        if (hints?.activeConversation) return userTaskStatusKeyFromRaw("running", hints);
        if (isTaskConversationAfterCompletedDag(currentDetail)) {
          if (["failed", "cancelled"].includes(currentKey)) return currentKey;
          const checkpointKey = userTaskStatusKeyFromRaw(currentDetail.task_checkpoint.status, hints);
          if (checkpointKey !== "completed" || currentKey !== "in_progress") return checkpointKey;
        }
        if (currentKey === "in_progress") return userTaskStatusKeyFromRaw("running", hints);
      }
      if ((!dagStatus || dagStatus === "completed") && currentKey === "completed" &&
        !hints?.activeConversation && hasPartialTaskDelivery(currentDetail || item)) return "partial_delivery";
      if (dagStatus) return userTaskStatusKeyFromRaw(dagStatus, hints);
      if (hints?.activeConversation && currentKey === "in_progress") return currentKey;
      const cached = bySession.get(item?.session_id || "");
      const staleCompletion = ["completed", "waiting_reply"].includes(cached?.key) && currentKey === "in_progress";
      if (cached && !staleCompletion && (!item?.updated_at || String(item.updated_at) <= cached.updatedAt)) return cached.key;
      return currentKey;
    },
  };
}
