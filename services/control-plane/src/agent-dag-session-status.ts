import { getAgentDag, getAgentTask } from "./agent-orchestration-store.js";
import { getAgentRun } from "./agent-runtime-store.js";
import { isPlainObject } from "./utils.js";
import type { SessionRecord } from "./types.js";

/** List projections need live DAG facts without loading messages or mutating Session authority. */
export function projectSessionAgentDagStatus(session: SessionRecord): SessionRecord {
  const metadata = session.metadata || {};
  if (metadata.subagent === true && typeof metadata.agent_task_id === "string") {
    const task = getAgentTask(session.workspace_id || "default", metadata.agent_task_id);
    const run = task?.assigned_agent_run_id ? getAgentRun(task.assigned_agent_run_id) : null;
    if (task && run?.session_id === session.session_id && run.workspace_id === session.workspace_id &&
      run.agent_run_id === metadata.parent_agent_run_id) {
      // Provider turns can save draft/awaiting-reply state while the delegated
      // task is still validating evidence or continuing another tool slice.
      const status = task.status === "blocked" ? "waiting_human" : task.status === "skipped" ? "completed"
        : ["queued", "accepted"].includes(task.status) ? "running" : task.status;
      return { ...session, status: status as SessionRecord["status"] };
    }
  }
  const dagId = metadata.latest_agent_dag_id;
  const dag = typeof dagId === "string" ? getAgentDag(session.workspace_id || "default", dagId) : null;
  if (!dag || dag.session_id !== session.session_id) return session;
  const otherRunning = Array.isArray(metadata.active_agent_dag_ids) && metadata.active_agent_dag_ids.some(id => {
    const other = typeof id === "string" && id !== dagId ? getAgentDag(session.workspace_id || "default", id) : null;
    return other?.session_id === session.session_id && ["running", "ready"].includes(other.status);
  });
  const status = otherRunning ? "running" : dag.status;
  return { ...session, status: ["paused", "waiting_human"].includes(status) ? "waiting_human" : session.status,
    metadata: { ...metadata, latest_agent_dag_status: status } };
}

/**
 * A session that delegated Agent DAG work must not be auto-completed by the
 * direct-conversation settle path until every referenced DAG is "completed".
 *
 * A DAG in any other status (ready, running, waiting_human, paused, failed, or
 * cancelled) means the delegated work is still in flight or ended short of
 * success, so the direct-completion heuristic must not stamp the parent session
 * "completed". The durable DAG path already projects these terminal states
 * through `synthesizeAgentDagOutcome`; this guard only prevents the generic
 * conversation-completion marker from overwriting that projection.
 */
export function sessionHasUnfinishedAgentDag(session: SessionRecord): boolean {
  const metadata = isPlainObject(session.metadata) ? session.metadata : {};
  const workspaceId = session.workspace_id || "default";
  const candidateIds: string[] = [
    typeof metadata.latest_agent_dag_id === "string" ? metadata.latest_agent_dag_id : "",
    typeof metadata.latest_delegated_agent_dag_id === "string" ? metadata.latest_delegated_agent_dag_id : "",
    ...(Array.isArray(metadata.active_agent_dag_ids)
      ? metadata.active_agent_dag_ids.filter((item): item is string => typeof item === "string")
      : []),
  ];
  const seen = new Set<string>();
  for (const dagId of candidateIds) {
    if (!dagId || seen.has(dagId)) continue;
    seen.add(dagId);
    const dag = getAgentDag(workspaceId, dagId);
    if (dag && dag.status !== "completed") return true;
    if (dag?.session_id === session.session_id && metadata.latest_agent_dag_id === dagId &&
      (metadata.latest_aggregated_agent_dag_id !== dagId ||
        metadata.latest_agent_dag_aggregation_status !== "completed" ||
        metadata.latest_agent_dag_aggregation_state_revision !== dag.state_revision)) return true;
  }
  return false;
}

const TERMINAL_DAG_STATUSES = new Set(["completed", "failed", "cancelled"]);

/**
 * A Provider turn holds the Session it loaded at the start. Delegation tools
 * that run inside the turn record the new DAG on the stored Session, and the
 * turn's final save used to overwrite those links (docs/146 U-27, medxv4). The
 * turn then believed no DAG existed: it auto-resumed the Main Agent while the
 * Sub Agents were working and could have marked the Task completed.
 *
 * Carry the DAG links (and the running status they imply) from the stored
 * Session into the turn's copy before it is saved or settled.
 */
export function carryDelegatedAgentDagLinks(target: SessionRecord, stored: SessionRecord | null | undefined): boolean {
  if (!stored || stored === target) return false;
  const workspaceId = target.workspace_id || "default";
  const storedMeta = isPlainObject(stored.metadata) ? stored.metadata : {};
  const meta = isPlainObject(target.metadata) ? target.metadata : {};
  const next: Record<string, unknown> = { ...meta };
  let changed = false;
  const createdAt = (dagId: unknown) => (typeof dagId === "string" && dagId ? getAgentDag(workspaceId, dagId)?.created_at || "" : "");
  for (const key of ["latest_agent_dag_id", "latest_delegated_agent_dag_id"] as const) {
    const storedValue = storedMeta[key];
    if (typeof storedValue !== "string" || !storedValue || next[key] === storedValue) continue;
    if (typeof next[key] === "string" && next[key] && createdAt(next[key]) >= createdAt(storedValue)) continue;
    next[key] = storedValue;
    changed = true;
  }
  const ids = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && Boolean(item)) : [];
  const ownIds = ids(meta.active_agent_dag_ids);
  const carried = ids(storedMeta.active_agent_dag_ids).filter((dagId) => {
    if (ownIds.includes(dagId)) return false;
    const dag = getAgentDag(workspaceId, dagId);
    return Boolean(dag) && !TERMINAL_DAG_STATUSES.has(dag!.status);
  });
  if (carried.length) {
    next.active_agent_dag_ids = [...ownIds, ...carried];
    changed = true;
  }
  if (!changed) return false;
  target.metadata = next;
  if (stored.status === "running" && !["completed", "failed", "cancelled", "waiting_human"].includes(target.status) && sessionHasUnfinishedAgentDag(target)) {
    target.status = "running";
  }
  return true;
}
