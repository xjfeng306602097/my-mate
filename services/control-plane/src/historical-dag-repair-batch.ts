import { createHash } from "node:crypto";
import { listAgentDagEvents } from "./agent-dag-event-store.js";
import { applyHistoricalAgentDagReviewRepair, planHistoricalAgentDagReviewRepair, type HistoricalReviewRepairPlan } from "./agent-dag-review-repair.js";
import { getAgentTask, listAgentDags, listAgentResults } from "./agent-orchestration-store.js";
import { expectedContractArtifacts } from "./dag-state-contract.js";

export type HistoricalDagRepairDisposition = "safe_review_repair" | "needs_review" | "missing_delivery";
export interface HistoricalDagRepairCandidate {
  workspace_id: string; dag_id: string; dag_revision: number; node_id: string | null;
  disposition: HistoricalDagRepairDisposition; reasons: string[]; repair_plan: HistoricalReviewRepairPlan | null; plan_key: string;
}
export interface HistoricalDagRepairBatchReport {
  scanned: number; limited: boolean; candidates: HistoricalDagRepairCandidate[];
}

export function historicalDagRepairPlanKey(value: Omit<HistoricalDagRepairCandidate, "plan_key">): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function batchLimit(value = 100): number {
  if (!Number.isInteger(value) || value < 1 || value > 500) throw new Error("limit must be an integer from 1 to 500");
  return value;
}

function validateBatchReport(report: HistoricalDagRepairBatchReport): void {
  if (!report || !Number.isInteger(report.scanned) || report.scanned < 0 || report.scanned > 500
    || typeof report.limited !== "boolean" || !Array.isArray(report.candidates)) throw new Error("invalid_batch_plan");
  const keys = new Set<string>();
  const dags = new Set<string>();
  for (const candidate of report.candidates) {
    if (!candidate || typeof candidate.workspace_id !== "string" || !candidate.workspace_id.trim()
      || typeof candidate.dag_id !== "string" || !candidate.dag_id.trim()
      || !Number.isInteger(candidate.dag_revision) || candidate.dag_revision < 0
      || (candidate.node_id !== null && typeof candidate.node_id !== "string")
      || !["safe_review_repair", "needs_review", "missing_delivery"].includes(candidate.disposition)
      || !Array.isArray(candidate.reasons) || !candidate.reasons.every((reason) => typeof reason === "string")
      || typeof candidate.plan_key !== "string" || keys.has(candidate.plan_key)) throw new Error("invalid_batch_plan");
    keys.add(candidate.plan_key);
    dags.add(JSON.stringify([candidate.workspace_id, candidate.dag_id]));
  }
  if (dags.size > report.scanned) throw new Error("invalid_batch_plan_count");
}

export function scanHistoricalDagRepairBatch(input: { workspaceId?: string; dagId?: string; limit?: number } = {}): HistoricalDagRepairBatchReport {
  const limit = batchLimit(input.limit);
  const dags = listAgentDags(input.workspaceId || "default").filter((dag) => !input.dagId || dag.dag_id === input.dagId);
  const candidates: HistoricalDagRepairCandidate[] = [];
  for (const dag of dags.slice(0, limit)) {
    if (!["completed", "waiting_human"].includes(dag.status)) continue;
    const events = listAgentDagEvents({ workspaceId: dag.workspace_id, dagId: dag.dag_id, limit: 1_000 });
    const base = (nodeId: string | null, disposition: HistoricalDagRepairDisposition, reasons: string[], repairPlan: HistoricalReviewRepairPlan | null = null) => {
      const value = { workspace_id: dag.workspace_id, dag_id: dag.dag_id, dag_revision: dag.revision, node_id: nodeId, disposition, reasons, repair_plan: repairPlan };
      candidates.push({ ...value, plan_key: historicalDagRepairPlanKey(value) });
    };
    if (dag.status === "completed" && !events.some((event) => event.type === "run.completed")) {
      base(null, "needs_review", ["missing_terminal_event"]);
    }
    for (const node of dag.nodes) {
      const task = getAgentTask(dag.workspace_id, node.task_id);
      if (!task) { base(node.node_id, "needs_review", ["missing_task"]); continue; }
      const result = listAgentResults(node.task_id).at(-1);
      if (node.status === "completed" && result?.status === "completed" && result.verification.status === "unverified") {
        const reviewer = dag.nodes.find((candidate) => candidate.node_id === node.reviewer_node_id && candidate.role === "reviewer");
        let repairPlan: HistoricalReviewRepairPlan | null = null;
        try { if (reviewer) repairPlan = planHistoricalAgentDagReviewRepair({ workspaceId: dag.workspace_id, dagId: dag.dag_id, reviewerNodeId: reviewer.node_id, resultIds: [result.result_id] }); } catch {}
        base(node.node_id, repairPlan?.eligible ? "safe_review_repair" : "needs_review", ["completed_result_unverified"], repairPlan?.eligible ? repairPlan : null);
      }
      if (!Object.keys(task.expected_output || {}).length) base(node.node_id, "needs_review", ["empty_expected_output"]);
      const expectsArtifact = expectedContractArtifacts(task.expected_output).length > 0;
      if (node.status === "completed" && expectsArtifact && !(result?.artifact_refs || []).length) base(node.node_id, "missing_delivery", ["missing_expected_artifact"]);
      if (node.status === "completed" && task.context.pause_checkpoint && typeof task.context.pause_checkpoint === "object") base(node.node_id, "needs_review", ["legacy_checkpoint_conflict"]);
    }
  }
  // A historical reviewer repair changes the DAG revision. Merge all of its
  // immutable targets into one plan so later targets do not become stale.
  const grouped = new Map<string, HistoricalDagRepairCandidate[]>();
  for (const candidate of candidates.filter((item) => item.disposition === "safe_review_repair" && item.repair_plan)) {
    const plan = candidate.repair_plan!;
    const groupKey = `${candidate.workspace_id}:${candidate.dag_id}:${plan.reviewer_node_id}`;
    grouped.set(groupKey, [...(grouped.get(groupKey) || []), candidate]);
  }
  const merged = [...grouped.values()].flatMap((group) => {
    const first = group[0]!; const prior = first.repair_plan!;
    try {
      const plan = planHistoricalAgentDagReviewRepair({ workspaceId: first.workspace_id, dagId: first.dag_id, reviewerNodeId: prior.reviewer_node_id, resultIds: group.flatMap((item) => item.repair_plan!.targets.map((target) => target.result_id)) });
      const value = { workspace_id: first.workspace_id, dag_id: first.dag_id, dag_revision: first.dag_revision, node_id: prior.reviewer_node_id, disposition: "safe_review_repair" as const, reasons: ["completed_result_unverified"], repair_plan: plan };
      return [{ ...value, plan_key: historicalDagRepairPlanKey(value) }];
    } catch { return group; }
  });
  const retained = candidates.filter((item) => item.disposition !== "safe_review_repair");
  return { scanned: Math.min(dags.length, limit), limited: dags.length > limit, candidates: [...retained, ...merged] };
}

export function applyHistoricalDagRepairBatch(input: { workspaceId?: string; dagId?: string; limit?: number; actor: string; plan?: HistoricalDagRepairBatchReport }) {
  const limit = batchLimit(input.limit);
  const report = input.plan || scanHistoricalDagRepairBatch(input);
  validateBatchReport(report);
  return report.candidates.map((candidate) => {
    const { plan_key: suppliedKey, ...unsigned } = candidate;
    if (suppliedKey !== historicalDagRepairPlanKey(unsigned)) return { ...candidate, outcome: "failed" as const, error: "tampered_plan" };
    if (candidate.workspace_id !== (input.workspaceId || "default") || (input.dagId && candidate.dag_id !== input.dagId) || report.scanned > limit) return { ...candidate, outcome: "failed" as const, error: "plan_scope_denied" };
    if (candidate.disposition !== "safe_review_repair" || !candidate.repair_plan) return { ...candidate, outcome: "skipped" as const, error: null };
    try {
      const current = scanHistoricalDagRepairBatch({ workspaceId: candidate.workspace_id, dagId: candidate.dag_id, limit: 1 }).candidates
        .find((item) => item.plan_key === candidate.plan_key && item.repair_plan);
      if (!current?.repair_plan) return { ...candidate, outcome: "skipped" as const, error: "stale_or_changed_plan" };
      applyHistoricalAgentDagReviewRepair({ plan: current.repair_plan, actor: input.actor });
      return { ...candidate, outcome: "applied" as const, error: null };
    } catch (error) {
      return { ...candidate, outcome: "failed" as const, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
