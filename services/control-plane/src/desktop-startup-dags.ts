import type { AgentDagRecord } from "./types.js";

/*
 * At Desktop startup the supervisor used to skip every DAG that already
 * existed, so that old interrupted DAGs from an earlier runtime could not
 * flood the event loop. That also skipped a DAG the restart had interrupted a
 * few seconds earlier: its nodes were put back in the queue and then nothing
 * ran them again (docs/146 U-27, medxv4).
 *
 * Only DAGs that were running (or queued to run) shortly before the restart
 * are resumed, newest first and at most a handful; everything else stays
 * historical and is only run when someone asks.
 */

export const RECENT_INTERRUPTION_WINDOW_MS = 2 * 60 * 60 * 1_000;
export const MAX_STARTUP_RESUMED_DAGS = 5;

const RESUMABLE_STATUSES = new Set<AgentDagRecord["status"]>(["running", "ready"]);

function lastActivityMs(dag: AgentDagRecord): number {
  const value = Date.parse(dag.updated_at || dag.created_at || "");
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

export function recentlyInterruptedDagIds(
  dags: AgentDagRecord[],
  nowMs = Date.now(),
  windowMs = RECENT_INTERRUPTION_WINDOW_MS,
  limit = MAX_STARTUP_RESUMED_DAGS,
): Set<string> {
  return new Set(dags
    .filter((dag) => RESUMABLE_STATUSES.has(dag.status) && nowMs - lastActivityMs(dag) <= windowMs)
    .sort((left, right) => lastActivityMs(right) - lastActivityMs(left))
    .slice(0, limit)
    .map((dag) => dag.dag_id));
}

/** DAGs present at startup that the supervisor must not run on its own. */
export function desktopStartupHistoricalDagIds(dags: AgentDagRecord[], nowMs = Date.now()): Set<string> {
  const resumable = recentlyInterruptedDagIds(dags, nowMs);
  return new Set(dags.filter((dag) => !resumable.has(dag.dag_id)).map((dag) => dag.dag_id));
}
