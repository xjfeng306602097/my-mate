import type { MobileRunSummary, MobileWorkflowSummary, RunStatus } from "./types";

export type MobileExecutionListItem =
  | {
      kind: "workflow";
      id: string;
      status: string;
      updated_at: string;
      workflow: MobileWorkflowSummary;
    }
  | {
      kind: "run";
      id: string;
      status: RunStatus;
      updated_at: string;
      run: MobileRunSummary;
    };

/**
 * Merges canonical workflows and compatibility runs into one stable list.
 *
 * The two sources can briefly contain the same user intent during a migration
 * or retry. We keep both records (their detail semantics differ), but prefix
 * the key with the source kind so React never reuses the wrong card.
 */
export function mergeMobileExecutions(
  workflows: MobileWorkflowSummary[],
  runs: MobileRunSummary[],
): MobileExecutionListItem[] {
  return [
    ...workflows.map((workflow): MobileExecutionListItem => ({
      kind: "workflow",
      id: workflow.workflow_run_id,
      status: workflow.status,
      updated_at: workflow.updated_at,
      workflow,
    })),
    ...runs.map((run): MobileExecutionListItem => ({
      kind: "run",
      id: run.run_id,
      status: run.status,
      updated_at: run.updated_at,
      run,
    })),
  ].sort(
    (left, right) =>
      right.updated_at.localeCompare(left.updated_at) ||
      `${left.kind}:${left.id}`.localeCompare(`${right.kind}:${right.id}`),
  );
}

export type MobileExecutionFilter = "all" | "active" | "waiting" | "done" | "failed";

export function matchesMobileExecutionFilter(
  status: string,
  filter: MobileExecutionFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "active") {
    return ["draft", "queued", "ready", "accepted", "running", "blocked"].includes(status);
  }
  if (filter === "waiting") {
    return ["waiting_human", "paused"].includes(status);
  }
  // `completed` is the canonical Workflow vocabulary; `succeeded` remains a
  // read-only compatibility alias for historical Run payloads.
  if (filter === "done") return ["completed", "succeeded"].includes(status);
  return ["failed", "cancelled"].includes(status);
}
