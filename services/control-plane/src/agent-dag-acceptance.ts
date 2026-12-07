// DAG-level completion acceptance.
import { aggregateResearchGapMessage, assessResearchAcceptance, normalizeResearchAcceptance } from "./agent-research-acceptance.js";
import { getAgentTask, listAgentResults } from "./agent-orchestration-store.js";
import type { AgentArtifactReference, AgentDagRecord } from "./types.js";
import { isPlainObject } from "./utils.js";
import { validateDependencyResultBinding } from "./dependency-result-content.js";
import { conversationActionsAcross, nodeExecutionSessionIds, missingExpectedArtifacts, documentArtifactContractIssues, artifactValidationContractIssues, missingTaskArtifacts } from "./agent-dag-completion.js";
import { requiresAgentExecution } from "./agent-dag-node-kind.js";

export type AgentEvidenceMode = "simulated" | "live_verified" | "mixed";

export function agentEvidenceMode(value: unknown): AgentEvidenceMode {
  return value === "simulated" || value === "live_verified" ? value : "mixed";
}

export function dagCompletionIssues(dag: AgentDagRecord): string[] {
  const issues: string[] = [];
  const allArtifacts: AgentArtifactReference[] = [];
  const researchEvidence = new Map<string, Set<string>>();
  for (const node of dag.nodes.filter((candidate) => requiresAgentExecution(candidate) && candidate.status === "completed")) {
    const partialAccepted = node.metadata.completion_partial_accepted === true || node.metadata.loop_partial_accepted === true;
    const results = listAgentResults(node.task_id);
    const latestResult = results.at(-1) || null;
    if (!latestResult) {
      issues.push(`${node.name} has no persisted AgentResult.`);
      continue;
    }
    if (dag.research_acceptance && latestResult.verification.status === "verified" &&
      (latestResult.status === "completed" || partialAccepted && latestResult.status === "partial")) {
      const refs = new Set(latestResult.evidence_refs);
      const receipts = conversationActionsAcross(nodeExecutionSessionIds(dag, node))
        .filter(action => action.workspace_id === dag.workspace_id && refs.has(action.action_id) && action.status === "succeeded")
        .map(action => ({ tool_name: action.tool_name, is_error: false, content: action.result || {} }));
      const acceptance = assessResearchAcceptance(dag.research_acceptance, `${node.name}\n${node.objective}`, latestResult.summary, receipts);
      for (const criterion of acceptance.criteria) {
        const keys = researchEvidence.get(criterion.scope) || new Set<string>();
        for (const key of criterion.evidence_keys) keys.add(key);
        researchEvidence.set(criterion.scope, keys);
      }
    }
    if (partialAccepted && latestResult.status === "partial") {
      allArtifacts.push(...latestResult.artifact_refs);
      continue;
    }
    let result = latestResult;
    // A reviewed node is complete only when the Reviewer accepted the same
    // immutable result version that is currently latest for the node. Using a
    // previously verified result here reintroduces the rework terminal-state
    // bug this contract is intended to prevent.
    if (node.reviewer_node_id && latestResult) {
      const reviewedResult = latestResult;
      const reviewer = dag.nodes.find((candidate) => candidate.node_id === node.reviewer_node_id);
      const bindings = reviewer && isPlainObject(reviewer.metadata.review_result_bindings)
        ? reviewer.metadata.review_result_bindings as Record<string, unknown>
        : {};
      const binding = isPlainObject(bindings[node.task_id]) ? bindings[node.task_id] as Record<string, unknown> : null;
      const reviewedResultId = typeof binding?.result_id === "string" ? binding.result_id : null;
      if (!reviewedResultId || reviewedResultId !== reviewedResult.result_id) {
        issues.push(`${node.name} has not been reviewed at its latest result version.`);
      } else if (reviewer && binding) {
        try {
          validateDependencyResultBinding({ binding, result: reviewedResult, expectedNode: node, expectedTaskId: node.task_id, context: "review" });
        } catch {
          issues.push(`${node.name} has an invalid Reviewer result binding.`);
        }
      }
    }
    allArtifacts.push(...result.artifact_refs);
    if (result.status !== "completed") issues.push(`${node.name} returned ${result.status}, not a completed result.`);
    if (result.verification.status !== "verified") issues.push(`${node.name} has not passed completion verification.`);
    const completionEvidence = result.verification.evidence.completion_contract;
    if (completionEvidence && typeof completionEvidence === "object" && !Array.isArray(completionEvidence)) {
      if ((completionEvidence as Record<string, unknown>).satisfied !== true) {
        issues.push(`${node.name} has an unsatisfied completion contract.`);
      }
    }
    if (node.reviewer_node_id && result.verification.status !== "verified") issues.push(`${node.name} has not been accepted by its Reviewer.`);
    const task = getAgentTask(dag.workspace_id, node.task_id);
    const missingArtifacts = task ? missingTaskArtifacts(task, result.artifact_refs) : [];
    if (missingArtifacts.length) issues.push(`${node.name} is missing required deliverables: ${missingArtifacts.join(", ")}.`);
    if (task) issues.push(...documentArtifactContractIssues(task, result.artifact_refs).map((issue) => `${node.name}: ${issue}`));
    if (task) issues.push(...artifactValidationContractIssues(task, result.artifact_refs).map((issue) => `${node.name}: ${issue}`));
  }
  const missionDeliverables = dag.execution_contract?.deliverables || [];
  const missingMissionDeliverables = missingExpectedArtifacts(missionDeliverables, allArtifacts);
  if (missingMissionDeliverables.length) issues.push(`The Mission is missing required deliverables: ${missingMissionDeliverables.join(", ")}.`);
  if (dag.research_acceptance) {
    const contract = normalizeResearchAcceptance(dag.research_acceptance)!;
    for (const scope of contract.scopes.length ? contract.scopes : [""]) {
      const verified = researchEvidence.get(scope)?.size || 0;
      if (verified < contract.minimum_samples) issues.push(aggregateResearchGapMessage(contract, scope, verified));
    }
  }
  return [...new Set(issues)];
}

