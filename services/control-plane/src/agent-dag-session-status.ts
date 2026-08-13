import { getAgentDag } from "./agent-orchestration-store.js";
import { isPlainObject } from "./utils.js";
import type { SessionRecord } from "./types.js";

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
  }
  return false;
}
