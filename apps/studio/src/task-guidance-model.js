import { isGeneratedFileChangeSet, mergeArtifactWorkspaceItems, mergeWorkspaceChangeSetHistory } from "./workboard-files-model.js";
import { missionSpecContractOf, missionSpecOf } from "./mission-projection-model.js";
import { taskOutputKeys } from "./task-workspace-model.js";
import { hasPartialTaskDelivery, isTaskConversationAfterCompletedDag, taskDagStatus, userTaskStatus } from "./task-status-vocabulary.js";

const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "in_progress", "provisioning", "dispatching"]);
const TERMINAL_SUCCESS_STATUSES = new Set(["completed", "succeeded", "success"]);
const TERMINAL_FAILURE_STATUSES = new Set(["failed", "cancelled", "timed_out", "timeout"]);

function normalizedStatus(value, fallback = "idle") {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : fallback;
}

export function cleanupRescanRequest(detail) {
  const contract = detail?.task_checkpoint?.provider_state?.completion_contract;
  const actions = Array.isArray(detail?.conversation_actions) ? detail.conversation_actions : [];
  const failures = (contract?.failed_action_ids || []).map((actionId) => actions.find((action) => action.action_id === actionId));
  if (contract?.status !== "blocked" || !failures.length || !failures.every((action) =>
    action?.tool_name === "desktop_cleanup_execute" && action.executor === "desktop" && action.risk_level === "T3" && action.status === "failed" &&
    ["desktop_cleanup_denied", "cleanup_plan_expired", "cleanup_plan_missing", "cleanup_plan_interrupted", "cleanup_plan_busy", "desktop_capability_timeout", "desktop_cleanup_action_invalid", "tool_execution_failed"].includes(action.error_code))) return null;
  if (actions.some((action) => action.tool_name === "desktop_cleanup_execute" && ["running", "pending_approval"].includes(action.status))) return null;
  const planId = failures.at(-1)?.arguments?.plan_id;
  const scan = [...actions].reverse().find((action) => action.tool_name === "desktop_cleanup_scan" &&
    action.status === "succeeded" && action.result?.desktop_attested === true && action.result.plan_id === planId);
  if (!scan) return null;
  return `请重新扫描 Windows 清理候选。调用 desktop_cleanup_scan，沿用上次扫描参数 ${JSON.stringify(scan.arguments || {})}。旧的确认已失效，这次仅扫描并展示新计划，不调用 desktop_cleanup_execute，不删除任何文件；等我明确选择后再弹出原生确认。`;
}

function latestTransitionFailure(messages) {
  const items = Array.isArray(messages) ? messages : [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const content = items[index]?.content;
    if (content && typeof content === "object" && content.failed_transition) {
      return {
        transition: String(content.failed_transition),
        code: typeof content.error_code === "string" ? content.error_code : null,
      };
    }
  }
  return null;
}

function resultCount(detail) {
  const outputs = Array.isArray(detail?.mission_snapshot?.outputs) ? detail.mission_snapshot.outputs : [];
  const returnedOutputs = outputs
    .filter((item) => item?.status === "returned" || item?.status === "completed")
    .map((item) => ({ title: item.title || item.name || item.key || "", artifactId: item.latestGeneratedArtifactId || "" }));
  const artifacts = (Array.isArray(detail?.artifacts) ? detail.artifacts : [])
    .map((item) => ({ title: item.name || item.kind || item.artifact_id || "", artifactId: item.artifact_id || "" }));
  const agentDagArtifacts = Array.isArray(detail?.agent_dag_artifacts) ? detail.agent_dag_artifacts : [];
  const workspaceChanges = mergeWorkspaceChangeSetHistory(
    detail?.workspace_change_sets,
    detail?.workspace_change_set,
    detail?.workspace_files,
  ).map(({ change, changeSet }) => ({
    title: change.relative_path,
    relativePath: change.relative_path,
    origin: changeSet.origin || "runtime",
    changeSetId: changeSet.change_set_id,
  }));
  const artifactResults = returnedOutputs.length ? returnedOutputs : artifacts;
  const sandboxFiles = (detail?.workspace_sandbox_files || []).map((file) => ({ title: file.relative_path, relativePath: file.relative_path }));
  const sandboxPaths = new Set(sandboxFiles.map((file) => file.relativePath));
  const primary = mergeArtifactWorkspaceItems(artifactResults, workspaceChanges.filter((file) => !sandboxPaths.has(file.relativePath)), detail).concat(sandboxFiles);
  const primaryKeys = new Set(primary.flatMap(taskOutputKeys));
  return primary.length + agentDagArtifacts.filter((artifact) => !taskOutputKeys(artifact).some((key) => primaryKeys.has(key))).length;
}

function routeIsStale(detail) {
  const missionSpec = missionSpecOf(detail);
  return Boolean(
    missionSpec?.route?.stale ||
      detail?.session?.metadata?.route_stale,
  );
}

function buildSignals(runStatus, decisionCount, results) {
  return [
    {
      label: "Progress",
      value: runStatus === "idle" ? "Ready" : runStatus.replaceAll("_", " "),
      tone: ACTIVE_RUN_STATUSES.has(runStatus)
        ? "info"
        : TERMINAL_SUCCESS_STATUSES.has(runStatus)
          ? "success"
          : TERMINAL_FAILURE_STATUSES.has(runStatus)
            ? "danger"
            : "neutral",
    },
    {
      label: "Decisions",
      value: decisionCount ? String(decisionCount) : "None",
      tone: decisionCount ? "warn" : "success",
    },
    {
      label: "Results",
      value: results ? String(results) : "Pending",
      tone: results ? "success" : "neutral",
    },
  ];
}

function executionNodes(detail) {
  if (Array.isArray(detail?.runtime_graph?.nodes) && detail.runtime_graph.nodes.length) {
    return detail.runtime_graph.nodes;
  }
  return Array.isArray(detail?.agent_delegations) ? detail.agent_delegations : [];
}

function effectiveExecutionStatus(detail, fallbackStatus) {
  const dagStatus = taskDagStatus(detail);
  if (dagStatus === "paused" || ACTIVE_RUN_STATUSES.has(dagStatus)) return dagStatus;
  const nodes = executionNodes(detail);
  if (!nodes.length) return fallbackStatus;
  const statuses = nodes.map((node) => normalizedStatus(node?.status, "queued"));
  if (statuses.some((status) => ACTIVE_RUN_STATUSES.has(status))) return "running";
  if (statuses.some((status) => TERMINAL_FAILURE_STATUSES.has(status))) return "failed";
  if (statuses.some((status) => status === "waiting_human" || status === "blocked")) return "waiting_human";
  if (statuses.some((status) => status === "paused")) return "paused";
  if (statuses.every((status) => TERMINAL_SUCCESS_STATUSES.has(status))) return "completed";
  return fallbackStatus;
}

function hasPendingCurrentStepGate(detail) {
  const dagId = String(detail?.agent_dag?.dag_id || "");
  return Boolean(dagId) && (Array.isArray(detail?.agent_dag_gates) ? detail.agent_dag_gates : []).some((gate) =>
    gate?.status === "pending" && String(gate.dag_id || "") === dagId && gate.category !== "dispatch_receipt");
}

function isPlanningContractFailure(checkpoint) {
  return checkpoint?.status === "failed" && [
    "conversation_required_tool_unsatisfied",
    "conversation_required_tool_not_allowed",
    "conversation_dag_proposal_required",
  ].includes(String(checkpoint.last_error_code || "").toLowerCase());
}

export function hasPendingDispatchReceiptGate(detail) {
  const dag = detail?.agent_dag;
  if (normalizedStatus(dag?.status, "") !== "waiting_human") return false;
  const dagId = dag?.dag_id;
  return (Array.isArray(detail?.agent_dag_gates) ? detail.agent_dag_gates : []).some((gate) =>
    normalizedStatus(gate?.status, "") === "pending" &&
    gate?.category === "dispatch_receipt" &&
    (!gate?.dag_id || gate.dag_id === dagId),
  );
}

function rejectedReviewer(detail) {
  const nodes = Array.isArray(detail?.agent_dag?.nodes) ? detail.agent_dag.nodes : [];
  return nodes.find((node) =>
    node?.role === "reviewer" &&
    node?.status === "blocked" &&
    node?.metadata?.review_verdict === "rejected",
  ) || null;
}

function reviewerRejectionDetail(node) {
  const review = node?.metadata?.review && typeof node.metadata.review === "object"
    ? node.metadata.review
    : null;
  const revisions = Array.isArray(review?.required_revisions)
    ? review.required_revisions.filter((item) => typeof item === "string" && item.trim())
    : [];
  const issues = Array.isArray(review?.issues)
    ? review.issues.filter((item) => typeof item === "string" && item.trim())
    : [];
  const reason = revisions[0] || issues[0] || "The independent review found evidence or quality issues that must be corrected.";
  const remaining = Math.max(0, revisions.length + issues.length - 1);
  return remaining ? `${reason} ${remaining} more review item${remaining === 1 ? "" : "s"} will be passed into the retry.` : reason;
}

function currentDagAcceptancePending(detail) {
  const dag = detail?.agent_dag;
  if (normalizedStatus(dag?.status, "") !== "completed" || isTaskConversationAfterCompletedDag(detail)) return null;
  const contract = missionSpecContractOf(detail)?.executionContract;
  if (normalizedStatus(contract?.status, "") !== "awaiting_acceptance") return null;
  const dagId = String(dag?.dag_id || "");
  const pending = (Array.isArray(detail?.agent_delegations) ? detail.agent_delegations : [])
    .filter((delegation) =>
      (!dagId || !delegation?.dag_id || String(delegation.dag_id) === dagId) &&
      normalizedStatus(delegation?.status, "") === "completed" &&
      !["verified", "accepted", "satisfied"].includes(normalizedStatus(delegation?.acceptance_result?.status, "pending")),
    );
  return { count: pending.length, names: pending.map((delegation) => delegation.agent_name || delegation.objective || delegation.node_id).filter(Boolean) };
}

function deriveTaskGuidanceBase(detail, options = {}) {
  const session = detail?.session || null;
  if (!session) {
    return {
      phase: "intake",
      tone: "neutral",
      statusLabel: "New task",
      title: "What do you want to get done?",
      detail: "Describe the outcome. My Mate will choose the workflow, model, and agents.",
      primaryAction: null,
      primaryLabel: null,
      signals: [],
    };
  }

  const approvals = Array.isArray(detail?.pending_approvals) ? detail.pending_approvals : [];
  const humanInputs = Array.isArray(detail?.pending_human_inputs) ? detail.pending_human_inputs : [];
  const pendingWorkspaceChangeSet = detail?.workspace_change_set?.status === "pending";
  const pendingGeneratedFiles = pendingWorkspaceChangeSet && isGeneratedFileChangeSet(detail.workspace_change_set);
  const decisionCount = approvals.length + humanInputs.length + (pendingWorkspaceChangeSet ? 1 : 0);
  const reportedRunStatus = normalizedStatus(
    detail?.latest_run?.status ||
      detail?.workspace_state?.run_status ||
      session?.workspace_state?.run_status,
  );
  const conversationAfterCompletedDag = isTaskConversationAfterCompletedDag(detail);
  const runStatus = conversationAfterCompletedDag
    ? normalizedStatus(detail.task_checkpoint.status)
    : effectiveExecutionStatus(detail, reportedRunStatus);
  const sessionStatus = normalizedStatus(session?.status, "draft");
  const activeDag = ACTIVE_RUN_STATUSES.has(taskDagStatus(detail));
  const results = resultCount(detail);
  const transitionFailure = latestTransitionFailure(detail?.messages);
  const signals = buildSignals(runStatus, decisionCount, results);
  const repair = options.repair || null;
  const quality = options.quality || null;
  const autonomyMode = options.autonomyMode || "assisted";
  const orchestrationDecision = session?.metadata?.orchestration_decision || null;
  const checkpointContract = detail?.task_checkpoint?.provider_state?.completion_contract || null;
  const checkpointStatus = normalizedStatus(detail?.task_checkpoint?.status, "");
  const checkpointFailed = checkpointStatus === "failed" || checkpointStatus === "error";
  const hasActiveTurn = options.activeConversation === true || ACTIVE_RUN_STATUSES.has(runStatus) ||
    (!conversationAfterCompletedDag && ACTIVE_RUN_STATUSES.has(sessionStatus));
  const pendingDispatchReceipt = hasPendingDispatchReceiptGate(detail);
  const acceptancePending = currentDagAcceptancePending(detail);
  const directSteps = Array.isArray(detail?.task_guide) ? detail.task_guide : [];
  const directCheckpointCompleted =
    normalizedStatus(detail?.task_checkpoint?.status) === "completed" &&
    normalizedStatus(checkpointContract?.status) === "satisfied" &&
    orchestrationDecision?.mode === "direct" &&
    orchestrationDecision?.requires_dag === false &&
    !detail?.agent_dag &&
    !detail?.workspace_state?.latest_proposal_id &&
    reportedRunStatus === "idle" &&
    directSteps.length > 0 &&
    directSteps.every((step) => ["completed", "skipped"].includes(normalizedStatus(step?.status)));

  if (taskDagStatus(detail) === "paused") {
    return {
      phase: "paused", tone: "warn", statusLabel: "Paused",
      title: "Execution is paused",
      detail: detail?.agent_dag?.blocking_reason?.message || "Completed Agent results are saved. Review the current workflow before resuming Agents.",
      primaryAction: "view-task-progress", primaryLabel: "Review pause",
      signals: signals.map((signal, index) => index === 0 ? { ...signal, value: "Paused", tone: "warn" } : signal),
    };
  }

  if (taskDagStatus(detail) === "waiting_human" && !hasPendingCurrentStepGate(detail) && detail?.agent_dag?.blocking_reason?.code === "budget_exhausted") {
    return {
      phase: "decision", tone: "warn", statusLabel: "Waiting for you",
      title: "Workflow budget reached",
      detail: detail.agent_dag.blocking_reason.message || "The workflow exhausted its budget. Completed Agent results are saved.",
      primaryAction: "view-task-progress", primaryLabel: "Review budget",
      decisionKind: "budget_limit", signals,
    };
  }

  if (pendingDispatchReceipt) {
    return {
      phase: "decision",
      tone: "warn",
      statusLabel: "Waiting for you",
      title: "Review the interrupted attempt",
      detail: "The previous attempt has no verifiable result. Abandon it to let My Mate try to resume the workflow.",
      primaryAction: "review-task-receipt",
      primaryLabel: "Review recovery",
      decisionKind: "dispatch_receipt",
      signals: signals.map((signal, index) =>
        index === 0
          ? { ...signal, value: "Needs your decision", tone: "warn" }
          : index === 1
            ? { ...signal, value: String(Math.max(1, decisionCount)), tone: "warn" }
            : signal,
      ),
    };
  }

  if (acceptancePending) {
    const pendingDescription = acceptancePending.count
      ? `${acceptancePending.count} Agent result${acceptancePending.count === 1 ? "" : "s"} still need verification`
      : "The completed workflow still needs verification";
    return {
      phase: "verification",
      tone: "warn",
      statusLabel: "Verification required",
      title: pendingDescription,
      detail: "The current workflow completed. Inspect its evidence and verify the outstanding Agent results before accepting the task.",
      primaryAction: "view-task-progress",
      primaryLabel: "Inspect verification",
      signals: signals.map((signal, index) => index === 0
        ? { ...signal, value: "Completed", tone: "success" }
        : signal),
    };
  }

  // A parent reply can fail while its independently dispatched DAG continues.
  // A current step's persisted gate is more actionable than that older failure
  // or a queued downstream node (which does not mean work is still running).
  if (normalizedStatus(detail?.agent_dag?.status, "") === "waiting_human" && hasPendingCurrentStepGate(detail)) {
    return {
      phase: "decision", tone: "warn", statusLabel: "Waiting for you",
      title: "A workflow step needs your decision",
      detail: detail.agent_dag_gates.find((gate) => gate.status === "pending" && gate.dag_id === detail.agent_dag.dag_id && gate.category !== "dispatch_receipt")?.prompt ||
        detail.agent_dag.blocking_reason?.message || "Review the stopped workflow step to continue. Completed Agent results are saved.",
      primaryAction: "review-task-gate", primaryLabel: "Review decision",
      decisionKind: "runtime_decision", signals,
    };
  }

  // Compatibility projection for historical checkpoints written before
  // planning-contract failures became a human decision boundary.
  if (isPlanningContractFailure(detail?.task_checkpoint) && !hasActiveTurn) {
    return {
      phase: "decision",
      tone: "warn",
      statusLabel: "Needs your decision",
      title: "Workflow planning needs your decision",
      detail: detail.task_checkpoint.next_action ||
        detail.task_checkpoint.detail ||
        "The selected model did not create the required reviewable workflow plan. Review the blocker, then retry or switch models.",
      primaryAction: "review-task-conversation",
      primaryLabel: "Review blocker",
      decisionKind: "planning_contract",
      signals: signals.map((signal, index) => index === 0
        ? { ...signal, value: "Needs your decision", tone: "warn" }
        : signal),
    };
  }

  // A failed checkpoint is the durable terminal outcome of the current turn.
  // Current dispatch and acceptance boundaries above are newer than it.
  if (checkpointFailed && !hasActiveTurn) {
    const retryableDag = Boolean(detail?.agent_dag?.dag_id) &&
      detail?.agent_dag_retry?.retryable === true &&
      (!detail.agent_dag_retry?.dag_id || detail.agent_dag_retry.dag_id === detail?.agent_dag?.dag_id);
    return {
      phase: "recovery",
      tone: "danger",
      statusLabel: "Failed",
      title: "The task stopped before completion",
      detail: detail?.task_checkpoint?.detail ||
        detail?.task_checkpoint?.next_action ||
        "The selected model or provider could not finish this task after the allowed retries. Review the saved state before retrying.",
      primaryAction: retryableDag ? "retry-task-agent-dag" : "review-task-recovery",
      primaryLabel: retryableDag ? "Retry workflow" : "Review failure",
      signals,
    };
  }

  if (checkpointStatus === "resumable" && (!detail?.agent_dag || conversationAfterCompletedDag) && !decisionCount &&
    !hasActiveTurn && !TERMINAL_SUCCESS_STATUSES.has(runStatus) &&
    (conversationAfterCompletedDag || !TERMINAL_SUCCESS_STATUSES.has(sessionStatus)) && !TERMINAL_FAILURE_STATUSES.has(runStatus) &&
    !TERMINAL_FAILURE_STATUSES.has(sessionStatus)) {
    const timedOut = detail.task_checkpoint.last_error_code === "conversation_provider_timeout";
    return {
      phase: "paused", tone: "warn", statusLabel: "Paused",
      title: timedOut ? "Model response timed out" : "Task paused and saved",
      detail: detail.task_checkpoint.next_action || "Continue from the saved task state. Completed work is preserved.",
      primaryAction: "resume-task-checkpoint",
      primaryLabel: timedOut ? "Retry now" : "Continue",
      signals,
    };
  }

  // Durable terminal execution state is authoritative. Stale decision cards
  // from an earlier Proposal or Gate must not make a failed DAG look as if it
  // is still awaiting confirmation.
  if (TERMINAL_FAILURE_STATUSES.has(runStatus) || (!activeDag && TERMINAL_FAILURE_STATUSES.has(sessionStatus))) {
    const retryableDag = detail?.agent_dag_retry?.retryable === true;
    return {
      phase: "recovery",
      tone: "danger",
      statusLabel: "Needs recovery",
      title: repair?.title || "The task stopped before completion",
      detail: repair?.detail || detail?.agent_dag_retry?.reason || "Failure evidence and available recovery actions are preserved. Review the failure before retrying or changing the task.",
      primaryAction: repair?.action || (retryableDag ? "retry-task-agent-dag" : "review-task-recovery"),
      primaryLabel: repair?.actionLabel || (retryableDag ? "Retry workflow" : "Review recovery"),
      signals,
    };
  }

  const rejectedReview = rejectedReviewer(detail);
  if (
    !decisionCount &&
    rejectedReview &&
    (runStatus === "waiting_human" || normalizedStatus(detail?.agent_dag?.status) === "waiting_human")
  ) {
    const retryPlan = detail?.agent_dag_retry || null;
    if (retryPlan?.retryable === false) {
      return {
        phase: "recovery",
        tone: "danger",
        statusLabel: "Revision blocked",
        title: "The Reviewer needs new material",
        detail: retryPlan.reason || reviewerRejectionDetail(rejectedReview),
        primaryAction: "review-task-recovery",
        primaryLabel: "Review blocker",
        signals,
      };
    }
    return {
      phase: "recovery",
      tone: "danger",
      statusLabel: "Revision requested",
      title: "The Reviewer requested changes",
      detail: reviewerRejectionDetail(rejectedReview),
      primaryAction: "retry-task-agent-dag",
      primaryLabel: "Revise and retry",
      signals,
    };
  }

  if (pendingWorkspaceChangeSet) {
    const changeCount = detail.workspace_change_set?.changes?.length || 0;
    // The sandbox keeps the Task's changes and My Mate can keep working on
    // them; applying is the user's step whenever they are ready (docs/146 U-24).
    return {
      phase: "decision",
      tone: "info",
      statusKey: "changes_ready",
      statusLabel: "Changes ready to apply",
      title: changeCount
        ? `${changeCount} file${changeCount === 1 ? " is" : "s are"} ready${pendingGeneratedFiles ? " to preview" : " to apply"}`
        : "Changes are ready to apply",
      detail: pendingGeneratedFiles
        ? "Preview the generated files, then save them to your workspace when ready."
        : "The changes stay in the sandbox. Keep asking My Mate for more; each reply adds to the same review. Apply them to your Workspace once you are happy with the result.",
      primaryAction: pendingGeneratedFiles ? "review-task-results" : "review-task-workspace-change",
      primaryLabel: pendingGeneratedFiles ? "Preview files" : "Review changes",
      decisionKind: "delivery_review",
      signals,
    };
  }

  const proposalNeedsConfirmation = detail?.workspace_state?.needs_confirmation === true ||
    (
      normalizedStatus(detail?.workspace_state?.stage) === "confirm" &&
      normalizedStatus(detail?.workspace_state?.next_recommended_action) === "confirm"
    );
  if (proposalNeedsConfirmation) {
    return {
      phase: "decision",
      tone: "warn",
      statusLabel: "Waiting for your decision",
      title: "Execution plan needs your review",
      detail:
        "Check the steps and who does them, then approve to start.",
      primaryAction: "review-task-plan",
      primaryLabel: "Review plan",
      decisionKind: "plan_review",
      signals,
    };
  }

  if (!detail.agent_dag && !detail.latest_run && !detail.workspace_state?.latest_proposal_id && !decisionCount) {
    const cleanupPending = detail.conversation_actions?.find((action) => action.tool_name === "desktop_cleanup_execute" && action.status === "pending_approval");
    if (cleanupPending) return {
      phase: "decision", tone: "warn", statusLabel: "Waiting for you",
      title: "Review the Desktop cleanup confirmation",
      detail: "Choose Delete inspected files or Cancel in the native Desktop window. This page cannot approve deletion. Expired confirmation requests are cancelled automatically.",
      primaryAction: "focus-cleanup-confirmation", primaryLabel: "Show confirmation",
      decisionKind: "cleanup_confirmation", signals,
    };
    if (!hasActiveTurn && checkpointStatus === "waiting_human" && cleanupRescanRequest(detail)) return {
      phase: "decision", tone: "warn", statusLabel: "Waiting for you",
      title: "Cleanup needs a new review",
      detail: "The previous cleanup request is no longer awaiting approval. Prepare a read-only rescan, then send it to review a new plan. Deletion still requires a new native confirmation.",
      primaryAction: "prepare-cleanup-rescan", primaryLabel: "Rescan cleanup",
      decisionKind: "cleanup_recovery", signals,
    };
  }

  if (!activeDag && !decisionCount && checkpointStatus === "waiting_human" && normalizedStatus(checkpointContract?.status, "") === "blocked") {
    return {
      phase: "decision",
      tone: "warn",
      statusLabel: "Waiting for you",
      title: "The task is blocked",
      detail: checkpointContract.reason || detail.task_checkpoint.detail || "Review the task blocker before continuing.",
      primaryAction: "review-task-conversation",
      primaryLabel: "Review blocker",
      signals: signals.map((signal, index) => index === 0 ? { ...signal, value: "Blocked", tone: "warn" } : signal),
    };
  }

  if (!activeDag && !hasActiveTurn && !decisionCount && checkpointStatus === "waiting_human" &&
    detail.task_checkpoint.reason === "waiting_approval" && session.metadata?.latest_orchestrator_intent === "desktop_authorization_required") {
    return {
      phase: "decision", tone: "warn", statusLabel: "Waiting for you",
      title: "Desktop authorization required",
      detail: detail.task_checkpoint.next_action || detail.task_checkpoint.last_error_message || "Open this Task in My Mate Desktop, review its authorization, then explicitly retry. No action was executed.",
      primaryAction: "review-task-conversation", primaryLabel: "Review blocker",
      decisionKind: "desktop_authorization", signals,
    };
  }

  if (
    decisionCount ||
    runStatus === "waiting_human" ||
    (!activeDag && !conversationAfterCompletedDag && ["blocked", "waiting_human", "waiting_input", "awaiting_approval"].includes(sessionStatus))
  ) {
    return {
      phase: "decision",
      tone: "warn",
      statusLabel: "Awaiting confirmation",
      title: decisionCount > 1 ? `${decisionCount} decisions need you` : "One decision needs you",
      detail: "My Mate paused the affected work until you decide.",
      // A workflow step's own gate is answered on that step, not in the Inbox.
      primaryAction: pendingGeneratedFiles
        ? "review-task-generated-files"
        : hasPendingCurrentStepGate(detail) ? "review-task-gate" : "open-task-inbox",
      primaryLabel: pendingGeneratedFiles ? "Review & save" : "Review decision",
      decisionKind: "runtime_decision",
      signals,
    };
  }

  // A completed conversation turn whose reply asks the user something is not a
  // finished Task: the next move is the user's answer (docs/146 U-01).
  if (
    !hasActiveTurn &&
    checkpointContract?.awaiting_user_reply === true &&
    normalizedStatus(checkpointContract?.status, "") === "satisfied" &&
    !detail?.agent_dag && !pendingWorkspaceChangeSet && !results
  ) {
    return {
      phase: "clarify",
      statusKey: "waiting_reply",
      tone: "warn",
      statusLabel: "Waiting for your reply",
      title: "My Mate asked you a question",
      detail: "Answer in the conversation below and My Mate will continue.",
      primaryAction: "review-task-conversation",
      primaryLabel: "Reply",
      signals,
    };
  }

  if (!hasActiveTurn && (TERMINAL_SUCCESS_STATUSES.has(runStatus) || TERMINAL_SUCCESS_STATUSES.has(sessionStatus) || directCheckpointCompleted)) {
    if (!conversationAfterCompletedDag && hasPartialTaskDelivery(detail)) {
      const paths = detail.agent_dag_partial_repair?.paths || [];
      return {
        phase: "result", statusKey: "partial_delivery", title: "Partial delivery",
        detail: paths.length ? `Add the missing files to the workspace: ${paths.join(", ")}` : "The delivered result includes documented gaps.",
        primaryAction: "review-task-conversation", primaryLabel: "View partial result", signals,
      };
    }
    const qualityCheckAvailable = Boolean(detail?.selected_run_id || detail?.latest_run?.run_id);
    const qualityNeedsCheck = quality?.state === "unchecked" && qualityCheckAvailable;
    const reviewConversationResult = quality?.state === "unchecked" && !qualityCheckAvailable && !results;
    const qualityNeedsReview = quality?.state === "review" || quality?.state === "partial";
    const qualityExplicitlyTrusted = quality?.state === "trusted";
    // Execution completion is the task state. Quality evidence controls the
    // follow-up action, but an unchecked optional check must not make a
    // delivered task look unfinished.
    const qualityTrusted = !qualityNeedsReview;
    return {
      phase: qualityTrusted ? "result" : "verification",
      tone: qualityNeedsReview ? "warn" : qualityTrusted ? "success" : "info",
      statusLabel: qualityNeedsReview ? "Review needed" : "Completed",
      title: qualityTrusted
        ? results ? `${results}${qualityExplicitlyTrusted ? " trusted" : ""} result${results === 1 ? " is" : "s are"} ready` : "The task is done"
        : qualityNeedsReview
          ? results ? `Review ${results} result${results === 1 ? "" : "s"}` : "Review the execution evidence"
          : results ? `${results} result${results === 1 ? " is" : "s are"} ready` : "The task is complete",
      detail: qualityNeedsReview
        ? "Quality evidence needs review before the result can be trusted. Returned deliverables and technical history remain available below."
        : qualityNeedsCheck
          ? "Execution completed and the results are ready. A quality check is available, but it does not block delivery."
          : results
            ? "Execution completed and the returned deliverables are ready. Quality and technical history remain available below."
            : "Execution completed. The final evidence is ready to inspect.",
      primaryAction: qualityNeedsCheck
        ? "check-task-quality"
        : qualityNeedsReview
          ? "review-task-evidence"
          : reviewConversationResult
            ? "review-task-conversation"
          : results
            ? "review-task-results"
            : "review-task-evidence",
      primaryLabel: qualityNeedsCheck
        ? "Check quality"
        : qualityNeedsReview
          ? "Review quality"
          : reviewConversationResult
            ? "Review response"
          : results
            ? "Review results"
            : "Review evidence",
      actionTone: qualityNeedsCheck ? "secondary" : "primary",
      signals,
    };
  }

  if (hasActiveTurn) {
    return {
      phase: "running",
      tone: "info",
      statusLabel: "In progress",
      title: "My Mate is working on it",
      detail:
        detail?.workspace_state?.latest_run_summary ||
        detail?.workspace_state?.next_recommended_detail ||
        "Execution is being supervised. My Mate will interrupt only for a material decision or exception.",
      primaryAction: "view-task-progress",
      primaryLabel: "View progress",
      signals,
    };
  }

  if (runStatus === "paused") {
    return {
      phase: "paused",
      tone: "warn",
      statusLabel: "Paused",
      title: "Execution is paused",
      detail: "Review the current run state and resume only when the reason for pausing has been addressed.",
      primaryAction: "view-task-progress",
      primaryLabel: "Review pause",
      signals,
    };
  }

  if (routeIsStale(detail)) {
    return {
      phase: "prepare",
      tone: "warn",
      statusLabel: "Update needed",
      title: repair?.title || "The task changed after its plan was prepared",
      detail: repair?.detail || "My Mate can refresh the recommended route using the latest task brief without exposing planner internals.",
      primaryAction: repair?.action || "refresh-task-plan",
      primaryLabel: repair?.actionLabel || "Update plan",
      signals,
    };
  }

  if (transitionFailure) {
    return {
      phase: "prepare",
      tone: "warn",
      statusLabel: "Needs attention",
      title: repair?.title || "My Mate could not advance the task",
      detail: repair?.detail || (transitionFailure.code
        ? `The last ${transitionFailure.transition} step stopped with ${transitionFailure.code.replaceAll("_", " ")}. Review the conversation before trying again.`
        : `The last ${transitionFailure.transition} step did not complete. Review the conversation before trying again.`),
      primaryAction: repair?.action || "review-task-conversation",
      primaryLabel: repair?.actionLabel || "Review details",
      signals,
    };
  }

  if (repair) {
    return {
      phase: "prepare",
      tone: "warn",
      statusLabel: "Setup needed",
      title: repair.title,
      detail: repair.detail,
      primaryAction: repair.action,
      primaryLabel: repair.actionLabel,
      signals,
    };
  }

  const proposalReadyToLaunch = options.proposalStatus === "confirmed" &&
    ["draft", "ready"].includes(normalizedStatus(detail?.agent_dag?.status));
  if (proposalReadyToLaunch) {
    return {
      phase: "ready",
      tone: "success",
      statusLabel: "Ready",
      title: "The approved workflow is ready to start",
      detail: "The execution plan is confirmed. Start the workflow when you are ready.",
      primaryAction: "launch-proposal-run",
      primaryLabel: "Start workflow",
      signals,
    };
  }

  if (detail?.workspace_state?.stage === "understand") {
    return {
      phase: "clarify",
      tone: "info",
      statusLabel: "Clarifying",
      title: "Continue the conversation with My Mate",
      detail: "Answer the open questions in the conversation so My Mate can continue.",
      primaryAction: "review-task-conversation",
      primaryLabel: "Continue conversation",
      signals: signals.map((signal, index) =>
        index === 0 ? { ...signal, value: "Clarifying", tone: "info" } : signal,
      ),
    };
  }

  if (autonomyMode === "review_first") {
    return {
      phase: "ready",
      tone: "info",
      statusLabel: "Ready to review",
      title: "The recommendation is ready",
      detail: "Review the proposed plan before allowing execution to start.",
      primaryAction: "review-task-plan",
      primaryLabel: "Review plan",
      signals,
    };
  }

  return {
    phase: "ready",
    tone: "success",
    statusLabel: "Ready",
    title: autonomyMode === "autopilot" ? "Autopilot is ready" : "The task is ready to start",
    detail: autonomyMode === "autopilot"
      ? "My Mate will start routine work automatically after strict validation and will stop for policy boundaries or decisions."
      : "My Mate has enough context to choose the route and agents. Starting work uses the current task brief and verified model setup.",
    primaryAction: "start-task-work",
    primaryLabel: "Start work",
    signals,
  };
}

const TASK_LIFECYCLE = [
  { id: "understand", label: "Understand" },
  { id: "plan", label: "Plan" },
  { id: "confirm", label: "Confirm" },
  { id: "run", label: "Run" },
  { id: "review", label: "Review" },
  { id: "done", label: "Done" },
];

function lifecycleIndex(guidance, quality) {
  if (guidance.phase === "intake" || guidance.phase === "clarify") return 0;
  if (guidance.phase === "prepare") return 1;
  if (guidance.decisionKind === "dispatch_receipt") return 3;
  if (guidance.phase === "decision" || (guidance.phase === "ready" && guidance.primaryAction === "review-task-plan")) return 2;
  if (["running", "paused", "recovery"].includes(guidance.phase)) return 3;
  if (guidance.phase === "verification") return 4;
  if (guidance.phase === "result") return quality?.state === "review" || quality?.state === "partial" ? 4 : 5;
  return 1;
}

function executionProgress(detail) {
  const nodes = executionNodes(detail);
  if (!nodes.length) return null;
  const completed = nodes.filter((node) => TERMINAL_SUCCESS_STATUSES.has(normalizedStatus(node.status))).length;
  const active = nodes.find((node) => ACTIVE_RUN_STATUSES.has(normalizedStatus(node.status)));
  return {
    label: `${completed}/${nodes.length} steps`,
    active: active?.title || active?.name || active?.label || active?.node_id || null,
  };
}

// Legacy branch labels, kept only to map each branch to the shared vocabulary.
const LEGACY_LABEL_KEYS = new Map([
  ["New task", "new"], ["Ready", "ready"], ["In progress", "in_progress"], ["Clarifying", "waiting_reply"],
  ["Waiting for your reply", "waiting_reply"], ["Paused", "paused"], ["Completed", "completed"],
  ["Failed", "failed"], ["Needs recovery", "failed"],
]);

function canonicalStatus(guidance, detail) {
  const key = guidance.statusKey || LEGACY_LABEL_KEYS.get(guidance.statusLabel) || "needs_decision";
  const status = userTaskStatus(key, detail);
  return { statusKey: status.key, statusLabel: status.label, tone: status.tone };
}

export function deriveTaskGuidance(detail, options = {}) {
  const guidance = deriveTaskGuidanceBase(detail, options);
  const index = lifecycleIndex(guidance, options.quality);
  const progress = executionProgress(detail);
  const conversationOnly = Boolean(detail?.session) && !detail?.agent_dag && !detail?.latest_run &&
    !detail?.workspace_state?.latest_proposal_id && !detail?.workspace_change_set &&
    resultCount(detail) === 0;
  return {
    ...guidance,
    ...canonicalStatus(guidance, detail),
    // The reply and composer already carry ordinary conversation; keep the
    // page-level intervention surface for actual work and decisions.
    hidden: conversationOnly && ["clarify", "result"].includes(guidance.phase),
    stage: { ...TASK_LIFECYCLE[index], index, total: TASK_LIFECYCLE.length, steps: TASK_LIFECYCLE },
    reason: guidance.detail,
    progressLabel: progress?.label || guidance.signals?.[0]?.value || null,
    activeWorkLabel: progress?.active || null,
  };
}

/**
 * Where "Review blocker" should land inside the conversation. Pure: takes the
 * projected turns (oldest first, live turn last) and returns the latest turn
 * with an unresolved failed step plus the step disclosure keys to open.
 * Returns null when no failed tool step exists (caller falls back to the
 * completion notice, then to plain scrolling).
 */
export function selectConversationBlockerTarget(turns, options = {}) {
  const list = Array.isArray(turns) ? turns : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const turn = list[index];
    if (!turn?.key || !Array.isArray(turn.steps)) continue;
    const stepKeys = [];
    for (const step of turn.steps) {
      const children = step?.merged?.steps || [];
      const failedChildren = children.filter((child) => child.failed && !child.resolved);
      if (failedChildren.length) {
        if (step.key) stepKeys.push(step.key);
        stepKeys.push(...failedChildren.map((child) => child.key).filter(Boolean));
      } else if (step?.failed && !step.resolved && step.key) {
        stepKeys.push(step.key);
      }
    }
    if (stepKeys.length) return { type: "failed-turn", turnKey: turn.key, stepKeys };
  }
  return options.notice ? { type: "notice" } : null;
}

export function taskGuidanceDirective(action) {
  if (action === "start-task-work") return "Run this task now using the recommended route.";
  if (action === "refresh-task-plan") return "Revise the plan to reflect the latest task brief.";
  return null;
}
