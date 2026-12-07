// Pure retry and historical end-repair planning for Agent DAGs.
import { runtimeNodeStatePath } from "./dag-definition-runtime-adapter.js";
import type {
  AgentDagGateRecord,
  AgentDagNode,
  AgentDagRecord,
  AgentDagRetryPlan,
  AgentRunRecord,
  AgentTaskRecord,
} from "./types.js";
import { isPlainObject } from "./utils.js";

function uniqueStrings(items: unknown): string[] {
  return Array.isArray(items)
    ? [...new Set(items.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))]
    : [];
}

function agentDagNodeRequiresModel(node: AgentDagNode): boolean {
  return ["agent_task", "reviewer", "repeat_until", "review_loop", "subworkflow"].includes(node.kind);
}

function reviewedTaskIdsForRetry(task: AgentTaskRecord | null): string[] {
  if (!task) return [];
  const multiple = Array.isArray(task.context.review_task_ids)
    ? task.context.review_task_ids.filter((taskId): taskId is string => typeof taskId === "string" && Boolean(taskId.trim()))
    : [];
  const legacy = typeof task.context.review_task_id === "string" && task.context.review_task_id.trim()
    ? [task.context.review_task_id]
    : [];
  return [...new Set([...multiple, ...legacy])];
}

export function planSkippedHumanApprovalEndRepairPure(
  dag: AgentDagRecord,
  deps: {
    listGates: (workspaceId: string, dagId: string) => AgentDagGateRecord[];
    getGate: (workspaceId: string, gateId: string) => AgentDagGateRecord | null;
  },
): {
  node_id: string;
  gate_id: string;
  condition_path: string;
  runtime_path: string;
} | null {
  if (dag.status !== "completed" || deps.listGates(dag.workspace_id, dag.dag_id).some((gate) => gate.status === "pending")) return null;
  const candidates = dag.nodes.filter((node) => node.kind === "end" && node.status === "skipped" && node.metadata.skipped_reason === "condition_false");
  if (candidates.length !== 1) return null;
  const node = candidates[0]!;
  if (dag.nodes.some((candidate) => candidate.node_id !== node.node_id && candidate.status !== "completed") ||
    node.condition?.operator !== "equals" || node.condition.value !== "approved") return null;
  const runtimePath = runtimeNodeStatePath(dag, node.condition.path);
  if (runtimePath === node.condition.path) return null;
  const match = /^nodes\.([^.]+)\.output\.decision$/u.exec(runtimePath);
  const human = match && dag.nodes.find((candidate) => candidate.node_id === match[1] && candidate.kind === "human_gate" && node.depends_on.includes(candidate.node_id));
  if (!human || typeof human.metadata.gate_id !== "string") return null;
  const gate = deps.getGate(dag.workspace_id, human.metadata.gate_id);
  if (!gate || gate.node_id !== human.node_id || gate.dag_id !== dag.dag_id || gate.status !== "approved" || !gate.resolved_by) return null;
  const readState = (statePath: string) => statePath.replace(/^\$\.?/u, "").split(".").reduce<unknown>((current, key) => isPlainObject(current) ? current[key] : undefined, dag.state);
  if (readState(node.condition.path) !== undefined || readState(runtimePath) !== "approved") return null;
  return { node_id: node.node_id, gate_id: gate.gate_id, condition_path: node.condition.path, runtime_path: runtimePath };
}

export function computeAgentDagRetryPlan(
  dag: AgentDagRecord,
  deps: {
    getTask: (workspaceId: string, taskId: string) => AgentTaskRecord | null;
    listGates: (workspaceId: string, dagId: string) => AgentDagGateRecord[];
    listRuns: (workspaceId: string, dagId: string) => AgentRunRecord[];
  },
): AgentDagRetryPlan {
  const workspaceId = dag.workspace_id;
  const dagId = dag.dag_id;
  if (dag.status !== "failed" && dag.status !== "waiting_human") {
    return {
      retryable: false,
      reason_code: "agent_dag_not_retryable",
      reason: "Only failed or waiting Agent DAGs can enter recovery.",
      recovery_node_ids: [],
      revision_node_ids: [],
      rejected_reviewer_node_ids: [],
    };
  }
  if (deps.listGates(workspaceId, dagId).some((gate) => gate.status === "pending" && gate.category === "dispatch_receipt")) {
    return {
      retryable: false,
      reason_code: "agent_dag_dispatch_receipt_pending",
      reason: "Resolve the dispatch receipt review before retrying this DAG.",
      recovery_node_ids: [],
      revision_node_ids: [],
      rejected_reviewer_node_ids: [],
    };
  }

  const runs = deps.listRuns(workspaceId, dagId);
  const rejectedReviewers = dag.nodes.filter((node) =>
    node.role === "reviewer" && node.status === "blocked" && node.metadata.review_verdict === "rejected"
  );
  const rejectedReviewerIds = new Set(rejectedReviewers.map((node) => node.node_id));
  const recoveryNodeIds = new Set(
    dag.nodes
      .filter((node) => (node.status === "failed" || node.status === "blocked") && !rejectedReviewerIds.has(node.node_id))
      .map((node) => node.node_id),
  );
  const revisionNodeIds = new Set<string>();
  const retryableReviewerNodeIds: string[] = [];
  let budgetBlocked = false;

  for (const reviewerNode of rejectedReviewers) {
    if (reviewerNode.rework) continue;
    const reviewerTask = deps.getTask(workspaceId, reviewerNode.task_id);
    const reviewedNodes = reviewedTaskIdsForRetry(reviewerTask).flatMap((taskId) => {
      const reviewedTask = deps.getTask(workspaceId, taskId);
      const reviewedNode = reviewedTask ? dag.nodes.find((node) => node.task_id === reviewedTask.task_id) || null : null;
      return reviewedTask && reviewedNode ? [{ task: reviewedTask, node: reviewedNode }] : [];
    });
    const ancestorIds = new Set<string>();
    const pending = reviewedNodes.map(({ node }) => node.node_id);
    while (pending.length) {
      const nodeId = pending.pop()!;
      if (ancestorIds.has(nodeId)) continue;
      ancestorIds.add(nodeId);
      const candidate = dag.nodes.find((node) => node.node_id === nodeId);
      if (candidate) pending.push(...candidate.depends_on);
    }
    const reworkNodes = dag.nodes.filter((node) =>
      ancestorIds.has(node.node_id) && agentDagNodeRequiresModel(node) && node.role !== "reviewer"
    );
    const reworkTasks = reworkNodes.flatMap((node) => {
      const task = deps.getTask(workspaceId, node.task_id);
      return task ? [{ node, task }] : [];
    });
    const completedAttempts = reviewedNodes.length
      ? Math.max(...reviewedNodes.map(({ node }) => runs.filter((run) => run.node_run_id === node.node_id).length))
      : Number.POSITIVE_INFINITY;
    const maxAutoReworkRounds = Math.max(0, Math.min(3, Number(reviewerNode.metadata.max_auto_rework_rounds ?? 0)));
    const requiredRuns = reworkNodes.length + 1;
    const withinDagBudget = dag.budget_usage.agent_runs + requiredRuns <= dag.policy.max_total_agent_runs;
    const canRevise = Boolean(
      reviewerTask &&
      reviewedNodes.length &&
      reworkTasks.length === reworkNodes.length &&
      reworkTasks.length &&
      reworkTasks.every(({ task }) => task.permission_ceiling.autonomy_mode !== "review_first") &&
      completedAttempts <= maxAutoReworkRounds &&
      withinDagBudget
    );
    if (!withinDagBudget) budgetBlocked = true;
    if (!canRevise) continue;
    for (const { node } of reworkTasks) {
      revisionNodeIds.add(node.node_id);
      recoveryNodeIds.add(node.node_id);
    }
    recoveryNodeIds.add(reviewerNode.node_id);
    retryableReviewerNodeIds.push(reviewerNode.node_id);
  }

  let discoveredDownstream = true;
  while (discoveredDownstream) {
    discoveredDownstream = false;
    for (const node of dag.nodes) {
      const routeSourceIds = uniqueStrings(node.metadata.route_source_node_ids);
      const failedRouteRecovery = node.metadata.skipped_reason === "upstream_route_not_selected"
        && node.metadata.route_failure === true && routeSourceIds.length > 0
        && routeSourceIds.every((sourceId) => node.depends_on.includes(sourceId) && recoveryNodeIds.has(sourceId)
          && dag.nodes.some((source) => source.node_id === sourceId && ["failed", "blocked", "skipped"].includes(source.status)));
      if (
        recoveryNodeIds.has(node.node_id) ||
        node.status !== "skipped" ||
        (node.metadata.skipped_reason !== "dependency_not_satisfied" && !failedRouteRecovery) ||
        !node.depends_on.some((dependency) => recoveryNodeIds.has(dependency))
      ) continue;
      recoveryNodeIds.add(node.node_id);
      discoveredDownstream = true;
    }
  }

  const retryable = recoveryNodeIds.size > 0;
  const reasonCode = retryable
    ? null
    : rejectedReviewers.length
      ? budgetBlocked ? "agent_dag_retry_budget_exhausted" : "agent_dag_retry_no_material_change"
      : "agent_dag_not_retryable";
  const reason = retryable
    ? revisionNodeIds.size
      ? `Retry will revise ${revisionNodeIds.size} upstream node${revisionNodeIds.size === 1 ? "" : "s"} before running the Reviewer again.`
      : `Retry will recover ${recoveryNodeIds.size} failed or blocked node${recoveryNodeIds.size === 1 ? "" : "s"}.`
    : reasonCode === "agent_dag_retry_budget_exhausted"
      ? "The DAG execution budget is exhausted, so upstream material cannot be revised before another review."
      : rejectedReviewers.length
        ? "Upstream work has reached its revision limit or cannot be revised, so another review would use unchanged material."
        : "Agent DAG has no recoverable failed or blocked nodes to retry.";
  return {
    retryable,
    reason_code: reasonCode,
    reason,
    recovery_node_ids: dag.nodes.filter((node) => recoveryNodeIds.has(node.node_id)).map((node) => node.node_id),
    revision_node_ids: dag.nodes.filter((node) => revisionNodeIds.has(node.node_id)).map((node) => node.node_id),
    rejected_reviewer_node_ids: retryableReviewerNodeIds,
  };
}
