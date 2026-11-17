// docs/146 U-27: "Agents still running" must mean that something is running.
// After a Control Plane restart a DAG can sit with every node queued and no
// runner; the Task then needs a Resume action, not a reassuring label.

const ACTIVE_NODE_STATUSES = new Set(["running", "accepted", "dispatching"]);
const WAITING_NODE_STATUSES = new Set(["queued", "ready", "pending"]);
const LIVE_DAG_STATUSES = new Set(["ready", "queued", "running", "dispatching"]);

// A freshly dispatched DAG queues its nodes for a moment before they start.
export const STALLED_AGENT_DAG_AFTER_MS = 90_000;

/**
 * "running": at least one Sub Agent is working.
 * "stalled": work is queued but nothing has picked it up for a while.
 * "starting": queued work that was updated moments ago.
 * "none": no live delegated work (terminal, waiting for a person, or absent).
 */
export function delegatedAgentLiveness(dag, nowMs = Date.now()) {
  if (!dag || !LIVE_DAG_STATUSES.has(String(dag.status || "").toLowerCase())) return "none";
  const nodes = Array.isArray(dag.nodes) ? dag.nodes : [];
  if (nodes.some((node) => ACTIVE_NODE_STATUSES.has(String(node?.status || "").toLowerCase()))) return "running";
  if (!nodes.some((node) => WAITING_NODE_STATUSES.has(String(node?.status || "").toLowerCase()))) {
    return String(dag.status).toLowerCase() === "running" ? "running" : "none";
  }
  const updatedMs = Date.parse(dag.updated_at || dag.created_at || "");
  if (!Number.isFinite(updatedMs)) return "stalled";
  return nowMs - updatedMs >= STALLED_AGENT_DAG_AFTER_MS ? "stalled" : "starting";
}
