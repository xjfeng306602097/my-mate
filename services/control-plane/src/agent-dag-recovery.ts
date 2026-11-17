// Business rework and retry/rejection requeue recovery.
import type { AgentDagRunnerHost } from "./agent-dag-host.js";
import { humanReviewReworkPolicy } from "./human-review-service.js";
import { appendAgentMessage, createAgentDagGate, getAgentDagGate, getAgentTask, invalidateDependencyResultBindingsForRevision, listAgentDagGates, listAgentResults, resolveAgentDagGate, saveAgentTask } from "./agent-orchestration-store.js";
import { listAgentRuns } from "./agent-runtime-store.js";
import type { AgentDagNode, AgentDagRecord, AgentReviewerVerdict } from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";
import { recordDagRetry } from "./control-plane-metrics.js";
import { reviewedTaskIds } from "./agent-dag-dependencies.js";
import { pathParts, valueAtPath, assignAtPath, evaluateCondition, routeDecisionForSource, isRetryableNodeFailure } from "./agent-dag-routing.js";
import { activeLeaseFence } from "./agent-dag-runtime-shared.js";
import { appendDagNodeEvent, requiresAgentExecution } from "./agent-dag-scheduler.js";

export function pendingBusinessRework(host: AgentDagRunnerHost, dag: AgentDagRecord, node: AgentDagNode): boolean {
  const policy = humanReviewReworkPolicy(dag, node) || node.rework;
  const completedReviewRejection = node.status === "blocked" && node.role === "reviewer"
    && node.metadata.review_verdict === "rejected" && node.metadata.completion_contract_satisfied === true;
  if (!policy || node.status !== "completed" && !completedReviewRejection) return false;
  if (typeof node.metadata.rework_gate_id === "string"
    && getAgentDagGate(dag.workspace_id, node.metadata.rework_gate_id)?.status === "pending") return false;
  const output = valueAtPath(dag.state, `nodes.${node.node_id}.output`);
  const trigger = node.metadata.completed_result_id || node.metadata.gate_id;
  return Boolean(trigger && node.metadata.rework_processed_trigger !== trigger && isPlainObject(output)
    && evaluateCondition(policy.when, { ...dag.state, ...output, output }, dag));
}

export function applyBusinessRework(host: AgentDagRunnerHost, dag: AgentDagRecord): void {
  for (const source of dag.nodes) {
    const policy = humanReviewReworkPolicy(dag, source) || source.rework;
    if (!policy || !pendingBusinessRework(host, dag, source)) continue;
    const output = valueAtPath(dag.state, `nodes.${source.node_id}.output`);
    if (!isPlainObject(output) || !evaluateCondition(policy.when, { ...dag.state, ...output, output }, dag)) continue;
    const trigger = String(source.metadata.completed_result_id || source.metadata.gate_id || listAgentResults(source.task_id).at(-1)?.result_id || "");
    if (!trigger || source.metadata.rework_processed_trigger === trigger) continue;
    const sourceTask = getAgentTask(dag.workspace_id, source.task_id);
    if (!sourceTask) continue;
    const selected = policy.target_node_ids_path ? valueAtPath({ ...output, output }, policy.target_node_ids_path) : [];
    const targetIds = Array.isArray(selected) ? [...new Set(selected.map((target) => {
      const candidate = dag.nodes.find((node) => node.node_id === target || node.definition_node_id === target || node.metadata.definition_node_id === target);
      return candidate?.node_id || String(target);
    }))] : [];
    const invalidTargets = Boolean(policy.target_node_ids_path) && (!Array.isArray(selected) || !targetIds.length
      || targetIds.some((target) => !policy.allowed_target_node_ids.includes(target)));
    const returnNode = dag.nodes.find((node) => node.node_id === policy.return_to_node_id);
    const round = Number(source.metadata.rework_round || 0);
    if (invalidTargets || !returnNode || round >= policy.max_rounds + Number(source.metadata.rework_round_extensions || 0)) {
      const gate = createAgentDagGate({ dag, node: source, task: sourceTask, config: {
        gate_type: "input", category: "business_rework", auto_resume: true,
        prompt: invalidTargets || !returnNode
          ? "The revision request has missing or unauthorized targets. Correct the workflow request before continuing, or stop."
          : "The requested revision workflow reached its round limit. Continue one more round or stop; all results and usage are saved.",
        input_schema: { type: "object", properties: { decision: { enum: ["continue", "stop"] } }, required: ["decision"] },
      } });
      source.status = "blocked";
      source.metadata = { ...source.metadata, rework_gate_id: gate.gate_id, rework_gate_reason: invalidTargets || !returnNode ? "invalid_targets" : "round_limit" };
      sourceTask.status = "blocked";
      saveAgentTask(sourceTask, { recovery: true, businessReworkGate: { gate_id: gate.gate_id, ...activeLeaseFence(dag.dag_id)! } });
      appendDagNodeEvent({ dag, node: source, type: "node.waiting_human", payload: { gate_id: gate.gate_id, reason: invalidTargets ? "business_rework_targets_invalid" : "business_rework_limit" }, idempotencySuffix: gate.gate_id });
      continue;
    }
    const affected = new Set([...targetIds, returnNode.node_id]);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const node of dag.nodes) {
        if (!affected.has(node.node_id) && (node.depends_on.some((dependency) => affected.has(dependency))
          || dag.edges.some((edge) => edge.to_node_id === node.node_id && affected.has(edge.from_node_id)))) {
          affected.add(node.node_id);
          expanded = true;
        }
      }
    }
    const feedback = { source_node_id: source.node_id, round: round + 1, gate_id: source.metadata.gate_id || null,
      decision_context: structuredClone(output),
      result_id: source.metadata.completed_result_id || null, feedback: output.feedback || output.findings || output.issues || output.summary || null,
      human_feedback: source.kind === "human_gate" ? output.feedback || null
        : isPlainObject(sourceTask.context.review_feedback) ? sourceTask.context.review_feedback.human_feedback || null : null,
      target_node_ids: targetIds, return_to_node_id: returnNode.node_id };
    source.metadata = { ...source.metadata, rework_round: round + 1, rework_processed_trigger: trigger };
    invalidateDependencyResultBindingsForRevision(dag, affected);
    for (const gate of listAgentDagGates(dag.workspace_id, dag.dag_id).filter((item) => item.status === "pending" && affected.has(item.node_id))) {
      resolveAgentDagGate({ workspaceId: dag.workspace_id, gateId: gate.gate_id, approved: false,
        response: { decision: "stop", reason: "superseded_by_business_revision" }, resolvedBy: "agent-dag-scheduler" });
    }
    for (const node of dag.nodes.filter((candidate) => affected.has(candidate.node_id))) {
      const task = getAgentTask(dag.workspace_id, node.task_id);
      if (!task) continue;
      const previousResultId = node.metadata.completed_result_id || null;
      node.status = "queued";
      node.metadata = { ...node.metadata, next_execution_origin: "revision", completed_result_id: null, gate_id: null,
        human_input_session_id: null, human_input_resume_run_id: null, human_input_action_ids: null,
        workspace_runtime_resume_run_id: null,
        gate_response: null, gate_status: null, completion_attempts: 0, completion_resume_run_id: null,
        rework_gate_id: null, rework_gate_reason: null,
        controlled_loop: null,
        completion_limit_gate_id: null, loop_limit_gate_id: null, loop_decision_result_id: null,
        completion_runtime_consumed_seconds: 0, tool_budget_consumed_rounds: 0, tool_budget_resume_run_id: null,
        completion_no_progress_count: 0, completion_last_progress_key: null, transport_interruption_count: 0,
        failure_routed: false, block_routed: false, error_code: null,
        retry_not_before: null, review_verdict: null, skipped_reason: null, route_failure: false,
        rework_history: [...(Array.isArray(node.metadata.rework_history) ? node.metadata.rework_history : []),
          { ...feedback, previous_result_id: previousResultId, recorded_at: nowIso() }] };
      task.status = "queued";
      task.assigned_agent_run_id = null;
      task.context = { ...task.context, review_feedback: feedback, completion_feedback: null, controlled_loop_feedback: null };
      saveAgentTask(task, { recovery: true });
      assignAtPath(dag.state, `nodes.${node.node_id}`, {});
      assignAtPath(dag.state, `gates.${node.node_id}`, {});
      const defaults = isPlainObject(node.metadata.rework_state_defaults) ? node.metadata.rework_state_defaults : {};
      for (const mapping of node.state_output) {
        if (Object.hasOwn(defaults, mapping.target_path)) assignAtPath(dag.state, mapping.target_path, structuredClone(defaults[mapping.target_path]));
        else {
          const parts = pathParts(mapping.target_path);
          const parent = valueAtPath(dag.state, parts.slice(0, -1).join("."));
          if (isPlainObject(parent)) delete parent[parts.at(-1)!];
        }
      }
      appendDagNodeEvent({ dag, node, type: "node.rework.scheduled", payload: { ...feedback, previous_result_id: previousResultId }, idempotencySuffix: `${source.node_id}:${trigger}` });
    }
    dag.state_revision += 1;
  }
}

export function requeueRetryableFailures(host: AgentDagRunnerHost, dag: AgentDagRecord): boolean {
  let requeued = false;
  for (const node of dag.nodes.filter((candidate) => candidate.status === "failed" && requiresAgentExecution(candidate))) {
    const attempts = listAgentRuns(dag.workspace_id)
      .filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === node.node_id);
    const latest = attempts.at(-1) || null;
    const errorCode = latest?.error_code || String(node.metadata.error_code || "subagent_execution_failed");
    // Preflight failures never created an AgentRun. Retrying them cannot
    // consume the attempt counter, so an unchanged configuration could loop
    // forever. Resolve the input/configuration error before dispatching.
    if (!attempts.length) continue;
    if (attempts.length >= node.retry_policy.max_attempts || !isRetryableNodeFailure(errorCode)) continue;
    const backoffSeconds = Math.min(300, node.retry_policy.backoff_seconds * (2 ** Math.max(0, attempts.length - 1)));
    const retryAt = new Date(Date.now() + backoffSeconds * 1_000).toISOString();
    const task = getAgentTask(dag.workspace_id, node.task_id);
    node.status = "queued";
    node.metadata = {
      ...node.metadata,
      next_execution_origin: "retry",
      retry_attempts_completed: attempts.length,
      retry_next_attempt: attempts.length + 1,
      retry_reason: errorCode,
      retry_not_before: retryAt,
      retry_scheduled_at: nowIso(),
    };
    if (task) {
      task.status = "queued";
      task.assigned_agent_run_id = null;
      saveAgentTask(task, { recovery: true });
      appendAgentMessage({
        workspaceId: dag.workspace_id,
        dagId: dag.dag_id,
        taskId: task.task_id,
        messageType: "task.progress",
        correlationId: task.task_id,
        idempotencyKey: `task.auto-retry:${node.node_id}:${attempts.length + 1}`,
        payload: {
          state: "queued_for_automatic_retry",
          attempt: attempts.length + 1,
          max_attempts: node.retry_policy.max_attempts,
          retry_at: retryAt,
          error_code: errorCode,
        },
        artifactRefs: [],
      });
    }
    recordDagRetry(errorCode === "conversation_provider_timeout" ? "provider_timeout" : errorCode.includes("provider") ? "provider_network" : "other");
    requeued = true;
  }
  return requeued;
}

export function requeueRejectedReviews(host: AgentDagRunnerHost, dag: AgentDagRecord): boolean {
  let requeued = false;
  for (const reviewerNode of dag.nodes.filter((node) => node.role === "reviewer" && node.status === "blocked" && node.metadata.review_verdict === "rejected")) {
    if (reviewerNode.rework) continue;
    // Explicit graph routing always wins. The legacy automatic Reviewer
    // rework behavior is only a fallback when the DAG has no matching
    // rejected/rework/escalation branch.
    if (routeDecisionForSource(dag, reviewerNode)?.selected_edge_ids.length) continue;
    const reviewerTask = getAgentTask(dag.workspace_id, reviewerNode.task_id);
    const reviewedTasks = reviewedTaskIds(reviewerTask, dag, reviewerNode).flatMap((taskId) => {
      const reviewedTask = getAgentTask(dag.workspace_id, taskId);
      const reviewedNode = reviewedTask ? dag.nodes.find((node) => node.task_id === reviewedTask.task_id) || null : null;
      return reviewedTask && reviewedNode ? [{ task: reviewedTask, node: reviewedNode }] : [];
    });
    const humanRequested = reviewerNode.metadata.human_rework_requested === true;
    if (!reviewerTask || !reviewedTasks.length || !humanRequested && reviewedTasks.some(({ task }) => task.permission_ceiling.autonomy_mode === "review_first")) continue;
    const completedAttempts = Math.max(...reviewedTasks.map(({ node: reviewedNode }) =>
      listAgentRuns(dag.workspace_id).filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === reviewedNode.node_id).length
    ));
    const maxAutoReworkRounds = Math.max(0, Math.min(3, Number(reviewerNode.metadata.max_auto_rework_rounds ?? 0)));
    if (completedAttempts > maxAutoReworkRounds && !humanRequested) continue;
    const review = reviewerNode.metadata.review && typeof reviewerNode.metadata.review === "object"
      ? reviewerNode.metadata.review as AgentReviewerVerdict
      : null;
    const ancestorIds = new Set<string>();
    const pendingIds = reviewedTasks.map(({ node }) => node.node_id);
    while (pendingIds.length) {
      const nodeId = pendingIds.pop()!;
      if (ancestorIds.has(nodeId)) continue;
      ancestorIds.add(nodeId);
      const candidate = dag.nodes.find((node) => node.node_id === nodeId);
      if (candidate) pendingIds.push(...candidate.depends_on);
    }
    const reworkNodes = dag.nodes.filter((candidate) =>
      ancestorIds.has(candidate.node_id) &&
      requiresAgentExecution(candidate) &&
      candidate.role !== "reviewer",
    );
    const reworkTasks = reworkNodes.flatMap((candidate) => {
      const candidateTask = getAgentTask(dag.workspace_id, candidate.task_id);
      return candidateTask ? [{ node: candidate, task: candidateTask }] : [];
    });
    if (!reworkTasks.length || !humanRequested && reworkTasks.some(({ task: candidateTask }) => candidateTask.permission_ceiling.autonomy_mode === "review_first")) continue;
    const reviewFeedback = {
      issues: review?.issues || [],
      required_revisions: review?.required_revisions || [],
      reviewer_node_id: reviewerNode.node_id,
      previous_attempt: completedAttempts,
      rework_node_ids: reworkNodes.map((candidate) => candidate.node_id),
    };
    invalidateDependencyResultBindingsForRevision(dag, new Set(reworkNodes.map((candidate) => candidate.node_id)));
    for (const { node: candidate, task: candidateTask } of reworkTasks) {
      candidateTask.context = { ...candidateTask.context, review_feedback: reviewFeedback };
      candidateTask.status = "queued";
      candidateTask.assigned_agent_run_id = null;
      candidate.status = "queued";
      candidate.metadata = { ...candidate.metadata, next_execution_origin: "revision" };
      saveAgentTask(candidateTask, { recovery: true });
      appendAgentMessage({
        workspaceId: dag.workspace_id,
        dagId: dag.dag_id,
        taskId: candidateTask.task_id,
        messageType: "task.steer",
        correlationId: candidateTask.task_id,
        idempotencyKey: `review.rework:${reviewerNode.node_id}:${completedAttempts}:${candidate.node_id}`,
        payload: { reason: "reviewer_rejected", feedback: reviewFeedback },
        artifactRefs: [],
      });
    }
    reviewerTask.status = "queued";
    reviewerTask.assigned_agent_run_id = null;
    reviewerNode.status = "queued";
    reviewerNode.metadata = {
      ...reviewerNode.metadata,
      review_history: [
        ...(Array.isArray(reviewerNode.metadata.review_history) ? reviewerNode.metadata.review_history : []),
        { review: reviewerNode.metadata.review || null, recorded_at: nowIso() },
      ],
      review_verdict: "rework",
      auto_rework_round: completedAttempts,
      human_rework_requested: false,
    };
    saveAgentTask(reviewerTask, { recovery: true });
    requeued = true;
  }
  return requeued;
}

