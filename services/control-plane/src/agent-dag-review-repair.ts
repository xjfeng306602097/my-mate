import { createHash } from "node:crypto";

import { appendAuditEvent } from "./audit-store.js";
import { appendAgentDagEvent } from "./agent-dag-event-store.js";
import { acquireAgentDagLease, assertAgentDagLeaseFence, releaseAgentDagLease } from "./agent-dag-lease-store.js";
import { getAgentDag, getAgentTask, listAgentResults, saveAgentDag, saveAgentTask } from "./agent-orchestration-store.js";
import { validateDependencyResultBinding } from "./dependency-result-content.js";
import { withWorkflowRuntimeRelationalTransaction } from "./relational/workflow/primary-store.js";
import { runJsonStorageTransaction } from "./storage-backend.js";
import type { AgentDagNode, AgentDependencyResultBinding, AgentResultRecord } from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";

export interface HistoricalReviewRepairTarget {
  task_id: string;
  node_id: string;
  result_id: string;
  result_digest: string;
  state_revision: number | null;
}

export interface HistoricalReviewRepairPlan {
  workspace_id: string;
  dag_id: string;
  reviewer_node_id: string;
  reviewer_task_id: string;
  dag_revision: number;
  targets: HistoricalReviewRepairTarget[];
  eligible: boolean;
  reason: string | null;
  repair_key: string;
}

function repairError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function repairKey(plan: Pick<HistoricalReviewRepairPlan, "dag_id" | "dag_revision" | "reviewer_node_id" | "targets">): string {
  return createHash("sha256").update(JSON.stringify({
    dag_id: plan.dag_id,
    dag_revision: plan.dag_revision,
    reviewer_node_id: plan.reviewer_node_id,
    targets: plan.targets,
  })).digest("hex");
}

function reviewedTaskIds(context: Record<string, unknown>): string[] {
  const multiple = Array.isArray(context.review_task_ids)
    ? context.review_task_ids.filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    : [];
  const legacy = typeof context.review_task_id === "string" && context.review_task_id.trim()
    ? [context.review_task_id]
    : [];
  return [...new Set([...multiple, ...legacy])];
}

function isUpstreamOf(dag: NonNullable<ReturnType<typeof getAgentDag>>, targetNodeId: string, reviewerNodeId: string): boolean {
  const pending = [reviewerNodeId];
  const visited = new Set<string>();
  while (pending.length) {
    const nodeId = pending.pop()!;
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    const node = dag.nodes.find((candidate) => candidate.node_id === nodeId);
    if (!node) continue;
    if (node.depends_on.includes(targetNodeId)) return true;
    pending.push(...node.depends_on);
  }
  return false;
}

function targetForResult(dag: NonNullable<ReturnType<typeof getAgentDag>>, reviewer: AgentDagNode, reviewerTaskId: string, resultId: string): HistoricalReviewRepairTarget {
  const reviewerTask = getAgentTask(dag.workspace_id, reviewerTaskId);
  if (!reviewerTask) throw repairError("agent_historical_review_repair_reviewer_task_missing", "Reviewer task is unavailable.");
  const configuredTargets = new Set(reviewedTaskIds(reviewerTask.context));
  for (const node of dag.nodes) {
    const results = listAgentResults(node.task_id);
    const result = results.find((candidate) => candidate.result_id === resultId);
    if (!result) continue;
    if (results.at(-1)?.result_id !== resultId || result.status !== "completed") {
      throw repairError("agent_historical_review_repair_result_stale", `Result ${resultId} is not the latest completed result for ${node.name}.`);
    }
    const explicitlyAssigned = node.reviewer_node_id === reviewer.node_id || configuredTargets.has(node.task_id);
    if (!explicitlyAssigned || !isUpstreamOf(dag, node.node_id, reviewer.node_id)) {
      throw repairError("agent_historical_review_repair_target_unauthorized", `Result ${resultId} is not an original review target for ${reviewer.name}.`);
    }
    const identity = validateDependencyResultBinding({
      binding: { result_id: result.result_id }, result, expectedNode: node, expectedTaskId: node.task_id, context: "review",
    });
    return {
      task_id: node.task_id,
      node_id: node.node_id,
      result_id: result.result_id,
      result_digest: identity.result_digest,
      state_revision: identity.state_revision,
    };
  }
  throw repairError("agent_historical_review_repair_result_missing", `Result ${resultId} is not part of this DAG.`);
}

function materializeHistoricalReviewRepairDependencyBinding(input: {
  result: AgentResultRecord;
  producer: AgentDagNode;
  boundAt: string;
}): AgentDependencyResultBinding {
  const identity = validateDependencyResultBinding({
    binding: { result_id: input.result.result_id },
    result: input.result,
    expectedNode: input.producer,
    expectedTaskId: input.producer.task_id,
    context: "dependency",
  });
  return {
    result_id: input.result.result_id,
    state_revision: identity.state_revision,
    generated_at: input.result.generated_at ?? input.result.created_at,
    producer_node_id: identity.producer_node_id,
    producer_task_id: identity.producer_task_id,
    result_digest: identity.result_digest,
    agent_run_id: input.result.agent_run_id,
    bound_at: input.boundAt,
  };
}

export function planHistoricalAgentDagReviewRepair(input: {
  workspaceId: string;
  dagId: string;
  reviewerNodeId: string;
  resultIds: string[];
}): HistoricalReviewRepairPlan {
  const dag = getAgentDag(input.workspaceId, input.dagId);
  if (!dag) throw repairError("agent_dag_not_found", "Agent DAG not found.");
  if (dag.status !== "completed") throw repairError("agent_historical_review_repair_not_terminal", "Historical review repair requires a completed DAG.");
  const reviewer = dag.nodes.find((node) => node.node_id === input.reviewerNodeId);
  if (!reviewer || reviewer.role !== "reviewer") throw repairError("agent_historical_review_repair_reviewer_invalid", "The requested node is not a Reviewer.");
  const resultIds = [...new Set(input.resultIds.filter((value) => typeof value === "string" && Boolean(value.trim())))];
  if (!resultIds.length) throw repairError("agent_historical_review_repair_targets_required", "At least one immutable result ID is required.");
  const targets = resultIds.map((resultId) => targetForResult(dag, reviewer, reviewer.task_id, resultId));
  const budgetReasons = [
    dag.budget_usage.agent_runs >= dag.policy.max_total_agent_runs ? "The remaining DAG budget cannot fund a reviewer-only historical recheck." : null,
    dag.budget_usage.tool_rounds >= dag.policy.max_total_tool_rounds ? "The DAG tool-round budget is exhausted." : null,
    dag.budget_usage.runtime_seconds >= dag.policy.max_runtime_seconds ? "The DAG runtime budget is exhausted." : null,
  ].filter((value): value is string => Boolean(value));
  const eligible = budgetReasons.length === 0;
  return {
    workspace_id: dag.workspace_id,
    dag_id: dag.dag_id,
    reviewer_node_id: reviewer.node_id,
    reviewer_task_id: reviewer.task_id,
    dag_revision: dag.revision,
    targets,
    eligible,
    reason: eligible ? null : budgetReasons.join(" "),
    repair_key: repairKey({ dag_id: dag.dag_id, dag_revision: dag.revision, reviewer_node_id: reviewer.node_id, targets }),
  };
}

export function applyHistoricalAgentDagReviewRepair(input: {
  plan: HistoricalReviewRepairPlan;
  actor: string;
}): HistoricalReviewRepairPlan {
  if (input.plan.repair_key !== repairKey(input.plan)) {
    throw repairError("agent_historical_review_repair_stale_plan", "The historical review plan no longer matches its immutable repair key.");
  }
  if (!input.plan.eligible) throw repairError("agent_historical_review_repair_budget_exhausted", input.plan.reason || "Historical review repair has no remaining DAG budget.");
  const existing = getAgentDag(input.plan.workspace_id, input.plan.dag_id);
  const existingReviewer = existing?.nodes.find((node) => node.node_id === input.plan.reviewer_node_id);
  const preparedKey = isPlainObject(existingReviewer?.metadata.historical_review_repair)
    ? (existingReviewer!.metadata.historical_review_repair as Record<string, unknown>).repair_key
    : null;
  if (["ready", "running", "completed"].includes(existing?.status || "") && preparedKey === input.plan.repair_key) return input.plan;
  const lease = acquireAgentDagLease({
    workspaceId: input.plan.workspace_id,
    dagId: input.plan.dag_id,
    ownerId: `agent-dag-historical-review-repair:${process.pid}`,
  });
  if (!lease) throw repairError("agent_historical_review_repair_lease_unavailable", "A DAG owner already holds the historical review repair lease.");
  try {
    const apply = () => runJsonStorageTransaction(() => {
      if (!assertAgentDagLeaseFence(lease)) throw repairError("agent_historical_review_repair_lease_fenced", "Historical review repair lease was fenced.");
      const current = planHistoricalAgentDagReviewRepair({
        workspaceId: input.plan.workspace_id,
        dagId: input.plan.dag_id,
        reviewerNodeId: input.plan.reviewer_node_id,
        resultIds: input.plan.targets.map((target) => target.result_id),
      });
      if (current.dag_revision !== input.plan.dag_revision || JSON.stringify(current.targets) !== JSON.stringify(input.plan.targets)) {
        throw repairError("agent_historical_review_repair_stale_plan", "The historical review plan changed after dry-run; generate a new plan.");
      }
      if (!current.eligible) throw repairError("agent_historical_review_repair_budget_exhausted", current.reason || "Historical review repair has no remaining DAG budget.");
      const dag = getAgentDag(current.workspace_id, current.dag_id)!;
      const reviewer = dag.nodes.find((node) => node.node_id === current.reviewer_node_id)!;
      const task = getAgentTask(dag.workspace_id, reviewer.task_id)!;
      const timestamp = nowIso();
      reviewer.status = "queued";
      reviewer.metadata = {
        ...reviewer.metadata,
        review_history: [
          ...(Array.isArray(reviewer.metadata.review_history) ? reviewer.metadata.review_history : []),
          {
            review: reviewer.metadata.review || null,
            review_result_bindings: reviewer.metadata.review_result_bindings || null,
            review_input: reviewer.metadata.review_input || null,
            reviewer_agent_run_id: task.assigned_agent_run_id,
            recorded_at: timestamp,
            reason: "historical_result_recheck",
          },
        ],
        review_verdict: "pending",
        historical_review_repair: {
          target_result_ids: current.targets.map((target) => target.result_id),
          prepared_at: timestamp,
          prepared_by: input.actor,
          source_dag_revision: current.dag_revision,
          auto_rework_disabled: true,
          repair_key: current.repair_key,
        },
        max_auto_rework_rounds: 0,
        next_execution_origin: "replay",
      };
      const bindings = isPlainObject(reviewer.metadata.review_result_bindings)
        ? { ...reviewer.metadata.review_result_bindings } as Record<string, unknown>
        : {};
      const dependencyBindings = isPlainObject(reviewer.metadata.dependency_result_bindings)
        ? { ...reviewer.metadata.dependency_result_bindings } as Record<string, unknown>
        : {};
      for (const target of current.targets) {
        bindings[target.task_id] = {
          result_id: target.result_id,
          state_revision: target.state_revision,
          result_digest: target.result_digest,
          producer_node_id: target.node_id,
          producer_task_id: target.task_id,
          bound_at: timestamp,
        };
        const producer = dag.nodes.find((node) => node.node_id === target.node_id);
        const result = producer
          ? listAgentResults(producer.task_id).find((candidate) => candidate.result_id === target.result_id)
          : null;
        if (!producer || !result) {
          throw repairError("agent_historical_review_repair_result_missing", `Result ${target.result_id} is unavailable while preparing the Reviewer.`);
        }
        dependencyBindings[target.node_id] = materializeHistoricalReviewRepairDependencyBinding({
          result,
          producer,
          boundAt: timestamp,
        });
      }
      reviewer.metadata.review_result_bindings = bindings;
      reviewer.metadata.dependency_result_bindings = dependencyBindings;
      task.status = "queued";
      task.assigned_agent_run_id = null;
      task.context = {
        ...task.context,
        review_task_ids: current.targets.map((target) => target.task_id),
      };
      delete task.context.review_task_id;
      saveAgentTask(task, { historicalReviewRepair: { lease_id: lease.lease_id, fencing_token: lease.fencing_token } });
      dag.status = "ready";
      dag.revision += 1;
      dag.updated_at = timestamp;
      saveAgentDag(dag, { historicalReviewRepair: true, fence: { lease_id: lease.lease_id, fencing_token: lease.fencing_token } });
      appendAgentDagEvent({
        workspaceId: dag.workspace_id, dagId: dag.dag_id, nodeId: reviewer.node_id, stateRevision: dag.state_revision,
        type: "run.resumed", payload: { recovery: "historical_reviewer_recheck", reviewer_node_id: reviewer.node_id, result_ids: current.targets.map((target) => target.result_id), actor: input.actor },
        idempotencyKey: `dag.repair.historical-review:${dag.dag_id}:${current.dag_revision}:${createHash("sha256").update(JSON.stringify(current.targets)).digest("hex")}`,
      });
      return current;
    });
    const repaired = withWorkflowRuntimeRelationalTransaction(apply) ?? apply();
    appendAuditEvent({
      workspaceId: input.plan.workspace_id, principalId: input.actor, action: "agent_dag.historical_review_repair.prepared",
      method: "CLI", path: "/internal/agent-dag-review-repair", resourceType: "agent_dag", resourceId: input.plan.dag_id,
      outcome: "allowed", statusCode: 200,
      metadata: { reviewer_node_id: input.plan.reviewer_node_id, result_ids: input.plan.targets.map((target) => target.result_id).join(",") },
    });
    return repaired;
  } finally {
    releaseAgentDagLease(lease);
  }
}
