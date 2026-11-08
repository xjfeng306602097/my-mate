import { getAgentDag } from "./agent-orchestration-store.js";
import { listAllDagProposals } from "./dag-proposal-store.js";

export interface TemplateReuseRun {
  dag_id: string;
  status: string;
  updated_at: string;
}

/**
 * probation: not enough evidence yet. verified: enough clean reuse.
 * degraded: recent reuse is failing and the template needs a human look.
 */
export type TemplateTrust = "probation" | "verified" | "degraded";

export const TEMPLATE_TRUST_POLICY = {
  /** Finished runs examined for the current health of the template. */
  window: 5,
  verifiedMinCompleted: 3,
  verifiedMinWindowRate: 0.8,
  degradedMinWindowRuns: 3,
  degradedMaxWindowRate: 0.5,
} as const;

export interface TemplateReuseStats {
  template_id: string;
  total_runs: number;
  completed: number;
  failed: number;
  cancelled: number;
  in_progress: number;
  /** completed / (completed + failed + cancelled); null until a run has finished. */
  success_rate: number | null;
  last_run_at: string | null;
  trust: TemplateTrust;
}

/** Trust looks at the most recent finished runs so an old failure cannot pin a fixed template down. */
export function templateTrustFor(runs: TemplateReuseRun[]): TemplateTrust {
  const policy = TEMPLATE_TRUST_POLICY;
  const finished = runs
    .filter((run) => run.status === "completed" || run.status === "failed" || run.status === "cancelled")
    .sort((a, b) => a.updated_at.localeCompare(b.updated_at));
  const recent = finished.slice(-policy.window);
  const recentRate = recent.length ? recent.filter((run) => run.status === "completed").length / recent.length : null;
  if (recentRate !== null && recent.length >= policy.degradedMinWindowRuns && recentRate < policy.degradedMaxWindowRate) return "degraded";
  const completed = finished.filter((run) => run.status === "completed").length;
  if (completed >= policy.verifiedMinCompleted && recentRate !== null && recentRate >= policy.verifiedMinWindowRate) return "verified";
  return "probation";
}

/** Pure tally so the counting rules can be tested without any store. */
export function summarizeTemplateReuse(templateId: string, runs: TemplateReuseRun[]): TemplateReuseStats {
  const count = (status: string) => runs.filter((run) => run.status === status).length;
  const completed = count("completed");
  const failed = count("failed");
  const cancelled = count("cancelled");
  const finished = completed + failed + cancelled;
  return {
    template_id: templateId,
    total_runs: runs.length,
    completed,
    failed,
    cancelled,
    in_progress: runs.length - finished,
    success_rate: finished ? completed / finished : null,
    last_run_at: runs.map((run) => run.updated_at).sort().at(-1) ?? null,
    trust: templateTrustFor(runs),
  };
}

/**
 * Runs are found through the confirmed proposal's definition source, so a run
 * counts only when the template actually produced its DAG. Read-only: this
 * reports outcomes and never changes template status.
 */
export function getTemplateReuseStats(workspaceId: string, templateId: string): TemplateReuseStats {
  const runs: TemplateReuseRun[] = [];
  for (const proposal of listAllDagProposals()) {
    const source = proposal.dag_definition?.source;
    if (proposal.status !== "confirmed" || !proposal.compiled_agent_dag_id) continue;
    if (source?.kind !== "template" || source.template_id !== templateId) continue;
    const dag = getAgentDag(workspaceId, proposal.compiled_agent_dag_id);
    if (dag) runs.push({ dag_id: dag.dag_id, status: dag.status, updated_at: dag.updated_at });
  }
  return summarizeTemplateReuse(templateId, runs);
}
