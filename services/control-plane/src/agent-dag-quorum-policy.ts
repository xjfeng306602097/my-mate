// Parallel research quorum fault-tolerance helpers for Agent DAG joins.
import type { AgentDagNode, AgentDagRecord } from "./types.js";

const STRICT_ALL_BRANCHES_PATTERN = /(?:\bwait\s+for\s+all\b|\ball\s+(?:branches|agents|nodes)\s+must\s+(?:succeed|complete)\b|\bno\s+(?:missing|omitted)\s+branch|全部必须|全部完成且缺一不可|缺一不可|一个都不能少|无遗漏)/iu;

export interface ParallelQuorumRecommendation {
  join_policy: "all" | "quorum";
  join_quorum: number | null;
}

/**
 * Returns whether the user prompt explicitly requires every single parallel
 * branch to succeed with zero tolerance for partial-branch degradation.
 */
export function hasStrictAllBranchesIntent(objective: string): boolean {
  return STRICT_ALL_BRANCHES_PATTERN.test(String(objective || ""));
}

/**
 * Computes a fault-tolerant quorum join recommendation for wide parallel
 * fan-out research/survey workflows (e.g. 4-way parallel -> quorum 3, so a
 * single branch timeout or source failure no longer stalls the entire DAG).
 */
export function recommendedParallelQuorum(
  branchCount: number,
  options: { strictAll?: boolean; minimumBranchesForQuorum?: number } = {},
): ParallelQuorumRecommendation {
  const minBranches = Math.max(3, options.minimumBranchesForQuorum ?? 4);
  if (options.strictAll || !Number.isInteger(branchCount) || branchCount < minBranches) {
    return { join_policy: "all", join_quorum: null };
  }
  return {
    join_policy: "quorum",
    join_quorum: Math.max(2, Math.ceil(branchCount * 0.75)),
  };
}

export interface QuorumCoverageSummary {
  join_policy: "quorum" | "any";
  required_quorum: number;
  total_dependencies: number;
  completed_node_ids: string[];
  unavailable_nodes: Array<{
    node_id: string;
    name: string;
    status: AgentDagNode["status"];
    error_code: string | null;
  }>;
  partial_coverage: boolean;
}

/**
 * Summarizes branch coverage for a `quorum` or `any` join node so downstream
 * synthesis nodes receive explicit, auditable disclosure of any failed,
 * timed-out, cancelled, or still-pending sibling branches.
 */
export function buildQuorumCoverageSummary(
  dag: AgentDagRecord,
  node: AgentDagNode,
): QuorumCoverageSummary | null {
  if (node.join_policy !== "quorum" && node.join_policy !== "any") return null;
  if (!node.depends_on.length) return null;
  const completedNodeIds: string[] = [];
  const unavailableNodes: QuorumCoverageSummary["unavailable_nodes"] = [];

  for (const dependencyId of node.depends_on) {
    const dependency = dag.nodes.find((candidate) => candidate.node_id === dependencyId);
    if (!dependency) {
      unavailableNodes.push({ node_id: dependencyId, name: dependencyId, status: "failed", error_code: "dependency_missing" });
      continue;
    }
    if (dependency.status === "completed") {
      completedNodeIds.push(dependency.node_id);
    } else {
      const errorCode = typeof dependency.metadata?.error_code === "string"
        ? dependency.metadata.error_code
        : typeof dependency.metadata?.last_error_code === "string"
          ? dependency.metadata.last_error_code
          : null;
      unavailableNodes.push({
        node_id: dependency.node_id,
        name: dependency.name,
        status: dependency.status,
        error_code: errorCode,
      });
    }
  }

  return {
    join_policy: node.join_policy,
    required_quorum: node.join_policy === "any" ? 1 : (node.join_quorum || node.depends_on.length),
    total_dependencies: node.depends_on.length,
    completed_node_ids: completedNodeIds,
    unavailable_nodes: unavailableNodes,
    partial_coverage: unavailableNodes.length > 0,
  };
}

export function quorumCoveragePrompt(dag: AgentDagRecord, node: AgentDagNode): string {
  const coverage = buildQuorumCoverageSummary(dag, node);
  if (!coverage || !coverage.partial_coverage) return "";
  const missingList = coverage.unavailable_nodes
    .map((entry) => `${entry.name} (${entry.node_id}: ${entry.status}${entry.error_code ? `/${entry.error_code}` : ""})`)
    .join("; ");
  return `\n\nPartial-quorum join coverage (${coverage.completed_node_ids.length}/${coverage.total_dependencies} upstream branches completed; quorum required: ${coverage.required_quorum}):\nUnavailable branches: ${missingList}.\nSynthesize all completed upstream branches accurately and explicitly disclose the unavailable branch(es) as coverage gaps. Never invent, extrapolate, or fabricate findings for unavailable branches.`;
}

/**
 * A failed branch is absorbed by quorum tolerance only when it has at least one
 * downstream dependant AND every downstream dependant is a completed `quorum`
 * or `any` join node that explicitly proceeded without that branch.
 *
 * Any failed leaf node, or any failed branch feeding a `join_policy: "all"`
 * node, or any failed branch whose quorum consumer failed/skipped, remains a
 * hard DAG failure.
 */
export function isQuorumAbsorbedFailure(dag: AgentDagRecord, node: AgentDagNode): boolean {
  if (node.status !== "failed" && node.status !== "cancelled") return false;
  const dependants = dag.nodes.filter((candidate) => candidate.depends_on.includes(node.node_id));
  if (!dependants.length) return false;
  return dependants.every((dependant) =>
    (dependant.join_policy === "quorum" || dependant.join_policy === "any")
    && dependant.status === "completed",
  );
}

/** Number of completed upstream branches a quorum/any join needs. */
export function requiredJoinQuorum(node: Pick<AgentDagNode, "join_policy" | "join_quorum" | "depends_on">): number {
  if (node.join_policy === "any") return 1;
  if (node.join_policy === "quorum") return Math.max(1, Math.min(node.depends_on.length, node.join_quorum || node.depends_on.length));
  return node.depends_on.length;
}

/** Nodes whose failure a satisfied quorum/any join explicitly tolerated. */
export function quorumAbsorbedNodeIds(dag: AgentDagRecord): Set<string> {
  return new Set(dag.nodes.filter((node) => isQuorumAbsorbedFailure(dag, node)).map((node) => node.node_id));
}

/**
 * Re-derives a quorum after dynamic fan-out replaces one dependency with its
 * materialized branches. A quorum that already tolerated N failed branches
 * keeps tolerating N; a quorum that was effectively "all" before expansion
 * gets the recommended fault-tolerant quorum for the materialized branches,
 * while every non-fan-out dependency stays required.
 */
export function expandedFanoutQuorum(input: {
  previousDependencyCount: number;
  previousQuorum: number;
  expandedDependencyCount: number;
  materializedBranchCount: number;
}): number {
  const tolerated = Math.max(0, input.previousDependencyCount - input.previousQuorum);
  if (tolerated > 0) return Math.max(1, Math.min(input.expandedDependencyCount, input.expandedDependencyCount - tolerated));
  const recommendation = recommendedParallelQuorum(input.materializedBranchCount);
  if (recommendation.join_policy !== "quorum" || !recommendation.join_quorum) return input.expandedDependencyCount;
  const fixedDependencies = Math.max(0, input.expandedDependencyCount - input.materializedBranchCount);
  return Math.max(1, Math.min(input.expandedDependencyCount, fixedDependencies + recommendation.join_quorum));
}
