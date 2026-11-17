const RUNNING_EVENT_TYPES = new Set([
  "agent.started",
  "agent.progress",
  "agent.message.delta",
  "agent.reasoning.delta",
  "agent.message.completed",
  "tool.started",
  "tool.completed",
  "tool.failed",
  "checkpoint.saved",
  "artifact.created",
  "handoff.returned",
]);

export function isAgentDelegationRunning(status) {
  return String(status || "").toLowerCase() === "running";
}

export function agentActivityDisplayStatus(eventStatus, delegationStatus) {
  const event = String(eventStatus || "started").toLowerCase();
  if (event !== "started") return event;
  return isAgentDelegationRunning(delegationStatus) ? "running" : "started";
}

export function agentActivityWasRecovered(message, detail) {
  const content = message?.content || {};
  const dag = detail?.agent_dag;
  if (!["failed", "blocked", "incomplete", "waiting_human"].includes(content.event) ||
    !content.agent_dag_id || content.agent_dag_id !== dag?.dag_id ||
    !dag.nodes?.some((node) => node.node_id === content.node_id && node.status === "completed")) return false;
  const failedAt = Date.parse(message.created_at || "");
  return Number.isFinite(failedAt) && (detail.messages || []).some((later) =>
    later.kind === "agent_activity" && later.content?.event === "completed" &&
    later.content.agent_dag_id === content.agent_dag_id && later.content.node_id === content.node_id &&
    Date.parse(later.created_at || "") > failedAt);
}

export function agentDelegationStatusFromEvent(currentStatus, event = {}) {
  const type = String(event.type || "");
  if (type === "agent.completed") return event.status === "waiting" ? "blocked" : "completed";
  if (type === "agent.failed") return "failed";
  if (type === "agent.cancelled") return "cancelled";
  if (type === "tool.waiting_approval") return "waiting_human";
  if (RUNNING_EVENT_TYPES.has(type)) return "running";
  if (type === "task.assigned" && ["", "draft", "queued"].includes(String(currentStatus || ""))) return "accepted";
  return String(currentStatus || "queued");
}
// Only the newest reasoning summary is displayed; retain the useful execution log.
export function compactAgentRunEvents(events = [], limit = 2000) {
  const ordered = [...events].sort((a, b) => Number(a?.sequence || 0) - Number(b?.sequence || 0));
  const latest = ordered.findLast(event => event?.type === "agent.reasoning.delta");
  return ordered.filter(event => event?.type !== "agent.reasoning.delta" || event === latest).slice(-limit);
}
