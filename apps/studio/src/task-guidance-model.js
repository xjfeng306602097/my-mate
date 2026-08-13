import { mergeArtifactWorkspaceItems, mergeWorkspaceChangeSetHistory } from "./workboard-files-model.js";

const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "provisioning", "dispatching"]);
const TERMINAL_SUCCESS_STATUSES = new Set(["completed", "succeeded", "success"]);
const TERMINAL_FAILURE_STATUSES = new Set(["failed", "cancelled", "timed_out", "timeout"]);

function normalizedStatus(value, fallback = "idle") {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : fallback;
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
    .map((item) => ({ title: item.title || item.name || item.key || "" }));
  const artifacts = (Array.isArray(detail?.artifacts) ? detail.artifacts : [])
    .map((item) => ({ title: item.name || item.kind || item.artifact_id || "" }));
  const agentDagArtifacts = Array.isArray(detail?.agent_dag_artifacts) ? detail.agent_dag_artifacts.length : 0;
  const workspaceChanges = mergeWorkspaceChangeSetHistory(
    detail?.workspace_change_sets,
    detail?.workspace_change_set,
    detail?.workspace_files,
  ).map(({ change, changeSet }) => ({
    title: change.relative_path,
    relativePath: change.relative_path,
    origin: changeSet.origin || "runtime",
  }));
  const artifactResults = returnedOutputs.length ? returnedOutputs : artifacts;
  return mergeArtifactWorkspaceItems(artifactResults, workspaceChanges).length + agentDagArtifacts;
}

function routeIsStale(detail) {
  return Boolean(
    detail?.mission_spec?.route?.stale ||
      detail?.mission_snapshot?.spec?.route?.stale ||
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
  const pendingGeneratedFiles = pendingWorkspaceChangeSet && detail?.workspace_change_set?.origin === "artifact";
  const decisionCount = approvals.length + humanInputs.length + (pendingWorkspaceChangeSet ? 1 : 0);
  const reportedRunStatus = normalizedStatus(
    detail?.latest_run?.status ||
      detail?.workspace_state?.run_status ||
      session?.workspace_state?.run_status,
  );
  const runStatus = effectiveExecutionStatus(detail, reportedRunStatus);
  const sessionStatus = normalizedStatus(session?.status, "draft");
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

  // A bounded provider/resume failure is terminal evidence even when the
  // session remains waiting_human so that an operator can explicitly retry.
  // It must take precedence over the generic decision copy below.
  if (checkpointFailed) {
    return {
      phase: "recovery",
      tone: "danger",
      statusLabel: "Failed",
      title: "The task stopped before completion",
      detail: detail?.task_checkpoint?.detail ||
        detail?.task_checkpoint?.next_action ||
        "The selected model or provider could not finish this task after the allowed retries. Review the saved state before retrying.",
      primaryAction: "review-task-recovery",
      primaryLabel: "Review failure",
      signals,
    };
  }

  // Durable terminal execution state is authoritative. Stale decision cards
  // from an earlier Proposal or Gate must not make a failed DAG look as if it
  // is still awaiting confirmation.
  if (TERMINAL_FAILURE_STATUSES.has(runStatus) || TERMINAL_FAILURE_STATUSES.has(sessionStatus)) {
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
    return {
      phase: "decision",
      tone: "warn",
      statusLabel: "Waiting for your decision",
      title: changeCount
        ? `${changeCount} file${changeCount === 1 ? " is" : "s are"} ready for review`
        : "Changes are ready for review",
      detail: "Review the Diff, then apply or reject the Change Set before this task can be completed.",
      primaryAction: "review-task-workspace-change",
      primaryLabel: pendingGeneratedFiles ? "Review & save" : "Review changes",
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
        detail?.workspace_state?.next_recommended_detail ||
        "Review the execution plan before starting the Agent DAG.",
      primaryAction: "review-task-plan",
      primaryLabel: "Review plan",
      signals,
    };
  }

  if (
    decisionCount ||
    runStatus === "waiting_human" ||
    ["blocked", "waiting_human", "waiting_input", "awaiting_approval"].includes(sessionStatus)
  ) {
    return {
      phase: "decision",
      tone: "warn",
      statusLabel: "Awaiting confirmation",
      title: decisionCount === 1 ? "One decision is blocking this task" : `${Math.max(1, decisionCount)} decisions need you`,
      detail: "My Mate paused the affected work and collected only the decisions that can change risk, cost, permission, or the result.",
      primaryAction: pendingGeneratedFiles ? "review-task-generated-files" : "open-task-inbox",
      primaryLabel: pendingGeneratedFiles ? "Review & save" : "Review decision",
      signals,
    };
  }

  if (TERMINAL_SUCCESS_STATUSES.has(runStatus) || TERMINAL_SUCCESS_STATUSES.has(sessionStatus) || directCheckpointCompleted) {
    const qualityNeedsCheck = quality?.state === "unchecked";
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
          : results
            ? "review-task-results"
            : "review-task-evidence",
      primaryLabel: qualityNeedsCheck
        ? "Check quality"
        : qualityNeedsReview
          ? "Review quality"
          : results
            ? "Review results"
            : "Review evidence",
      actionTone: qualityNeedsCheck ? "secondary" : "primary",
      signals,
    };
  }

  if (ACTIVE_RUN_STATUSES.has(runStatus)) {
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
      detail: "Confirm the outcome and important constraints before My Mate chooses the internal route, model, and agents.",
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

export function deriveTaskGuidance(detail, options = {}) {
  const guidance = deriveTaskGuidanceBase(detail, options);
  const index = lifecycleIndex(guidance, options.quality);
  const progress = executionProgress(detail);
  return {
    ...guidance,
    stage: { ...TASK_LIFECYCLE[index], index, total: TASK_LIFECYCLE.length, steps: TASK_LIFECYCLE },
    reason: guidance.detail,
    progressLabel: progress?.label || guidance.signals?.[0]?.value || null,
    activeWorkLabel: progress?.active || null,
  };
}

export function taskGuidanceDirective(action) {
  if (action === "start-task-work") return "Run this task now using the recommended route.";
  if (action === "refresh-task-plan") return "Revise the plan to reflect the latest task brief.";
  return null;
}
