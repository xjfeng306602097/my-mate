import type { SessionRecord } from "../types.js";
import type { ExecutionAdapter } from "../execution-adapter.js";
import type { RuntimeDispatcher } from "../runtime-dispatcher.js";
import type { AgentDagExecutionBoundary } from "../config.js";
import type { NodeProvisioner } from "../node-provisioner.js";
import { RuntimeEngine } from "../runtime/runtime-engine.js";
import type { DoctorServiceOptions } from "../diagnostics/doctor-service.js";
import type { SecurityOptions } from "../request-security.js";
import { executeConversationTool } from "../conversation-tools.js";
import { checkArtifactWorkerAvailability, runArtifactWorker } from "../artifact-worker-runner.js";
import type { RuntimeMemoryMonitor } from "../runtime-memory-monitor.js";
import type { WorkflowLifecycleAuditReport } from "../workflow-lifecycle-audit.js";
import type { NodeAction } from "../control-actions.js";
import { listApprovals, getApproval, saveApproval } from "../approval-store.js";
import { pendingConversationApprovals, pendingReconciliationApprovals } from "../conversation-action-presentation.js";
import { getActiveWorkspaceId } from "../request-security.js";
import { registerSessionSandboxRoutes } from "./session-sandbox-routes.js";
import { paginateDescendingRecords } from "../storage-list-pagination.js";
import { listRuntimeWorkspaceChangeSets, getRuntimeWorkspaceChangeSet, applyRuntimeWorkspaceChangeSet, rejectRuntimeWorkspaceChangeSet } from "../runtime/workspace-change-set.js";
import { conversationChangeSetUpdating, reconcileConversationWorkspaceOperation } from "../conversation-coding-workspace.js";
import { publishTaskPullRequest, taskPullRequestPreview, taskReviewedChangesDigest } from "../task-pull-request.js";
import { acquireConversationTurnLease, getConversationTurnLease, isConversationTurnLeaseActive, releaseConversationTurnLease } from "../conversation-turn-lease-store.js";
import { sessionHasUnfinishedAgentDag } from "../agent-dag-session-status.js";
import { getRun, saveRun } from "../run-store.js";
import { isPlainObject, nowIso } from "../utils.js";
import { resolveConversationArtifactChangeSet } from "../conversation-artifact-review.js";
import { getWorkspaceBinding, workspaceCapabilityDigest } from "../workspace-binding-store.js";
import { getSession, saveSession } from "../session-store.js";
import { listSessionAttachments } from "../session-attachment-store.js";
import { metadataStringList } from "../conversation-artifact-naming.js";
import { getLatestTaskCheckpoint, transitionTaskCheckpoint, taskCheckpointContextSummary } from "../task-checkpoint-store.js";
import { getAutopilotController, saveAutopilotController } from "../autopilot-store.js";
import { getConversationAction, reconcileConversationAction } from "../conversation-action-store.js";
import { appendConversationEvent } from "../conversation-event-store.js";
import { appendRunEvent } from "../event-store.js";
import { getRuntimeHumanGate } from "../runtime/human-gate-store.js";
import { getRunPlan, saveRunPlan } from "../run-plan-store.js";
import { listNodeRuns, saveNodeRuns } from "../node-run-store.js";
import { createEmptyExecutionRef } from "../execution-ref.js";
import { applyNodeStatus } from "../node-scheduler.js";
import { listHumanInputs, getHumanInput, saveHumanInput } from "../human-input-store.js";
import { getSingleParam, requestActor, hasBearerToken } from "../app-helpers/request-helpers.js";
import { CHANGE_SET_UPDATING_RESPONSE, runBackgroundMemoryReviewFailOpen, getPendingConversationApproval } from "../app-helpers/conversation-helpers.js";
import type { Express, Request, Response } from "express";

export interface ApprovalChangeSetRoutesDependencies {
  workspaceChangeSetAcceptanceGate: (changeSet: ReturnType<typeof getRuntimeWorkspaceChangeSet>) => { allowed: boolean; reason: string | null; };
  invalidateSessionWorkspace: (sessionId: string) => void;
  desktopBridgeToken: string;
  getSessionIdsLinkedToRun: (runId: string) => string[];
  getSessionMetadataObject: (session: SessionRecord) => Record<string, unknown>;
  syncSessionWorkingState: (sessionId: string, session: SessionRecord) => void;
  options: { executionAdapter?: ExecutionAdapter; dispatcher?: RuntimeDispatcher; agentDagExecutionBoundary?: AgentDagExecutionBoundary; provisioner?: NodeProvisioner | null; onRuntimeEngine?: (runtimeEngine: RuntimeEngine) => void; doctor?: Omit<DoctorServiceOptions, "runtimeStatus" | "executionAdapterKind">; security?: SecurityOptions; desktopBridgeToken?: string; productIntelligenceWatchdog?: boolean; conversation?: { fetchImpl?: typeof fetch; firstResponseTimeoutMs?: number; toolExecutor?: typeof executeConversationTool; }; artifactWorker?: { preflight?: typeof checkArtifactWorkerAvailability; run?: typeof runArtifactWorker; }; runtimeMemoryMonitor?: RuntimeMemoryMonitor; sessionWorkspaceProjectionTuning?: { activeCacheTtlMs?: number; quiescentCacheTtlMs?: number; streamBackstopIntervalMs?: number; streamPollIntervalMs?: number; streamBackstopJitterMs?: number; }; onSessionWorkspaceProjectionBuild?: (event: { sessionId: string; quiescent: boolean; }) => void; onWorkflowLifecycleAudit?: (report: WorkflowLifecycleAuditReport) => void; } | undefined;
  notifyRuntimeNodeAction: (runId: string, nodeRunId: string, action: NodeAction) => void;
}

export function registerApprovalChangeSetRoutes(app: Express, dependencies: ApprovalChangeSetRoutesDependencies): void {
  const {
    workspaceChangeSetAcceptanceGate,
    invalidateSessionWorkspace,
    desktopBridgeToken,
    getSessionIdsLinkedToRun,
    getSessionMetadataObject,
    syncSessionWorkingState,
    options,
    notifyRuntimeNodeAction,
  } = dependencies;

  type ResolvedChangeSet = NonNullable<ReturnType<typeof getRuntimeWorkspaceChangeSet>>;
  /**
   * Every Change Set resolution (Desktop apply, server apply, reject) settles
   * the linked Task the same way. A Task that still owns an unfinished Agent
   * DAG keeps its DAG-managed status, and a Task with an active turn keeps the
   * status that turn will write; only metadata is refreshed in those cases.
   */
  const settleLinkedSessionsAfterChangeSet = (input: {
    changeSet: ResolvedChangeSet;
    outcome: "applied" | "rejected";
    resolvedAt: string;
    comment?: string;
  }) => {
    const { changeSet, outcome } = input;
    const run = getRun(changeSet.run_id);
    const linkedSessionIds = changeSet.session_id
      ? [changeSet.session_id]
      : run
        ? getSessionIdsLinkedToRun(run.run_id)
        : [];
    for (const sessionId of linkedSessionIds) {
      const linkedSession = getSession(sessionId);
      if (!linkedSession) continue;
      if (changeSet.session_id !== sessionId && linkedSession.metadata?.latest_workspace_change_set_id !== changeSet.change_set_id) continue;
      const metadata = getSessionMetadataObject(linkedSession);
      const existingRouteState = isPlainObject(metadata.mission_route_state)
        ? metadata.mission_route_state
        : {};
      const existingTemplateId =
        typeof existingRouteState.selected_template_id === "string" &&
        existingRouteState.selected_template_id.trim() &&
        existingRouteState.selected_template_id !== "conversation-direct"
          ? existingRouteState.selected_template_id
          : null;
      const pendingArtifactReviews = listSessionAttachments(sessionId).filter((attachment) =>
        attachment.kind === "generated_output" &&
        attachment.metadata?.publication_status === "pending_review");
      const missingArtifactNames = metadataStringList(linkedSession, "missing_artifact_names");
      const liveAgentDag = sessionHasUnfinishedAgentDag(linkedSession);
      const turnActive = isConversationTurnLeaseActive(getConversationTurnLease(linkedSession.workspace_id || "default", sessionId));
      const ownsStatus = !liveAgentDag && !turnActive;
      if (ownsStatus && !["failed", "cancelled"].includes(linkedSession.status)) {
        linkedSession.status = pendingArtifactReviews.length || missingArtifactNames.length
          ? "waiting_human"
          : "completed";
      }
      const artifactChangeSet = changeSet.origin === "artifact";
      const applied = outcome === "applied";
      const fileCount = changeSet.changes.length;
      linkedSession.metadata = {
        ...metadata,
        pending_decision: pendingArtifactReviews.length
          ? `Review and save the remaining generated files: ${pendingArtifactReviews.map((item) => item.name).join(", ")}.`
          : missingArtifactNames.length
            ? `Complete the remaining requested files: ${missingArtifactNames.join(", ")}.`
            : ownsStatus ? null : metadata.pending_decision ?? null,
        pending_artifact_review_names: pendingArtifactReviews.map((item) => item.name),
        latest_orchestrator_intent: artifactChangeSet
          ? applied ? "generated_artifacts_saved" : "generated_artifacts_not_saved"
          : applied ? "workspace_changes_applied" : "workspace_changes_rejected",
        mission_route_state: {
          ...existingRouteState,
          selected_template_id: existingTemplateId,
          selected_template_name:
            existingTemplateId &&
            typeof existingRouteState.selected_template_name === "string" && existingRouteState.selected_template_name.trim()
              ? existingRouteState.selected_template_name
              : null,
          stale: false,
          stale_reason: null,
        },
        latest_workspace_change_set_id: changeSet.change_set_id,
        latest_workspace_change_set_status: outcome,
        latest_workspace_change_set_resolved_at: input.resolvedAt,
        latest_workspace_change_set_file_count: fileCount,
        latest_completion_summary: applied
          ? artifactChangeSet
            ? `${fileCount} generated file${fileCount === 1 ? " was" : "s were"} saved to the Task Workspace.`
            : `${fileCount} reviewed workspace file${fileCount === 1 ? " was" : "s were"} applied successfully.`
          : `${fileCount} proposed workspace file${fileCount === 1 ? " was" : "s were"} not applied.`,
      };
      linkedSession.updated_at = nowIso();
      syncSessionWorkingState(sessionId, linkedSession);
      if (ownsStatus) {
        const taskCheckpoint = getLatestTaskCheckpoint(sessionId, linkedSession.workspace_id);
        if (taskCheckpoint && !["completed", "failed", "superseded"].includes(taskCheckpoint.status)) {
          const completed = linkedSession.status === "completed";
          transitionTaskCheckpoint(taskCheckpoint, {
            status: completed ? "completed" : "waiting_human",
            reason: completed ? "turn_completed" : "waiting_approval",
            detail: completed
              ? applied
                ? "The reviewed Workspace Change Set was applied to the source workspace."
                : "The Workspace Change Set review was resolved without applying the rejected changes."
              : "The Workspace Change Set was resolved, but other required reviews or files remain.",
            contextSummary: taskCheckpointContextSummary(linkedSession),
            nextAction: completed ? null : linkedSession.metadata.pending_decision as string | null,
          });
        }
      }
      saveSession(linkedSession);
      invalidateSessionWorkspace(sessionId);
      if (applied) {
        void runBackgroundMemoryReviewFailOpen(sessionId, {
          trigger: "user_approval",
          triggerId: changeSet.change_set_id,
          sourceText: `User approved Workspace Change Set ${changeSet.change_set_id}. ${input.comment || ""}`.trim(),
        });
      }
      const controller = getAutopilotController(sessionId);
      if (applied && controller?.pending_gate === "change_review") {
        saveAutopilotController({
          ...controller,
          status: "ready",
          phase: "quality",
          pending_gate: null,
          handoff_reason: null,
          next_tick_at: nowIso(),
          updated_at: nowIso(),
        });
      }
    }
  };

  app.get("/api/approvals", (_req: Request, res: Response) => {
    return res.json({
      items: [...listApprovals("pending"), ...pendingConversationApprovals(undefined, getActiveWorkspaceId() || "default"), ...pendingReconciliationApprovals(getActiveWorkspaceId() || "default")]
        .sort((left, right) => right.requested_at.localeCompare(left.requested_at)),
    });
  });

  registerSessionSandboxRoutes(app, { getSingleParam });

  app.get("/api/runtime/workspace-change-sets", (req: Request, res: Response) => {
    const rawStatus = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const allowedStatuses = new Set(["pending", "applied", "rejected", "blocked", "apply_failed"]);
    if (rawStatus && !allowedStatuses.has(rawStatus)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "Unsupported workspace change set status.",
      });
    }
    const status = rawStatus
      ? rawStatus as "pending" | "applied" | "rejected" | "blocked" | "apply_failed"
      : undefined;
    try {
      return res.json(paginateDescendingRecords({
        records: listRuntimeWorkspaceChangeSets(status),
        sortValue: (changeSet) => changeSet.created_at,
        recordId: (changeSet) => changeSet.change_set_id,
        before: getSingleParam(req.query.before) || undefined,
        limit: Number.parseInt(getSingleParam(req.query.limit) || "100", 10),
      }));
    } catch (error) {
      return res.status(400).json({ code: (error as { code?: string }).code || "workspace_change_set_query_invalid", message: error instanceof Error ? error.message : "Workspace Change Sets could not be queried." });
    }
  });

  app.get("/api/runtime/workspace-change-sets/:changeSetId", (req: Request, res: Response) => {
    const changeSetId = getSingleParam(req.params.changeSetId);
    const changeSet = changeSetId ? getRuntimeWorkspaceChangeSet(changeSetId) : null;
    if (!changeSet) {
      return res.status(404).json({ code: "not_found", message: "Workspace change set not found." });
    }
    return res.json(changeSet.origin === "conversation"
      ? { ...changeSet, review_digest: taskReviewedChangesDigest(changeSet) }
      : changeSet);
  });

  app.post("/api/internal/desktop/workspace-change-sets/:changeSetId/pull-request", async (req: Request, res: Response) => {
    if (!desktopBridgeToken || !hasBearerToken(req, desktopBridgeToken)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const changeSetId = getSingleParam(req.params.changeSetId);
    const body = isPlainObject(req.body) ? req.body : {};
    const changeSet = changeSetId ? getRuntimeWorkspaceChangeSet(changeSetId) : null;
    const session = changeSet?.session_id ? getSession(changeSet.session_id) : null;
    if (!changeSet || !session || changeSet.origin !== "conversation" || !changeSet.workspace_binding_id) {
      return res.status(404).json({ code: "not_found", message: "Task Change Set not found." });
    }
    function checkReview() {
      const current = getRuntimeWorkspaceChangeSet(changeSet!.change_set_id);
      const binding = getWorkspaceBinding(changeSet!.workspace_binding_id!);
      if (!current || current.status !== "pending" || conversationChangeSetUpdating(current) ||
        body.review_digest !== taskReviewedChangesDigest(current) || !binding ||
        binding.status !== "active" || binding.access !== "sandbox-write" || binding.root_path !== current.source_root ||
        binding.workspace_id !== (session!.workspace_id || "default") || binding.desktop_instance_id !== body.desktop_instance_id ||
        typeof body.capability_id !== "string" || workspaceCapabilityDigest(body.capability_id) !== binding.capability_digest) {
        throw new Error("This reviewed change or its workspace authorization changed. Open the review again.");
      }
      const acceptance = workspaceChangeSetAcceptanceGate(current);
      if (!acceptance.allowed) throw new Error(acceptance.reason || "The task has not passed the required acceptance checks.");
    }
    try {
      checkReview();
      if (typeof body.review !== "string") return res.json(await taskPullRequestPreview(changeSet));
      const lease = acquireConversationTurnLease({ workspaceId: session.workspace_id || "default", sessionId: session.session_id });
      if (!lease) return res.status(409).json({ code: "conversation_turn_in_progress", message: "Wait for the current task turn or publication to finish." });
      try {
        const result = await publishTaskPullRequest({ changeSet, review: body.review, title: session.title, checkReview });
        const latest = getSession(session.session_id);
        if (latest) {
          latest.metadata = { ...latest.metadata, task_pull_request: { ...result, change_set_id: changeSet.change_set_id } };
          latest.updated_at = nowIso();
          saveSession(latest);
        }
        invalidateSessionWorkspace(session.session_id);
        return res.json(result);
      } finally {
        releaseConversationTurnLease(lease);
      }
    } catch (error) {
      return res.status(409).json({ code: "task_pull_request_failed", message: error instanceof Error && !("stderr" in error) ? error.message : "Git could not prepare the reviewed worktree." });
    }
  });

  app.post("/api/runtime/workspace-change-sets/:changeSetId/apply", (req: Request, res: Response) => {
    const changeSetId = getSingleParam(req.params.changeSetId);
    if (!changeSetId) {
      return res.status(400).json({ code: "invalid_request", message: "changeSetId is required." });
    }
    const protectedChangeSet = getRuntimeWorkspaceChangeSet(changeSetId);
    if (conversationChangeSetUpdating(protectedChangeSet)) return res.status(409).json(CHANGE_SET_UPDATING_RESPONSE);
    const protectedRun = protectedChangeSet ? getRun(protectedChangeSet.run_id) : null;
    if (protectedChangeSet?.workspace_binding_id || protectedRun?.workspace_binding_id) {
      return res.status(409).json({
        code: "desktop_apply_required",
        message: "This local Workspace Change Set must be applied through the Desktop confirmation boundary.",
      });
    }
    const acceptance = workspaceChangeSetAcceptanceGate(protectedChangeSet);
    if (!acceptance.allowed) {
      return res.status(409).json({
        code: "agent_dag_acceptance_incomplete",
        message: acceptance.reason || "All required Agent DAG acceptance checks must pass before this Change Set can be applied.",
      });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    const idempotencyKey = typeof body.idempotency_key === "string"
      ? body.idempotency_key
      : req.get("idempotency-key") || undefined;
    try {
      const applied = applyRuntimeWorkspaceChangeSet({
        changeSetId,
        actor: requestActor(req),
        comment: typeof body.comment === "string" ? body.comment : undefined,
        idempotencyKey,
      });
      if (!applied.idempotency_replayed) {
        resolveConversationArtifactChangeSet(applied, "published");
        if (protectedChangeSet) {
          settleLinkedSessionsAfterChangeSet({
            changeSet: protectedChangeSet,
            outcome: "applied",
            resolvedAt: applied.resolved_at || nowIso(),
            comment: typeof body.comment === "string" ? body.comment : undefined,
          });
        }
      }
      if (applied.session_id) invalidateSessionWorkspace(applied.session_id);
      return res.json(applied);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Workspace change set application failed.";
      const errorCode = error instanceof Error && "code" in error ? String(error.code || "") : "";
      if (message === "WORKSPACE_CHANGE_SET_NOT_FOUND") {
        return res.status(404).json({ code: "not_found", message: "Workspace change set not found." });
      }
      if (message === "WORKSPACE_CHANGE_SET_NOT_PENDING") {
        return res.status(409).json({ code: "invalid_change_set_state", message: "Workspace change set is not pending." });
      }
      if (message === "WORKSPACE_CHANGE_SET_IDEMPOTENCY_KEY_INVALID") {
        return res.status(400).json({ code: "invalid_idempotency_key", message: "idempotency_key must contain 1 to 256 characters." });
      }
      if (message === "WORKSPACE_CHANGE_SET_IDEMPOTENCY_CONFLICT") {
        return res.status(409).json({ code: "idempotency_conflict", message: "This idempotency key was already used for a different apply request." });
      }
      if (message === "WORKSPACE_CHANGE_SET_APPLY_IN_PROGRESS") {
        return res.status(409).json({ code: "workspace_apply_in_progress", message: "This Workspace Change Set apply request is already in progress." });
      }
      if (errorCode === "workspace_apply_interrupted" || message.startsWith("WORKSPACE_APPLY_INTERRUPTED:")) {
        return res.status(409).json({ code: "workspace_apply_interrupted", message });
      }
      if (message.startsWith("WORKSPACE_CONFLICT:") || message.startsWith("SANDBOX_CHANGED:")) {
        return res.status(409).json({ code: "workspace_conflict", message });
      }
      return res.status(500).json({ code: "workspace_apply_failed", message });
    }
  });

  app.post("/api/internal/desktop/workspace-change-sets/:changeSetId/apply", (req: Request, res: Response) => {
    if (!desktopBridgeToken || !hasBearerToken(req, desktopBridgeToken)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const changeSetId = getSingleParam(req.params.changeSetId);
    const changeSet = changeSetId ? getRuntimeWorkspaceChangeSet(changeSetId) : null;
    const run = changeSet ? getRun(changeSet.run_id) : null;
    const bindingId = changeSet?.workspace_binding_id || run?.workspace_binding_id || null;
    const recordedBinding = bindingId ? getWorkspaceBinding(bindingId) : null;
    const body = isPlainObject(req.body) ? req.body : {};
    if (!changeSet || !recordedBinding) {
      return res.status(404).json({ code: "not_found", message: "Desktop Workspace Change Set not found." });
    }
    // A Change Set is bound to the exact authorization under which its sandbox
    // baseline was created. Binding rotation must fail closed rather than
    // silently extending a previously reviewed write to a new grant.
    const binding = recordedBinding;
    if (
      binding.status !== "active" ||
      (changeSet.origin === "artifact"
        ? binding.access !== "snapshot-read" && binding.access !== "sandbox-write"
        : binding.access !== "sandbox-write") ||
      binding.root_path !== changeSet.source_root ||
      body.desktop_instance_id !== binding.desktop_instance_id ||
      workspaceCapabilityDigest(typeof body.capability_id === "string" ? body.capability_id : "") !== binding.capability_digest
    ) {
      return res.status(409).json({
        code: "workspace_binding_invalid",
        message: "The Desktop Workspace Binding no longer authorizes this source folder.",
      });
    }
    if (conversationChangeSetUpdating(changeSet)) return res.status(409).json(CHANGE_SET_UPDATING_RESPONSE);
    const acceptance = workspaceChangeSetAcceptanceGate(changeSet);
    if (!acceptance.allowed) {
      return res.status(409).json({
        code: "agent_dag_acceptance_incomplete",
        message: acceptance.reason || "All required Agent DAG acceptance checks must pass before this Change Set can be applied.",
      });
    }
    try {
      const applied = applyRuntimeWorkspaceChangeSet({
        changeSetId: changeSet.change_set_id,
        actor: `desktop:${binding.desktop_instance_id}`,
        comment: typeof body.comment === "string" ? body.comment : "Reviewed in My Mate Desktop",
        idempotencyKey: typeof body.idempotency_key === "string"
          ? body.idempotency_key
          : req.get("idempotency-key") || undefined,
      });
      if (!applied.idempotency_replayed) {
        resolveConversationArtifactChangeSet(applied, "published");
        settleLinkedSessionsAfterChangeSet({
          changeSet,
          outcome: "applied",
          resolvedAt: applied.resolved_at || nowIso(),
          comment: typeof body.comment === "string" ? body.comment : undefined,
        });
      }
      return res.json(applied);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Workspace change set application failed.";
      const errorCode = error instanceof Error && "code" in error ? String(error.code || "") : "";
      if (message === "WORKSPACE_CHANGE_SET_IDEMPOTENCY_KEY_INVALID") {
        return res.status(400).json({ code: "invalid_idempotency_key", message: "idempotency_key must contain 1 to 256 characters." });
      }
      if (message === "WORKSPACE_CHANGE_SET_IDEMPOTENCY_CONFLICT") {
        return res.status(409).json({ code: "idempotency_conflict", message: "This idempotency key was already used for a different apply request." });
      }
      if (message === "WORKSPACE_CHANGE_SET_APPLY_IN_PROGRESS") {
        return res.status(409).json({ code: "workspace_apply_in_progress", message: "This Workspace Change Set apply request is already in progress." });
      }
      if (errorCode === "workspace_apply_interrupted" || message.startsWith("WORKSPACE_APPLY_INTERRUPTED:")) {
        return res.status(409).json({ code: "workspace_apply_interrupted", message });
      }
      if (message === "WORKSPACE_CHANGE_SET_NOT_PENDING") {
        return res.status(409).json({ code: "invalid_change_set_state", message: "Workspace change set is not pending." });
      }
      const status = message.startsWith("WORKSPACE_CONFLICT:") || message.startsWith("SANDBOX_CHANGED:") ? 409 : 500;
      return res.status(status).json({ code: status === 409 ? "workspace_conflict" : "workspace_apply_failed", message });
    }
  });

  app.post("/api/runtime/workspace-change-sets/:changeSetId/reject", (req: Request, res: Response) => {
    const changeSetId = getSingleParam(req.params.changeSetId);
    if (!changeSetId) {
      return res.status(400).json({ code: "invalid_request", message: "changeSetId is required." });
    }
    if (conversationChangeSetUpdating(getRuntimeWorkspaceChangeSet(changeSetId))) return res.status(409).json(CHANGE_SET_UPDATING_RESPONSE);
    try {
      const rejected = rejectRuntimeWorkspaceChangeSet({
        changeSetId,
        actor: requestActor(req),
        comment: isPlainObject(req.body) && typeof req.body.comment === "string" ? req.body.comment : undefined,
      });
      if (rejected.session_id) invalidateSessionWorkspace(rejected.session_id);
      resolveConversationArtifactChangeSet(rejected, "rejected");
      const rejectedChangeSet = getRuntimeWorkspaceChangeSet(rejected.change_set_id) || rejected;
      settleLinkedSessionsAfterChangeSet({
        changeSet: rejectedChangeSet,
        outcome: "rejected",
        resolvedAt: rejected.resolved_at || nowIso(),
      });
      return res.json(rejected);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Workspace change set rejection failed.";
      if (message === "WORKSPACE_CHANGE_SET_NOT_FOUND") {
        return res.status(404).json({ code: "not_found", message: "Workspace change set not found." });
      }
      if (message === "WORKSPACE_CHANGE_SET_NOT_PENDING") {
        return res.status(409).json({ code: "invalid_change_set_state", message: "Workspace change set is not pending." });
      }
      return res.status(500).json({ code: "workspace_reject_failed", message });
    }
  });

  app.post("/api/approvals/:approvalId/reconcile", (req: Request, res: Response) => {
    const approvalId = getSingleParam(req.params.approvalId);
    const outcome = isPlainObject(req.body) && (req.body.outcome === "succeeded" || req.body.outcome === "failed" || req.body.outcome === "retry")
      ? req.body.outcome as "succeeded" | "failed" | "retry"
      : null;
    if (!approvalId || !outcome) return res.status(400).json({ code: "invalid_request", message: "approvalId and outcome (succeeded, failed, or retry) are required." });
    const workspaceId = getActiveWorkspaceId() || "default";
    const gate = pendingReconciliationApprovals(workspaceId).find((item) => item.approval_id === approvalId);
    if (!gate) return res.status(404).json({ code: "reconciliation_gate_not_found", message: "Unknown outcome reconciliation gate not found." });
    const response = isPlainObject(req.body?.response) ? req.body.response as Record<string, unknown> : {};
    try {
      if (gate.reconciliation_type === "conversation_action" && gate.action_id && gate.session_id) {
        const action = getConversationAction(gate.session_id, gate.action_id);
        if (!action) return res.status(404).json({ code: "conversation_action_not_found", message: "Conversation Action not found." });
        const resolved = reconcileConversationAction({ action, outcome, response });
        appendConversationEvent({
          workspaceId, sessionId: gate.session_id, type: "conversation_action.reconciled",
          payload: { approval_id: approvalId, action_id: action.action_id, outcome, response, actor: requestActor(req) },
          idempotencyKey: `conversation-action-reconciled:${action.action_id}:${outcome}`,
        });
        return res.json({ approval_id: approvalId, status: "resolved", outcome, action: resolved });
      }
      if (gate.reconciliation_type === "workspace_operation" && gate.session_id && gate.idempotency_key) {
        const resolved = reconcileConversationWorkspaceOperation({ sessionId: gate.session_id, idempotencyKey: gate.idempotency_key, outcome: outcome === "succeeded" ? "succeeded" : "failed", response });
        appendConversationEvent({
          workspaceId, sessionId: gate.session_id, type: "workspace_operation.reconciled",
          payload: { approval_id: approvalId, transaction_id: gate.transaction_id, idempotency_key: gate.idempotency_key, outcome, response, actor: requestActor(req) },
          idempotencyKey: `workspace-operation-reconciled:${gate.session_id}:${gate.idempotency_key}:${outcome}`,
        });
        return res.json({ approval_id: approvalId, status: "resolved", outcome, transaction_id: resolved.transaction_id, idempotency_key: gate.idempotency_key });
      }
      return res.status(409).json({ code: "reconciliation_gate_invalid", message: "Reconciliation gate is missing its durable target." });
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === "string" ? String((error as { code: string }).code) : "reconciliation_failed";
      return res.status(409).json({ code, message: error instanceof Error ? error.message : "Unknown outcome could not be reconciled." });
    }
  });

  app.post("/api/approvals/:approvalId/approve", (req: Request, res: Response) => {
    const approvalId = getSingleParam(req.params.approvalId);
    if (!approvalId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "approvalId is required.",
      });
    }

    const conversationApproval = getPendingConversationApproval(approvalId, getActiveWorkspaceId() || "default");
    if (conversationApproval) {
      return res.status(409).json({
        code: "desktop_attestation_required",
        message: "This Conversation Action must be approved from My Mate Desktop. Open the linked Task in Desktop and approve it there.",
        approval: conversationApproval,
      });
    }
    const approval = getApproval(approvalId);
    if (!approval) {
      return res.status(404).json({
        code: "not_found",
        message: "Approval not found.",
      });
    }
    if (approval.status !== "pending") {
      return res.status(409).json({
        code: "invalid_approval_state",
        message: "Approval is not pending.",
      });
    }

    const timestamp = nowIso();
    approval.status = "approved";
    approval.resolved_at = timestamp;
    saveApproval(approval);

    const event = appendRunEvent({
      run_id: approval.run_id,
      node_run_id: approval.node_run_id,
      type: "approval.granted",
      actor_type: "operator",
      actor_id: "operator",
      payload: {
        approval_id: approval.approval_id,
        comment:
          isPlainObject(req.body) && typeof req.body.comment === "string" ? req.body.comment : "",
      },
      created_at: timestamp,
    });

    const nativeGate = approval.gate_id
      ? getRuntimeHumanGate(approval.run_id, approval.gate_id)
      : null;
    const nativeResume =
      nativeGate?.transport === "worker_native" && options?.dispatcher?.resumeHumanGate
        ? options.dispatcher.resumeHumanGate({
            runId: approval.run_id,
            nodeRunId: approval.node_run_id || "",
            gateId: nativeGate.gate_id,
            decision: "resume",
            payload: {
              approval_id: approval.approval_id,
              comment:
                isPlainObject(req.body) && typeof req.body.comment === "string"
                  ? req.body.comment
                  : "",
            },
          })
        : null;

    if (approval.node_run_id) {
      const run = getRun(approval.run_id);
      const plan = getRunPlan(approval.run_id);
      const nodeRuns = listNodeRuns(approval.run_id);
      const nodeRun = nodeRuns.find((item) => item.node_run_id === approval.node_run_id);
      const node = plan?.compiled_nodes.find((item) => item.node_run_id === approval.node_run_id);

      if (run && plan && nodeRun && node) {
        if (nativeResume?.delivered) {
          node.status = "running";
          nodeRun.status = "running";
          nodeRun.progress = {
            percent: nodeRun.progress.percent,
            message: "Approval granted; resuming active Runtime Worker job",
            updated_at: timestamp,
          };
          run.status = "running";
          run.waiting_reason = null;
          run.current_summary = `Approval granted: ${node.name}`;
          run.updated_at = timestamp;
          run.last_event_id = event.event_id;
          plan.status = "running";
          saveRun(run);
          saveRunPlan(plan);
          saveNodeRuns(approval.run_id, nodeRuns);
        } else {
        node.status = "ready";
        node.execution_ref = createEmptyExecutionRef();
        node.retry_policy.attempt = nodeRun.attempt;
        nodeRun.status = "ready";
        nodeRun.progress = {
          percent: 0,
          message: "Approval granted; ready for dispatch",
          updated_at: timestamp,
        };
        nodeRun.finished_at = null;
        run.status = "running";
        run.waiting_reason = null;
        run.current_summary = `Approval granted: ${node.name}`;
        run.updated_at = timestamp;
        run.last_event_id = event.event_id;
        plan.status = "running";
        saveRun(run);
        saveRunPlan(plan);
        saveNodeRuns(approval.run_id, nodeRuns);
        notifyRuntimeNodeAction(approval.run_id, approval.node_run_id, "retry");
        }
      }
    }

    const approvalComment = isPlainObject(req.body) && typeof req.body.comment === "string" ? req.body.comment : "";
    for (const sessionId of getSessionIdsLinkedToRun(approval.run_id)) {
      void runBackgroundMemoryReviewFailOpen(sessionId, {
        trigger: "user_approval",
        triggerId: approval.approval_id,
        sourceText: `User approved ${approval.summary}. ${approvalComment}`.trim(),
      });
    }

    return res.json({
      approval_id: approval.approval_id,
      status: approval.status,
    });
  });

  app.post("/api/approvals/:approvalId/reject", (req: Request, res: Response) => {
    const approvalId = getSingleParam(req.params.approvalId);
    if (!approvalId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "approvalId is required.",
      });
    }

    const conversationApproval = getPendingConversationApproval(approvalId, getActiveWorkspaceId() || "default");
    if (conversationApproval) {
      return res.status(409).json({
        code: "desktop_attestation_required",
        message: "This Conversation Action must be rejected from My Mate Desktop so the decision can be attested.",
        approval: conversationApproval,
      });
    }
    const approval = getApproval(approvalId);
    if (!approval) {
      return res.status(404).json({
        code: "not_found",
        message: "Approval not found.",
      });
    }
    if (approval.status !== "pending") {
      return res.status(409).json({
        code: "invalid_approval_state",
        message: "Approval is not pending.",
      });
    }

    const timestamp = nowIso();
    approval.status = "rejected";
    approval.resolved_at = timestamp;
    saveApproval(approval);

    const event = appendRunEvent({
      run_id: approval.run_id,
      node_run_id: approval.node_run_id,
      type: "approval.rejected",
      actor_type: "operator",
      actor_id: "operator",
      payload: {
        approval_id: approval.approval_id,
        comment:
          isPlainObject(req.body) && typeof req.body.comment === "string" ? req.body.comment : "",
      },
      created_at: timestamp,
    });

    if (approval.gate_id && approval.node_run_id && options?.dispatcher?.resumeHumanGate) {
      options.dispatcher.resumeHumanGate({
        runId: approval.run_id,
        nodeRunId: approval.node_run_id,
        gateId: approval.gate_id,
        decision: "reject",
        payload: {
          approval_id: approval.approval_id,
          comment:
            isPlainObject(req.body) && typeof req.body.comment === "string"
              ? req.body.comment
              : "",
        },
      });
    }

    const run = getRun(approval.run_id);
    const plan = getRunPlan(approval.run_id);
    const nodeRuns = listNodeRuns(approval.run_id);
    if (run && plan && approval.node_run_id) {
      applyNodeStatus(
        plan,
        nodeRuns,
        approval.node_run_id,
        "failed",
        timestamp,
        "Approval rejected",
        100,
      );
      run.status = "failed";
      run.current_summary = "Approval rejected";
      run.blocked_reason = "Approval rejected";
      run.finished_at = timestamp;
      run.updated_at = timestamp;
      run.last_event_id = event.event_id;
      plan.status = "failed";
      saveRun(run);
      saveRunPlan(plan);
      saveNodeRuns(approval.run_id, nodeRuns);
    }

    return res.json({
      approval_id: approval.approval_id,
      status: approval.status,
    });
  });

  app.get("/api/human-inputs", (_req: Request, res: Response) => {
    return res.json({
      items: listHumanInputs("pending"),
    });
  });

  app.post("/api/human-inputs/:inputRequestId/submit", (req: Request, res: Response) => {
    const inputRequestId = getSingleParam(req.params.inputRequestId);
    if (!inputRequestId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "inputRequestId is required.",
      });
    }

    const inputRequest = getHumanInput(inputRequestId);
    if (!inputRequest) {
      return res.status(404).json({
        code: "not_found",
        message: "Human input request not found.",
      });
    }
    if (inputRequest.status !== "pending") {
      return res.status(409).json({
        code: "invalid_human_input_state",
        message: "Human input request is not pending.",
      });
    }

    const timestamp = nowIso();
    inputRequest.status = "submitted";
    inputRequest.submitted_at = timestamp;
    saveHumanInput(inputRequest);

    const event = appendRunEvent({
      run_id: inputRequest.run_id,
      node_run_id: inputRequest.node_run_id,
      type: "human_input.submitted",
      actor_type: "operator",
      actor_id: "operator",
      payload: {
        input_request_id: inputRequest.input_request_id,
        payload:
          isPlainObject(req.body) && isPlainObject(req.body.payload) ? req.body.payload : {},
      },
      created_at: timestamp,
    });

    const nativeGate = inputRequest.gate_id
      ? getRuntimeHumanGate(inputRequest.run_id, inputRequest.gate_id)
      : null;
    const submittedPayload =
      isPlainObject(req.body) && isPlainObject(req.body.payload) ? req.body.payload : {};
    const nativeResume =
      nativeGate?.transport === "worker_native" && options?.dispatcher?.resumeHumanGate
        ? options.dispatcher.resumeHumanGate({
            runId: inputRequest.run_id,
            nodeRunId: inputRequest.node_run_id || "",
            gateId: nativeGate.gate_id,
            decision: "resume",
            payload: submittedPayload,
          })
        : null;

    if (inputRequest.node_run_id) {
      const run = getRun(inputRequest.run_id);
      const plan = getRunPlan(inputRequest.run_id);
      const nodeRuns = listNodeRuns(inputRequest.run_id);
      const nodeRun = nodeRuns.find((item) => item.node_run_id === inputRequest.node_run_id);
      const node = plan?.compiled_nodes.find((item) => item.node_run_id === inputRequest.node_run_id);

      if (run && plan && nodeRun && node) {
        if (nativeResume?.delivered) {
          node.status = "running";
          nodeRun.status = "running";
          nodeRun.progress = {
            percent: nodeRun.progress.percent,
            message: "Human input submitted; resuming active Runtime Worker job",
            updated_at: timestamp,
          };
          run.status = "running";
          run.waiting_reason = null;
          run.current_summary = `Human input submitted: ${node.name}`;
          run.updated_at = timestamp;
          run.last_event_id = event.event_id;
          plan.status = "running";
          saveRun(run);
          saveRunPlan(plan);
          saveNodeRuns(inputRequest.run_id, nodeRuns);
        } else {
        node.status = "ready";
        node.execution_ref = createEmptyExecutionRef();
        node.retry_policy.attempt = nodeRun.attempt;
        nodeRun.status = "ready";
        nodeRun.progress = {
          percent: 0,
          message: "Human input submitted; ready for dispatch",
          updated_at: timestamp,
        };
        nodeRun.finished_at = null;
        const currentInputs =
          isPlainObject(node.input_payload.run_inputs) ? node.input_payload.run_inputs : {};
        node.input_payload = {
          ...node.input_payload,
          run_inputs: {
            ...currentInputs,
            human_input_submission:
              isPlainObject(req.body) && isPlainObject(req.body.payload) ? req.body.payload : {},
          },
        };
        run.status = "running";
        run.waiting_reason = null;
        run.current_summary = `Human input submitted: ${node.name}`;
        run.updated_at = timestamp;
        run.last_event_id = event.event_id;
        plan.status = "running";
        saveRun(run);
        saveRunPlan(plan);
        saveNodeRuns(inputRequest.run_id, nodeRuns);
        notifyRuntimeNodeAction(inputRequest.run_id, inputRequest.node_run_id, "retry");
        }
      }
    }

    return res.json({
      input_request_id: inputRequest.input_request_id,
      status: inputRequest.status,
    });
  });
}
