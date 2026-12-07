import { buildProviderDagProposalContext, PROVIDER_DAG_RESPONSE_CONTRACT } from "../planner-invocation-context.js";
import { hasWorkspaceModelSelectionSignal } from "../provider-model-resolution.js";

import { isOrchestrationSession, type ConversationTurnResumeDirective } from '../conversation-turn-coordinator.js';

import { FILE_CONVERSION_ACTION_PATTERN, FILE_REGENERATION_ACTION_PATTERN, FILE_ARTIFACT_QUALITY_REPAIR_PATTERN, MISSING_ARTIFACT_CONTINUATION_PATTERN, metadataStringList, canPreferArtifactSourceConversion } from '../conversation-artifact-naming.js';
import { conversationFileContent, conversationFileBinaryContent, conversationFileCandidates } from '../conversation-artifact-sources.js';
import { resolveConversationFileDeliverableRequests, resolveConversationFileDeliverable } from '../conversation-artifact-resolution.js';
import { guardConversationArtifactClaims, verifiedArtifactTools, unfinishedArtifactPromise } from '../conversation-artifact-contract.js';
import type { DeterministicConversationEvidence, ConversationFileDeliverableRequest, ParsedConversationFile } from '../conversation-artifact-types.js';

import { consumeHumanContinuation } from "../human-input.js";

import path from "node:path";

import { hasConversationHostCleanupIntent, verbatimMarkdownContent } from "../conversation-file-deliverable-intent.js";
import { checkpointSuccessfulDagProposalActions, checkpointSuccessfulWriteActions, isReviewableDagProposalAction } from "../conversation-checkpoint-evidence.js";

import { finalizeConversationCodingTransaction } from "../conversation-coding-workspace.js";

import { assertConversationTurnLeaseFence } from "../conversation-turn-lease-store.js";

import { isEditableDagProposal, listSessionDagProposals } from "../dag-proposal-store.js";

import { executionShapeFromDecision, hasExplicitDurableWorkflowRequest } from "../orchestration-policy.js";

import { classifyTurnOutcome, checkpointStatusFor } from "../conversation-turn-outcome.js";
import { createSessionMessage, listSessionMessages, saveSessionMessage } from "../session-message-store.js";
import { completeConversationAction, authorizeArtifactActionForWorkspace, createConversationAction, getConversationAction, listConversationActions, markConversationActionPendingApproval } from "../conversation-action-store.js";

import { settleTaskChecklist } from "../task-checklist.js";
import { ArtifactWorkerError, checkArtifactWorkerAvailability, runArtifactWorker } from "../artifact-worker-runner.js";

import { listSessionAttachments } from "../session-attachment-store.js";
import { runJsonStorageTransaction } from "../storage-backend.js";

import { DESKTOP_AUTHORIZATION_FAILURE_CODES, renderClockToolResult, streamProviderConversationReply, type ConversationProviderEvidence } from "../conversation-provider.js";
import { isDesktopAgentConnection } from "../desktop-codex-conversation.js";
import { projectConversationCapabilities, type ConversationCompletionContext } from "../conversation-capability-projection.js";
import { isArtifactWorkerUnavailableErrorCode, isUnexecutedArtifactAction } from "../conversation-artifact-recovery.js";
import { artifactWorkspaceAuthorization } from "../conversation-tools.js";

import { buildLongTaskRuntimeState } from "../conversation-usage-accounting.js";
import { executeConversationTool, getConversationToolDefinitions } from "../conversation-tools.js";

import { guardConversationOrchestrationClaims } from "../conversation-orchestration-claim.js";

import { routeConversationIntent } from "../conversation-intent-router.js";

import { beginTaskCheckpoint, getLatestTaskCheckpoint, getTaskCheckpoint, taskCheckpointContextSummary, taskCheckpointResumePrompt, transitionTaskCheckpoint, updateTaskCheckpointContinuation, updateTaskCheckpointLongTaskRuntime, updateTaskCheckpointRouteProfile } from "../task-checkpoint-store.js";

import { createUserSchedule } from "../user-schedule-store.js";

import { getSession, saveSession } from "../session-store.js";

import { assertTaskExecutionRouteAllowsOrchestration, getTaskExecutionRoutePreference } from "../task-execution-route.js";
import { conversationResumeBackoffMs } from "../conversation-resume-backoff.js";

import { getSkillHost } from "../skill-host.js";

import { carryDelegatedAgentDagLinks, sessionHasUnfinishedAgentDag } from "../agent-dag-session-status.js";

import { getAgentDag, getAgentTask, listAgentDags } from "../agent-orchestration-store.js";

import type { ConversationActionRecord, SessionMessageRecord } from "../types.js";
import { isPlainObject, nowIso } from "../utils.js";

import { runBackgroundMemoryReviewFailOpen, validateConversationSelection } from "../app-helpers/conversation-helpers.js";

import { type ConversationWorkspaceChangeSummary, type ConversationStreamTurnInput, type ConversationStreamTurnResult, conversationProviderExecutionBudget, checkpointReusableConversationActions, checkpointResumeToolHistory, reusableCheckpointRouteProfile, filterActionableDagProposals, shouldCreateDeferredSchedule, restoreCheckpointCapabilityProjection, dagProposalStateSignature, hasSuccessfulScheduleCreate, deferredScheduleRunAt, deterministicDeferredScheduleName, summarizeConversationWorkspaceChangeSet } from "../app-helpers/conversation-turn-support.js";

import { appendSessionMessage } from "../app-helpers/session-plan.js";

import { syncSessionWorkingState, getSessionMetadataObject, resolveSessionConfirmationTarget, reopenTerminalConversationTask, getSessionOpenQuestions, buildAuthoritativeConversationStatus, getSessionRouteStaleState, findDagProposalCreatedByTurn, settleCompletedDirectConversationTask, settleCompletedAgentDagConversationTask } from "../app-helpers/session-state.js";
import { isExplicitOrchestrationContinuation, detectSessionMessageIntentRefined } from "../app-helpers/session-intent.js";
import { persistConversationArtifactWorkerDeliverable, registerConversationArtifactRequests, persistConversationFileDeliverable, updateConversationArtifactDeliveryState, transitionArtifactDeliveryCheckpoint } from "../app-helpers/conversation-deliverables.js";
import { performSessionDagDraft, performSessionRevise, performSessionPlan } from "../app-helpers/session-dag-proposal.js";
import { buildSessionConversationReply } from "../app-helpers/session-transition.js";
import { buildSessionSummary } from "../app-helpers/session-summary.js";

import { type CreateAppOptions } from "../app-helpers/app-options.js";
import { createConversationArtifactContext } from "./conversation-artifact-context.js";
import { createSessionInterpretContext } from "./session-interpret-context.js";
import { createRuntimeRunContext } from "./runtime-run-context.js";

export interface ConversationTurnAttemptContextDeps {
  options: CreateAppOptions | undefined;
  artifact: Pick<ReturnType<typeof createConversationArtifactContext>, "createConversationPdfArtifact" | "createConversationDocumentArtifact" | "createConversationSpreadsheetArtifact" | "createConversationPresentationArtifact" | "generateConversationFileDeliverable" | "prepareConversationArtifactWorkerDeliverable">;
  interpret: Pick<ReturnType<typeof createSessionInterpretContext>, "interpretSessionMessage" | "lockSessionPlanRoute" | "persistSessionDecisionArtifacts">;
  runtime: Pick<ReturnType<typeof createRuntimeRunContext>, "performSessionRun">;
}

export function createConversationTurnAttemptContext(deps: ConversationTurnAttemptContextDeps) {
  const { options, artifact, interpret, runtime } = deps;
  const { createConversationPdfArtifact, createConversationDocumentArtifact, createConversationSpreadsheetArtifact, createConversationPresentationArtifact, generateConversationFileDeliverable, prepareConversationArtifactWorkerDeliverable } = artifact;
  const { interpretSessionMessage, lockSessionPlanRoute, persistSessionDecisionArtifacts } = interpret;
  const { performSessionRun } = runtime;

  async function runSessionConversationTurnAttempt(
    input: ConversationStreamTurnInput,
  ): Promise<ConversationStreamTurnResult | ConversationTurnResumeDirective> {
    const session = getSession(input.sessionId);
    if (!session) throw Object.assign(new Error("Mission not found."), { code: "not_found" });
    const turnLease = input.turnLease;
    const assertTurnLease = () => {
      if (!turnLease || !assertConversationTurnLeaseFence(turnLease)) {
        throw Object.assign(new Error("Conversation turn lease was fenced by another owner."), {
          code: "conversation_turn_lease_fenced",
        });
      }
    };
    assertTurnLease();
    const turnRequestId = input.turnRequestId?.trim() || null;
    const memoryAdmission = options?.runtimeMemoryMonitor?.admission();
    if (memoryAdmission && !memoryAdmission.allowed) {
      throw Object.assign(
        new Error("Control Plane memory pressure is high. New conversation turns are paused while existing work reaches a safe checkpoint."),
        { code: "runtime_memory_pressure", retry_after_seconds: 30 },
      );
    }

    const conversationSelection = validateConversationSelection({
      provider_connection_id: input.providerConnectionId,
      model: input.model,
    });
    if (!conversationSelection.ok) {
      throw Object.assign(new Error(conversationSelection.message), {
        code: conversationSelection.code,
      });
    }

    const metadataBeforeSelection = getSessionMetadataObject(session);
    const previousConnectionId =
      typeof metadataBeforeSelection.conversation_provider_connection_id === "string"
        ? metadataBeforeSelection.conversation_provider_connection_id
        : null;
    const previousModel =
      typeof metadataBeforeSelection.conversation_model === "string"
        ? metadataBeforeSelection.conversation_model
        : null;
    if (conversationSelection.selection) {
      session.metadata = {
        ...metadataBeforeSelection,
        conversation_provider_connection_id: conversationSelection.selection.provider_connection_id,
        conversation_model: conversationSelection.selection.model,
      };
      // A manual model switch creates a fresh pinned Agent binding for this turn.
      // Never let an older snapshot silently override the user's explicit selection.
      session.metadata.agent_binding_snapshot = null;
    }
    const activeConnectionId =
      conversationSelection.selection?.provider_connection_id || previousConnectionId;
    const desktopLocalTurn = isDesktopAgentConnection(activeConnectionId);
    const activeModel = conversationSelection.selection?.model || previousModel;
    const modelSwitch =
      !!conversationSelection.selection &&
      (previousConnectionId !== activeConnectionId || previousModel !== activeModel);

    let userMessage: SessionMessageRecord | null = null;
    if (input.resumeLatestUser) {
      userMessage = [...listSessionMessages(input.sessionId)]
        .reverse()
        .find((message) => message.role === "user" && message.kind === "text") || null;
      if (!userMessage) {
        throw Object.assign(new Error("No pending user message is available to resume."), {
          code: "pending_message_not_found",
        });
      }
    } else {
      const content = input.content?.trim() || "";
      if (!content) throw Object.assign(new Error("content is required."), { code: "invalid_request" });
      assertTurnLease();
      userMessage = appendSessionMessage({
        sessionId: input.sessionId,
        role: "user",
        kind: "text",
        content: {
          text: content,
          ...(input.targetArtifactId?.trim()
            ? { target_artifact_id: input.targetArtifactId.trim() }
            : {}),
          ...(activeConnectionId && activeModel
            ? {
                provider_connection_id: activeConnectionId,
                model: activeModel,
                model_switch: modelSwitch,
              }
            : {}),
        },
      });
    }

    const userText = String(userMessage.content.text || "").trim();
    if (!userText) throw Object.assign(new Error("content is required."), { code: "invalid_request" });
    if (!input.resumeLatestUser && reopenTerminalConversationTask(session)) {
      // Persist the explicit recovery immediately. Subsequent writes in this
      // turn are ordinary draft transitions and remain subject to the strict
      // Session lifecycle contract.
      saveSession(session, { recovery: true });
    }
    const checkpointAtTurnStart = getLatestTaskCheckpoint(input.sessionId, session.workspace_id);
    const latestIntent = routeConversationIntent(userText);
    const freshRequest = !input.resumeLatestUser && !input.automaticResume &&
      (latestIntent.intent === "ask_revise" || (
        ["capture_goal", "clarify", "ask_status"].includes(latestIntent.intent) && latestIntent.confidence >= 0.85 &&
        !isExplicitOrchestrationContinuation(userText)
      ));
    const resumeSource = checkpointAtTurnStart?.status === "resumable" && !freshRequest
      ? checkpointAtTurnStart
      : null;
    const priorCleanupFailures = checkpointAtTurnStart?.provider_state?.completion_contract.failed_action_ids || [];
    const cleanupDecisionConsumed = freshRequest && latestIntent.intent === "capture_goal" &&
      hasConversationHostCleanupIntent(userText) && session.status === "waiting_human" &&
      checkpointAtTurnStart?.status === "waiting_human" &&
      checkpointAtTurnStart.provider_state?.completion_contract.status === "blocked" &&
      session.metadata?.latest_orchestrator_intent === "task_completion_blocked" &&
      priorCleanupFailures.length > 0 && priorCleanupFailures.every((actionId) => {
        const action = getConversationAction(input.sessionId, actionId);
        return action?.tool_name === "desktop_cleanup_execute" && action.status === "failed" &&
          action.executor === "desktop" && action.risk_level === "T3" &&
          ["desktop_cleanup_denied", "cleanup_plan_expired", "cleanup_plan_missing", "cleanup_plan_interrupted", "cleanup_plan_busy", "desktop_capability_timeout", "desktop_cleanup_action_invalid", "tool_execution_failed"].includes(action.error_code || "");
      }) &&
      !session.confirmed_proposal_id && !session.latest_run_id && session.active_run_ids.length === 0 &&
      !listSessionDagProposals(input.sessionId).some((proposal) => ["review_ready", "confirmed"].includes(proposal.status)) &&
      !sessionHasUnfinishedAgentDag(session) && getSessionOpenQuestions(session).length === 0 &&
      !session.metadata?.latest_workspace_change_set_id && metadataStringList(session, "missing_artifact_names").length === 0;
    let checkpoint = beginTaskCheckpoint({
      session,
      sourceUserMessageId: userMessage.message_id,
      resumeFrom: resumeSource?.status === "resumable" ? resumeSource : null,
      automaticResume: input.automaticResume === true,
    });
    if (checkpoint.status === "failed") {
      throw Object.assign(new Error("Task checkpoint resume budget was exhausted."), {
        code: "task_checkpoint_resume_limit",
      });
    }
    const runtimeAtTurnStart = buildLongTaskRuntimeState(session, checkpoint);
    checkpoint = updateTaskCheckpointLongTaskRuntime(checkpoint, runtimeAtTurnStart);
    const providerExecutionBudget = conversationProviderExecutionBudget(runtimeAtTurnStart);
    if (resumeSource?.status === "resumable" || cleanupDecisionConsumed) {
      // Continue consumes the previous interruption decision. The new attempt
      // owns the lifecycle now, so a successful result must not inherit the old
      // waiting_human state and get stranded after completion.
      const terminalRecovery = reopenTerminalConversationTask(session);
      session.status = "draft";
      session.metadata = {
        ...getSessionMetadataObject(session),
        pending_decision: null,
        latest_orchestrator_intent: cleanupDecisionConsumed
          ? "task_cleanup_decision_consumed"
          : input.automaticResume
          ? "task_checkpoint_auto_resumed"
          : "task_checkpoint_manually_resumed",
      };
      if (terminalRecovery) saveSession(session, { recovery: true });
    }
    await input.onStarted?.({
      userMessage,
      providerConnectionId: activeConnectionId,
      model: activeModel,
      checkpointId: checkpoint.checkpoint_id,
    });
    // The caller already published a durable retry phase before recursively
    // resuming this Turn. Keep that phase visible while the retry attempt is in
    // flight; replacing it immediately makes the retry counter impossible to
    // observe in Studio.
    if (!input.automaticResume) {
      await input.onPhase?.({
        phase: "understanding",
        summary: "Understanding the request and checking the current Task state",
      });
    }
    const resumeContract = resumeSource?.status === "resumable"
      ? taskCheckpointResumePrompt(checkpoint, typeof input.maxToolRounds === "number"
        ? { remainingToolRounds: input.maxToolRounds - (input.accumulatedToolRounds || 0) }
        : undefined)
      : undefined;
    const reusableCheckpointActions = checkpointReusableConversationActions(input.sessionId, resumeSource);
    const reusableCheckpointActionIds = reusableCheckpointActions.map((action) => action.action_id);
    const resumedDagProposalActions = checkpointSuccessfulDagProposalActions(input.sessionId, resumeSource);
    // dag_propose is never reusable: it is supplied as history only so a
    // resumed Provider turn can see its durable result without re-executing it.
    const resumeToolHistory = checkpointResumeToolHistory([
      ...reusableCheckpointActions,
      ...resumedDagProposalActions,
      ...checkpointSuccessfulWriteActions(input.sessionId, resumeSource),
    ], resumeSource?.provider_state?.reasoning_content);
    // Make the continuation boundary durable before the Provider is called so
    // Activity can explain whether history was native or reconstructed.
    checkpoint = updateTaskCheckpointContinuation(checkpoint, {
      continuation_mode: resumeSource ? "synthetic_replay" : "native",
      reused_action_ids: reusableCheckpointActionIds,
      source_checkpoint_id: resumeSource?.checkpoint_id || null,
      provider_message_format_version: resumeSource ? 1 : null,
    });
    const goalBeforeInterpretation = session.current_goal;
    // Deferred session creation already seeds `current_goal` with the initial
    // user text, then the WebSocket resumes that same message. Treat a
    // user-only session as the first turn so it is not reinterpreted as a
    // follow-up status question (for example, “现在广州天气如何”).
    const hasPriorOrchestratorMessage = listSessionMessages(input.sessionId)
      .some((message) => message.role === "orchestrator");
    const seededGoal = !!userText && (
      !session.current_goal ||
      (input.resumeLatestUser === true && !hasPriorOrchestratorMessage)
    );
    const delegatedAgentTurn = getSessionMetadataObject(session).subagent === true;
    const pinnedRouteProfile = resumeSource
      ? reusableCheckpointRouteProfile({ checkpoint: resumeSource, session })
      : null;
    const currentTurnIsStatusQuery = !delegatedAgentTurn &&
      detectSessionMessageIntentRefined(userText).intent === "ask_status";
    // A caller-supplied completion context is an internal execution hint, not
    // an authority to reinterpret a fresh user message. Recovery and delegated
    // turns have an explicit durable/child contract; ordinary turns must route
    // from the text that was just accepted by this Control Plane.
    const suppliedCapabilityProjection = input.completionContext?.capability_projection;
    const authoritativeTaskEvidence = delegatedAgentTurn && typeof input.completionContext?.requires_web_evidence === "boolean";
    const suppliedCompletionSource = input.completionContext?.source_user_request.trim() || "";
    const delegatedTaskId = getSessionMetadataObject(session).agent_task_id;
    const delegatedTask = delegatedAgentTurn && typeof delegatedTaskId === "string"
      ? getAgentTask(session.workspace_id || "default", delegatedTaskId)
      : null;
    const delegatedCompletionSource = delegatedTask?.objective.trim() || suppliedCompletionSource;
    const checkpointSourceUserText = delegatedAgentTurn && delegatedCompletionSource
      ? delegatedCompletionSource
      : resumeSource
        ? String(listSessionMessages(input.sessionId).find((message) =>
          message.message_id === resumeSource.source_user_message_id,
        )?.content.text || userText).trim() || userText
        : userText;
    const persistedIntent = typeof session.metadata?.latest_orchestrator_intent === "string" && [
      "capture_goal", "clarify", "ask_status", "add_constraint", "ask_draft",
      "ask_plan", "ask_revise", "ask_confirm", "ask_run",
    ].includes(session.metadata.latest_orchestrator_intent)
      ? session.metadata.latest_orchestrator_intent as Awaited<ReturnType<typeof interpretSessionMessage>>["intent"]
      : "add_constraint";
    const persistedOpenQuestions = Array.isArray(session.metadata?.open_questions)
      ? session.metadata.open_questions.filter((item): item is string => typeof item === "string")
      : [];
    const interpretation: Awaited<ReturnType<typeof interpretSessionMessage>> = pinnedRouteProfile && !currentTurnIsStatusQuery
      ? {
          intent: persistedIntent,
          workingGoal: session.current_goal || userText,
          constraintsSummary: typeof session.metadata?.constraints_summary === "string"
            ? session.metadata.constraints_summary
            : null,
          pendingDecision: typeof session.metadata?.pending_decision === "string"
            ? session.metadata.pending_decision
            : null,
          openQuestions: persistedOpenQuestions,
          primaryOpenQuestion: persistedOpenQuestions[0] || null,
          turnText: "Continuing the current Turn from its persisted route and capability profile.",
          shouldAutoDraft: false,
          shouldAutoPlan: false,
          shouldAutoRevise: false,
          reviseInstructions: null,
          shouldMarkRouteStale: false,
          staleReason: null,
          constraintEffect: null,
          orchestrationDecision: structuredClone(pinnedRouteProfile.orchestration_decision),
        }
      : await interpretSessionMessage({
          sessionId: input.sessionId,
          session,
          userText,
          seededGoal,
          signal: input.signal,
        });
    const executionRoutePreference = getTaskExecutionRoutePreference(session);
    // A Task that already delivered a completed Workflow keeps its workflow
    // route preference, but a plain follow-up question about that result is
    // not a new durable plan. Answer it directly with read tools instead of
    // forcing another dag_propose round. An explicit new workflow request, a
    // draft or a revision still goes through the Proposal path.
    const sessionProposals = listSessionDagProposals(input.sessionId);
    const deliveredWorkflowFollowUp = !delegatedAgentTurn &&
      interpretation.orchestrationDecision.requires_dag &&
      !["ask_draft", "ask_revise", "ask_run", "ask_confirm"].includes(interpretation.intent) &&
      !sessionHasUnfinishedAgentDag(session) &&
      sessionProposals.some((proposal) => proposal.compiled_agent_dag_id &&
        getAgentDag(session.workspace_id || "default", proposal.compiled_agent_dag_id)?.status === "completed") &&
      !filterActionableDagProposals(sessionProposals, (dagId) =>
        getAgentDag(session.workspace_id || "default", dagId)?.status || null,
      ).some((proposal) => ["draft", "review_ready", "confirmed"].includes(proposal.status)) &&
      !isExplicitOrchestrationContinuation(userText) &&
      !hasExplicitDurableWorkflowRequest({ missionSpec: null, userText });
    if (deliveredWorkflowFollowUp) {
      interpretation.orchestrationDecision = {
        ...interpretation.orchestrationDecision,
        mode: "direct",
        requires_dag: false,
        turn_execution_shape: "direct",
        reason: "Follow-up on a completed Workflow result is answered directly; no new durable plan was requested.",
      };
    }
    const requiresOrchestration = !delegatedAgentTurn &&
      (interpretation.orchestrationDecision.requires_dag || interpretation.intent === "ask_draft");
    let routeAutoUpgradeNotice: string | null = null;
    if (executionRoutePreference.mode === "direct" && requiresOrchestration) {
      const upgraded = assertTaskExecutionRouteAllowsOrchestration(
        session,
        interpretation.intent === "ask_draft" ? "drafting the requested workflow" : "running the requested durable workflow",
      );
      if (upgraded.upgraded_from_direct) {
        routeAutoUpgradeNotice = /[㐀-鿿]/u.test(userText)
          ? "这个请求需要可恢复的工作流，我已自动切换为自动执行并继续。"
          : "This request needs a recoverable workflow, so I switched this Task to Auto and continued.";
      }
    }
    const providerDagProposalObligation =
      !delegatedAgentTurn &&
      Boolean(interpretation.workingGoal) &&
      (interpretation.intent === "ask_draft" || (interpretation.intent === "ask_revise" &&
        listSessionDagProposals(input.sessionId).some(isEditableDagProposal)) || (
        interpretation.orchestrationDecision.requires_dag &&
        !filterActionableDagProposals(listSessionDagProposals(input.sessionId), (dagId) =>
          getAgentDag(session.workspace_id || "default", dagId)?.status || null
        ).some((proposal) =>
          ["review_ready", "confirmed"].includes(proposal.status)
        )
      ));
    const reviewableResumedDagProposalActions = resumedDagProposalActions.filter(isReviewableDagProposalAction);
    const providerDagProposalRequired = providerDagProposalObligation && !reviewableResumedDagProposalActions.length;
    if (delegatedAgentTurn) {
      // A delegated node prompt often contains words such as "confirm", "review",
      // or "workflow" inside its objective and dependency evidence. Those are task
      // data, not Main Agent conversation commands. Keep delegated turns on the
      // Provider/tool path so they cannot accidentally draft or confirm another DAG.
      interpretation.intent = "add_constraint";
      interpretation.workingGoal = session.current_goal || userText;
      interpretation.constraintsSummary = typeof session.metadata?.constraints_summary === "string"
        ? session.metadata.constraints_summary
        : null;
      interpretation.pendingDecision = null;
      interpretation.openQuestions = [];
      interpretation.primaryOpenQuestion = null;
      interpretation.shouldAutoDraft = false;
      interpretation.shouldAutoPlan = false;
      interpretation.shouldAutoRevise = false;
      interpretation.reviseInstructions = null;
      interpretation.shouldMarkRouteStale = false;
      interpretation.staleReason = null;
      interpretation.constraintEffect = null;
    }
    const metadataBeforePersist = getSessionMetadataObject(session);
    session.current_goal = interpretation.workingGoal;
    session.metadata = {
      ...metadataBeforePersist,
      working_goal: interpretation.workingGoal,
      constraints_summary: interpretation.constraintsSummary,
      open_questions: interpretation.openQuestions,
      pending_decision: interpretation.pendingDecision,
      orchestration_decision: delegatedAgentTurn
        ? metadataBeforePersist.orchestration_decision ?? null
        : interpretation.orchestrationDecision,
      latest_orchestrator_intent: interpretation.intent,
      route_stale: interpretation.shouldMarkRouteStale
        ? true
        : metadataBeforePersist.route_stale === true,
      stale_reason: interpretation.shouldMarkRouteStale
        ? interpretation.staleReason
        : typeof metadataBeforePersist.stale_reason === "string"
          ? metadataBeforePersist.stale_reason
          : null,
    };
    assertTurnLease();
    syncSessionWorkingState(input.sessionId, session);
    saveSession(session);
    const explicitTargetArtifactId =
      input.targetArtifactId?.trim() ||
      (typeof userMessage.content.target_artifact_id === "string"
        ? userMessage.content.target_artifact_id.trim()
        : "");
    const deferredScheduleRequest = shouldCreateDeferredSchedule(session, userText);
    const providerOwnsFileDeliverables = isOrchestrationSession(session) || requiresOrchestration ||
      interpretation.orchestrationDecision.turn_execution_shape === "delegated";
    const fileDeliverableResolution = input.resumeArtifactActionId || deferredScheduleRequest || providerOwnsFileDeliverables
      ? null
      : await resolveConversationFileDeliverable({
          session,
          sessionId: input.sessionId,
          userText,
          explicitTargetArtifactId,
          fetchImpl: options?.conversation?.fetchImpl,
          signal: input.signal,
        });
    const initialFileDeliverableRequest = fileDeliverableResolution?.kind === "request"
      ? fileDeliverableResolution.request
      : null;
    const fileDeliverableRequests = providerOwnsFileDeliverables ? [] : resolveConversationFileDeliverableRequests({
      session,
      sessionId: input.sessionId,
      userText,
      currentRequest: initialFileDeliverableRequest,
    });
    const fileDeliverableRequest = fileDeliverableRequests.length === 1
      ? fileDeliverableRequests[0]
      : MISSING_ARTIFACT_CONTINUATION_PATTERN.test(userText) && fileDeliverableRequests.length === 0
        ? null
        : initialFileDeliverableRequest;
    const fileClarification = fileDeliverableResolution?.kind === "clarification"
      ? fileDeliverableResolution
      : null;
    registerConversationArtifactRequests(input.sessionId, session, fileDeliverableRequests,
      freshRequest && !MISSING_ARTIFACT_CONTINUATION_PATTERN.test(userText));
    if (
      fileDeliverableRequest?.sourceSelectionSource === "latest_generated" &&
      goalBeforeInterpretation &&
      (FILE_REGENERATION_ACTION_PATTERN.test(userText) || FILE_ARTIFACT_QUALITY_REPAIR_PATTERN.test(userText))
    ) {
      session.current_goal = goalBeforeInterpretation;
      session.metadata = {
        ...getSessionMetadataObject(session),
        working_goal: goalBeforeInterpretation,
      };
      syncSessionWorkingState(input.sessionId, session);
      saveSession(session);
    }
    let streamedText = "";
    // Provider text as streamed, the offset where the last tool call began, and
    // the text the Provider wrote after that call (null when no tool ran or
    // nothing followed it).
    let providerDeltaText = "";
    let lastToolBoundaryOffset = 0;
    let closingTurnText: string | null = null;
    let conversationTurnFailed = false;
    let artifactRecoveryToolRounds = 0;
    let conversationEvidence: ConversationProviderEvidence | DeterministicConversationEvidence;
    try {
      if (input.resumeArtifactActionId) {
        const saved = getConversationAction(input.sessionId, input.resumeArtifactActionId);
        if (!saved || saved.workspace_id !== session.workspace_id || !isUnexecutedArtifactAction(saved) ||
          !input.allowedToolNames?.includes(saved.tool_name)) {
          throw Object.assign(new Error("The prepared artifact no longer matches this Task or its allowed tools."), { code: "artifact_resume_invalid" });
        }
        if (input.maxToolRounds !== undefined && (input.accumulatedToolRounds || 0) >= input.maxToolRounds) {
          throw Object.assign(new Error("The prepared artifact requires one remaining tool round."), { code: "conversation_tool_round_limit" });
        }
        artifactRecoveryToolRounds = 1;
        const result = await executeConversationTool({
          session, call: { id: `artifact-resume:${saved.action_id}`, name: saved.tool_name, arguments: structuredClone(saved.arguments) },
          turnRequestId, signal: input.signal, allowedToolNames: input.allowedToolNames,
          onProgress: input.onToolProgress, onDesktopCapability: input.onDesktopCapability,
          createPdfArtifact: request => createConversationPdfArtifact({ session, sessionId: input.sessionId, userText, ...request, signal: input.signal }),
          createDocumentArtifact: request => createConversationDocumentArtifact({ session, sessionId: input.sessionId, userText, ...request, signal: input.signal }),
        });
        if (result.is_error) throw Object.assign(new Error(String(result.content.message || "Artifact recovery failed.")), { code: result.content.code });
        streamedText = `[${String(result.content.output_name)}](${String(result.content.download_url)})`;
        await input.onDelta(streamedText);
        conversationEvidence = { response_source: "deterministic_fallback", fallback_reason: "Rendered the unchanged persisted artifact after authorization recovery; no model request was made." };
      } else if (interpretation.shouldAutoDraft && interpretation.workingGoal) {
        await input.onPhase?.({
          phase: "planning",
          summary: "Matching Agents and building the DAG proposal",
        });
        const drafted = await performSessionDagDraft({
          sessionId: input.sessionId,
          session,
          latestGoal: interpretation.workingGoal,
        });
        const conformance = drafted.proposal.metadata.intent_conformance;
        const conformanceFailed = isPlainObject(conformance) && conformance.status === "failed";
        const conformanceGaps = conformanceFailed && Array.isArray(conformance.gaps)
          ? conformance.gaps.filter((item): item is string => typeof item === "string")
          : [];
        streamedText = /[\u3400-\u9fff]/u.test(userText)
          ? conformanceFailed
            ? `已创建真实 DAG Proposal ${drafted.proposal.proposal_id}，但生成结构与明确需求不一致，当前不可确认或启动：${conformanceGaps.join("；")}`
            : `已创建真实 DAG Proposal ${drafted.proposal.proposal_id}，包含 ${drafted.proposal.dag_definition?.nodes.length || 0} 个节点。它已进入待确认状态，确认后才会编译并启动 Agent DAG。`
          : conformanceFailed
            ? `Created durable DAG Proposal ${drafted.proposal.proposal_id}, but it does not conform to the explicit DAG brief and cannot be confirmed or started: ${conformanceGaps.join("; ")}`
            : `Created durable DAG Proposal ${drafted.proposal.proposal_id} with ${drafted.proposal.dag_definition?.nodes.length || 0} nodes. It is awaiting confirmation before an Agent DAG is compiled and started.`;
        await input.onDelta(streamedText);
        conversationEvidence = {
          response_source: "deterministic_fallback",
          fallback_reason: "Control Plane created the canonical DAG proposal from the resolved orchestration intent.",
        };
      } else if (
        (interpretation.shouldAutoPlan && interpretation.workingGoal) ||
        (interpretation.shouldAutoRevise && interpretation.workingGoal && interpretation.reviseInstructions)
      ) {
        // Plan/route transitions (docs/144 C-09: previously only on the HTTP path).
        const revising = !interpretation.shouldAutoPlan;
        await input.onPhase?.({
          phase: "planning",
          summary: revising ? "Revising the plan from the latest instruction" : "Compiling comparable plan options",
        });
        const transition = revising
          ? await performSessionRevise({
              sessionId: input.sessionId,
              session,
              latestGoal: interpretation.workingGoal!,
              instructions: interpretation.reviseInstructions!,
              appendRequestMessage: false,
            })
          : await performSessionPlan({ sessionId: input.sessionId, session, latestGoal: interpretation.workingGoal! });
        if (transition.ok) {
          Object.assign(session, getSession(input.sessionId) || session);
          streamedText = interpretation.turnText;
        } else {
          const reason = typeof transition.body.message === "string" ? transition.body.message : null;
          streamedText = revising
            ? reason ? `I could not revise the plan yet. ${reason}` : "I could not revise the plan yet from the current thread state."
            : reason ? `I could not compile a plan yet. ${reason}` : "I could not compile a plan yet from the current thread state.";
          session.metadata = {
            ...getSessionMetadataObject(session),
            pending_decision: revising
              ? "Create or refresh a plan revision first, then apply the next revise instruction."
              : "Tighten the brief or draft the workflow again before compiling the next plan options.",
            latest_orchestrator_intent: interpretation.intent,
            failed_transition: revising ? "revise" : "plan",
            failed_transition_code: isPlainObject(transition.body) && typeof transition.body.code === "string" ? transition.body.code : null,
          };
        }
        await input.onDelta(streamedText);
        conversationEvidence = {
          response_source: "deterministic_fallback",
          fallback_reason: "Control Plane applied the plan transition resolved from the conversation intent.",
        };
      } else if (interpretation.intent === "ask_status") {
        // Durable orchestration state (a DAG Proposal or Agent DAG) is reported
        // from its record; a Task still on the plan/route model gets the
        // narrative status that explains its route and next step.
        const hasDurableOrchestration = listSessionDagProposals(input.sessionId).length > 0 ||
          listAgentDags(session.workspace_id || "default", input.sessionId).length > 0;
        streamedText = hasDurableOrchestration
          ? buildAuthoritativeConversationStatus(input.sessionId, userText)
          : buildSessionConversationReply({ session, sessionId: input.sessionId, userText, seededGoal });
        await input.onDelta(streamedText);
        conversationEvidence = {
          response_source: "deterministic_fallback",
          fallback_reason: "Control Plane returned authoritative persisted orchestration state.",
        };
      } else if (interpretation.intent === "ask_confirm") {
        const proposals = listSessionDagProposals(input.sessionId);
        const latestProposalId = typeof session.metadata?.latest_proposal_id === "string"
          ? session.metadata.latest_proposal_id
          : null;
        const proposal = proposals.find((candidate) =>
          candidate.proposal_id === latestProposalId &&
          candidate.status === "review_ready"
        ) || proposals.find((candidate) =>
          candidate.status === "review_ready"
        ) || null;
        const routeTarget = proposal ? null : resolveSessionConfirmationTarget(input.sessionId, session);
        if (proposal) {
          streamedText = /[\u3400-\u9fff]/u.test(userText)
            ? `Proposal ${proposal.proposal_id} 已准备好。请在 Proposal 审批界面使用该 Proposal ID 执行明确确认；聊天中的“确认”“好的”等短语不会启动 DAG。`
            : `Proposal ${proposal.proposal_id} is ready. Confirm this exact Proposal ID with the Proposal approval action; conversational short phrases such as “confirm” or “okay” never start a DAG.`;
        } else if (routeTarget?.available && routeTarget.revision !== null && routeTarget.option !== null) {
          // A plan route (not a DAG) is locked, never started, by a chat confirmation;
          // running it remains a separate, strictly validated step.
          lockSessionPlanRoute(session, routeTarget, interpretation);
          streamedText = routeTarget.alreadyConfirmed
            ? `Plan v${routeTarget.revision} / ${routeTarget.option} was already confirmed and stays locked for execution.`
            : `Confirmed plan v${routeTarget.revision} / ${routeTarget.option}. The execution source is now locked for this thread.`;
        } else if (routeTarget?.blocked === "stale") {
          streamedText = `I did not confirm the current route because the latest instruction made it stale. ${getSessionRouteStaleState(input.sessionId, session).staleReason || "Revise the route first."}`;
          session.metadata = {
            ...getSessionMetadataObject(session),
            pending_decision: "Revise the route so the confirmed execution source matches the latest brief.",
            latest_orchestrator_intent: interpretation.intent,
          };
        } else {
          streamedText = /[\u3400-\u9fff]/u.test(userText)
            ? "当前没有待确认的 DAG Proposal。请先生成工作流 Proposal。"
            : "There is no review-ready DAG Proposal to confirm. Create a workflow Proposal first.";
          session.status = "waiting_human";
          session.metadata = {
            ...getSessionMetadataObject(session),
            pending_decision: "Create a DAG Proposal before confirmation.",
            latest_orchestrator_intent: "dag_proposal_missing",
          };
        }
        await input.onDelta(streamedText);
        conversationEvidence = {
          response_source: "deterministic_fallback",
          fallback_reason: "Control Plane requires the explicit Proposal approval action instead of inferring approval from conversational text.",
        };
      } else if (interpretation.intent === "ask_run" && interpretation.workingGoal) {
        await input.onPhase?.({
          phase: "starting",
          summary: "Validating execution prerequisites and starting the DAG",
        });
        const started = await performSessionRun({
          sessionId: input.sessionId,
          session,
          latestGoal: interpretation.workingGoal,
          validationMode: "strict",
        });
        if (!started.ok) {
          const strictBlock = started.status === 409 && started.body.code === "run_validation_failed";
          streamedText = /[\u3400-\u9fff]/u.test(userText)
            ? `未启动 DAG：${String(started.body.message || "执行条件尚未满足。")} `
            : strictBlock
              ? "I did not open the run because strict validation still blocks execution. Revise the plan or run an explicitly selected option after clearing the warnings."
              : `I could not open the run yet. ${String(started.body.message || "Execution prerequisites are not satisfied.")}`;
          session.status = "waiting_human";
          session.metadata = {
            ...getSessionMetadataObject(session),
            pending_decision: strictBlock
              ? "Revise the route or clear the remaining warnings before opening a strict run."
              : "Confirm a valid route and reopen execution when the thread is ready.",
            failed_transition: "run",
            failed_transition_code: isPlainObject(started.body) && typeof started.body.code === "string" ? started.body.code : null,
          };
        } else {
          const refreshed = getSession(input.sessionId);
          const dagId = typeof refreshed?.metadata?.latest_agent_dag_id === "string"
            ? refreshed.metadata.latest_agent_dag_id
            : null;
          streamedText = /[\u3400-\u9fff]/u.test(userText)
            ? `已启动真实 Agent DAG${dagId ? ` ${dagId}` : ""}。${buildAuthoritativeConversationStatus(input.sessionId, userText)}`
            : `Started the durable Agent DAG${dagId ? ` ${dagId}` : ""}. ${buildAuthoritativeConversationStatus(input.sessionId, userText)}`;
        }
        await input.onDelta(streamedText);
        conversationEvidence = {
          response_source: "deterministic_fallback",
          fallback_reason: "Control Plane executed the confirmed route from durable state.",
        };
      } else if (fileClarification) {
        streamedText = fileClarification.message;
        await input.onDelta(streamedText);
        conversationEvidence = {
          response_source: "deterministic_fallback",
          fallback_reason: "The source file target was missing or ambiguous.",
        };
        session.status = "waiting_human";
        session.metadata = {
          ...getSessionMetadataObject(session),
          pending_decision: "Select an explicit source file from Workboard.",
          latest_orchestrator_intent: "file_target_clarification",
          file_target_candidate_ids: fileClarification.candidateArtifactIds,
        };
      } else if (fileDeliverableRequests.length > 1) {
        const workerRequests = fileDeliverableRequests.filter((request) => request.outputFormat === "worker");
        const batchNames = fileDeliverableRequests.map((request) => request.outputName);
        const initialEvidence = {
          response_source: "deterministic_fallback" as const,
          fallback_reason: workerRequests.length
            ? "The multi-file deliverable includes outputs governed by the sandboxed Artifact Worker."
            : "The request was deterministically expanded into multiple file deliverables.",
        };
        conversationEvidence = initialEvidence;
        const workerArguments = {
          batch: true,
          outputs: workerRequests.map((request) => ({
            output_name: request.outputName,
            output_mime_type: request.mimeType,
            operation: request.operation,
            source_attachment_id: request.sourceAttachmentId || null,
            source_name: request.sourceName || null,
          })),
        };
        const workerAction = workerRequests.length
          ? createConversationAction({
              workspaceId: session.workspace_id || "default",
              sessionId: input.sessionId,
              toolCallId: `artifact_worker_batch_${checkpoint.checkpoint_id}`,
              toolName: "artifact_worker_run",
              turnRequestId,
              arguments: workerArguments,
              riskLevel: "T2",
              executor: "runtime-worker",
            })
          : null;
        const emitBatchProgress = async (
          status: "running" | "pending_approval" | "succeeded" | "failed",
          summary: string,
        ) => {
          if (!workerAction) return;
          try {
            await input.onToolProgress?.({
              action_id: workerAction.action_id,
              tool_call_id: workerAction.tool_call_id,
              tool_name: workerAction.tool_name,
              risk_level: workerAction.risk_level,
              status,
              summary,
            });
          } catch {
            // Progress is observational and never changes execution state.
          }
        };
        let approvedAction = workerAction;
        let batchCanExecute = true;
        if (workerAction && artifactWorkspaceAuthorization(session)) {
          approvedAction = authorizeArtifactActionForWorkspace(workerAction, artifactWorkspaceAuthorization(session)!);
        } else if (workerAction) {
          await emitBatchProgress("running", "Preparing multi-file Artifact Worker batch");
          markConversationActionPendingApproval(workerAction, {
            type: "capability.approve",
            capability_id: "artifact_worker_run",
            executor: "worker",
            risk_level: "T2",
            arguments: workerArguments,
          });
          await emitBatchProgress("pending_approval", `Generating ${workerRequests.length} binary file(s) requires one-time confirmation`);
          if (!input.onDesktopCapability) {
            batchCanExecute = false;
            streamedText = /[\u3400-\u9fff]/u.test(userText)
              ? `已规划生成 ${batchNames.join("、")}，其中二进制文件需要沙盒 Artifact Worker。请在桌面端重试并确认本次批量操作。`
              : `Planned outputs: ${batchNames.join(", ")}. The binary files require the sandboxed Artifact Worker; retry from Desktop and approve the batch.`;
            await input.onDelta(streamedText);
            session.status = "waiting_human";
            session.metadata = {
              ...getSessionMetadataObject(session),
              pending_decision: "Approve the one-time multi-file Artifact Worker action from My Mate Desktop.",
              latest_orchestrator_intent: "artifact_worker_batch_approval_required",
              requested_artifact_names: batchNames,
              requested_artifact_worker_status: "pending_approval",
              latest_artifact_worker_action_id: workerAction.action_id,
            };
          } else {
            await input.onDesktopCapability({
              action_id: workerAction.action_id,
              session_id: input.sessionId,
              type: "capability.approve",
              capability_id: "artifact_worker_run",
              executor: "worker",
              risk_level: "T2",
              arguments: workerArguments,
            });
            approvedAction = getConversationAction(input.sessionId, workerAction.action_id);
            if (approvedAction?.status === "failed") {
              batchCanExecute = false;
              streamedText = /[\u3400-\u9fff]/u.test(userText)
                ? `本次多文件生成未执行：Artifact Worker 批量授权已取消。`
                : "The multi-file generation was not executed because Artifact Worker approval was cancelled.";
              await input.onDelta(streamedText);
              await emitBatchProgress("failed", "Artifact Worker batch approval was denied");
              session.status = "waiting_human";
              session.metadata = {
                ...getSessionMetadataObject(session),
                pending_decision: "Retry and approve the multi-file Artifact Worker action when ready.",
                latest_orchestrator_intent: "artifact_worker_batch_denied",
                requested_artifact_names: batchNames,
                requested_artifact_worker_status: "denied",
                latest_artifact_worker_action_id: workerAction.action_id,
              };
            } else if (approvedAction?.status !== "running" || approvedAction.result?.approved !== true) {
              throw Object.assign(new Error("Desktop did not return a verified Artifact Worker batch approval."), {
                code: "desktop_approval_unattested",
              });
            }
          }
        }
        if (batchCanExecute) {
          try {
            const assistantMessages: SessionMessageRecord[] = [];
            const workerArtifactIds: string[] = [];
            const preparedText = new Map<ConversationFileDeliverableRequest, {
              file: ParsedConversationFile;
              evidence: ConversationProviderEvidence;
              semanticRepairRounds: number;
            }>();
            let workerPreflightComplete = false;
            let latestProviderEvidence: ConversationProviderEvidence | undefined;
            const shareDocumentContent = workerRequests.length > 1 && workerRequests.every((request) =>
              !request.sourceAttachmentId &&
              request.operation === "transform" &&
              ["doc", "docx", "pdf"].includes(path.extname(request.outputName).slice(1).toLocaleLowerCase()),
            );
            let sharedGeneratedContent: {
              content: string;
              evidence: ConversationProviderEvidence | typeof initialEvidence;
              semanticRepairRounds: number;
            } | null = null;
            // Publishing a workspace-backed file closes its write transaction; collect this batch first.
            for (const request of fileDeliverableRequests.filter((item) => item.outputFormat !== "worker")) {
              assertTurnLease();
              const generated = await generateConversationFileDeliverable({
                session, sessionId: input.sessionId, request, turnRequestId, signal: input.signal,
              });
              if (!generated.file) throw new ArtifactWorkerError("artifact_content_incomplete", `The model did not provide complete content for ${request.outputName}.`);
              preparedText.set(request, { file: generated.file, evidence: generated.evidence, semanticRepairRounds: generated.semanticRepairRounds });
            }
            const prepareWorker = async (request: ConversationFileDeliverableRequest) => {
              if (!workerPreflightComplete) {
                await emitBatchProgress("running", "Checking Docker and Artifact Worker image");
                const preflightArtifactWorker = options?.artifactWorker?.preflight ||
                  (options?.artifactWorker?.run ? async () => {} : checkArtifactWorkerAvailability);
                await preflightArtifactWorker();
                workerPreflightComplete = true;
              }
              const generated = await prepareConversationArtifactWorkerDeliverable({
                session,
                sessionId: input.sessionId,
                userText,
                request,
                turnRequestId,
                signal: input.signal,
                initialEvidence,
                sharedGeneratedContent: shareDocumentContent ? sharedGeneratedContent : null,
                onProgress: async (summary) => emitBatchProgress("running", summary),
              });
              if (shareDocumentContent && !sharedGeneratedContent) {
                sharedGeneratedContent = {
                  content: generated.generatedContent,
                  evidence: generated.evidence,
                  semanticRepairRounds: generated.semanticRepairRounds,
                };
              }
              return generated;
            };
            const preparedWorkers = new Map<ConversationFileDeliverableRequest, Awaited<ReturnType<typeof prepareWorker>>>();
            if ([...preparedText.values()].some((item) => item.file.workspace)) {
              for (const request of workerRequests) {
                assertTurnLease();
                preparedWorkers.set(request, await prepareWorker(request));
              }
            }
            for (const request of fileDeliverableRequests) {
              if (request.outputFormat === "worker") {
                const generated = preparedWorkers.get(request) || await prepareWorker(request);
                assertTurnLease();
                const persisted = await persistConversationArtifactWorkerDeliverable({
                  session,
                  sessionId: input.sessionId,
                  userText,
                  request,
                  result: generated.result,
                  actionId: workerAction?.action_id || `artifact_worker_batch_${checkpoint.checkpoint_id}`,
                  evidence: generated.evidence,
                  semanticRepairRounds: generated.semanticRepairRounds,
                });
                assistantMessages.push(persisted.assistantMessage);
                await input.onDelta(
                  `${assistantMessages.length > 1 ? "\n\n" : ""}${String(persisted.assistantMessage.content.text || "")}`,
                );
                workerArtifactIds.push(persisted.artifactId);
                if (generated.evidence.response_source === "provider") latestProviderEvidence = generated.evidence;
              } else {
                const generated = preparedText.get(request);
                if (!generated) throw new Error(`Prepared content is missing for ${request.outputName}.`);
                assertTurnLease();
                const persisted = await persistConversationFileDeliverable({
                  session, sessionId: input.sessionId, userText, request, ...generated,
                });
                assistantMessages.push(persisted);
                await input.onDelta(`${assistantMessages.length > 1 ? "\n\n" : ""}${String(persisted.content.text || "")}`);
                latestProviderEvidence = generated.evidence;
              }
            }
            if (workerAction && approvedAction) {
              assertTurnLease();
              completeConversationAction({
                action: approvedAction,
                result: {
                  ok: true,
                  approved: true,
                  desktop_attested: true,
                  batch: true,
                  output_names: batchNames,
                  artifact_ids: workerArtifactIds,
                },
              });
              await emitBatchProgress("succeeded", "All Artifact Worker outputs were generated and verified");
            }
            const lastAssistantMessage = assistantMessages.at(-1)!;
            const combinedText = assistantMessages.map((message) => String(message.content.text || "")).join("\n\n");
            updateConversationArtifactDeliveryState({
              sessionId: input.sessionId,
              session,
              requestedNames: batchNames,
              metadata: {
                open_questions: [],
                pending_decision: `Review or download ${batchNames.join(", ")}.`,
                requested_artifact_worker_status: workerRequests.length ? "completed" : undefined,
                latest_artifact_worker_action_id: workerAction?.action_id || undefined,
              },
            });
            assertTurnLease();
            const completedCheckpoint = transitionArtifactDeliveryCheckpoint({
              checkpoint,
              session,
              sourceAssistantMessageId: lastAssistantMessage.message_id,
              progressSummary: combinedText,
              completedDetail: `All ${batchNames.length} requested file deliverables were persisted.`,
              providerEvidence: latestProviderEvidence,
            });
            updateTaskCheckpointLongTaskRuntime(
              completedCheckpoint,
              buildLongTaskRuntimeState(session, completedCheckpoint, {
                evidence: latestProviderEvidence,
                messageId: lastAssistantMessage.message_id,
              }),
            );
            return {
              session: buildSessionSummary(input.sessionId) || session,
              assistantMessage: lastAssistantMessage,
            };
          } catch (error) {
            const exposed = error instanceof ArtifactWorkerError;
            const code = exposed
              ? error.code
              : error && typeof error === "object" && "code" in error
                ? String((error as { code?: unknown }).code || "multi_artifact_failed")
                : "multi_artifact_failed";
            if (workerAction && approvedAction?.status === "running") {
              completeConversationAction({
                action: approvedAction,
                result: {
                  ok: false,
                  approved: true,
                  desktop_attested: true,
                  batch: true,
                  code,
                  message: exposed ? error.message : "The multi-file deliverable batch could not complete safely.",
                },
                errorCode: code,
              });
              await emitBatchProgress("failed", "Multi-file Artifact Worker batch failed");
            }
            streamedText = /[\u3400-\u9fff]/u.test(userText)
              ? `多文件生成未完成：${error instanceof Error ? error.message : "产出物生成或校验失败。"}`
              : `Multi-file generation did not complete: ${error instanceof Error ? error.message : "artifact generation or validation failed."}`;
            await input.onDelta(streamedText);
            conversationEvidence = initialEvidence;
            session.status = "waiting_human";
            session.metadata = {
              ...getSessionMetadataObject(session),
              pending_decision: "Fix the failed multi-file output and retry the incomplete batch.",
              latest_orchestrator_intent: "deliver_files_incomplete",
              requested_artifact_names: batchNames,
              requested_artifact_worker_status: workerRequests.length ? "failed" : undefined,
              latest_artifact_worker_action_id: workerAction?.action_id || undefined,
              latest_artifact_worker_error_code: code,
            };
          }
        }
      } else if (fileDeliverableRequest) {
        if (fileDeliverableRequest.outputFormat === "worker") {
          const workerArguments = {
            output_name: fileDeliverableRequest.outputName,
            output_mime_type: fileDeliverableRequest.mimeType,
            operation: fileDeliverableRequest.operation,
            source_attachment_id: fileDeliverableRequest.sourceAttachmentId || null,
            source_name: fileDeliverableRequest.sourceName || null,
          };
          const workerAction = createConversationAction({
            workspaceId: session.workspace_id || "default",
            sessionId: input.sessionId,
            toolCallId: `artifact_worker_${checkpoint.checkpoint_id}`,
            toolName: "artifact_worker_run",
            turnRequestId,
            arguments: workerArguments,
            riskLevel: "T2",
            executor: "runtime-worker",
          });
          const emitWorkerProgress = async (
            status: "running" | "pending_approval" | "succeeded" | "failed",
            summary: string,
          ) => {
            try {
              await input.onToolProgress?.({
                action_id: workerAction.action_id,
                tool_call_id: workerAction.tool_call_id,
                tool_name: workerAction.tool_name,
                risk_level: workerAction.risk_level,
                status,
                summary,
              });
            } catch {
              // Progress is observational and never changes execution state.
            }
          };
          await emitWorkerProgress("running", "Preparing sandboxed Artifact Worker");
          const artifactGrant = artifactWorkspaceAuthorization(session);
          if (artifactGrant) authorizeArtifactActionForWorkspace(workerAction, artifactGrant);
          else markConversationActionPendingApproval(workerAction, {
            type: "capability.approve",
            capability_id: "artifact_worker_run",
            executor: "worker",
            risk_level: "T2",
            arguments: workerArguments,
          });
          if (!artifactGrant) await emitWorkerProgress("pending_approval", "Artifact generation requires one-time confirmation");
          conversationEvidence = {
            response_source: "deterministic_fallback",
            fallback_reason: "The binary deliverable is governed by the sandboxed Artifact Worker.",
          };
          if (!input.onDesktopCapability && !artifactGrant) {
            streamedText = /[\u3400-\u9fff]/u.test(userText)
              ? `已准备通过沙盒 Artifact Worker 生成 ${fileDeliverableRequest.outputName}，但当前连接没有 Desktop 授权通道。请在桌面端重试并确认本次 Worker 操作。`
              : `The sandboxed Artifact Worker is ready to generate ${fileDeliverableRequest.outputName}, but this connection has no Desktop approval channel. Retry from Desktop and approve the one-time Worker action.`;
            await input.onDelta(streamedText);
            session.status = "waiting_human";
            session.metadata = {
              ...getSessionMetadataObject(session),
              pending_decision: "Approve the one-time Artifact Worker action from My Mate Desktop.",
              latest_orchestrator_intent: "artifact_worker_approval_required",
              requested_artifact_name: fileDeliverableRequest.outputName,
              requested_artifact_mime_type: fileDeliverableRequest.mimeType,
              requested_artifact_worker_status: "pending_approval",
              latest_artifact_worker_action_id: workerAction.action_id,
            };
          } else {
            if (!artifactGrant) await input.onDesktopCapability!({
              action_id: workerAction.action_id,
              session_id: input.sessionId,
              type: "capability.approve",
              capability_id: "artifact_worker_run",
              executor: "worker",
              risk_level: "T2",
              arguments: workerArguments,
            });
            const approvedAction = getConversationAction(input.sessionId, workerAction.action_id);
            if (approvedAction?.status === "failed") {
              streamedText = /[\u3400-\u9fff]/u.test(userText)
                ? `本次 ${fileDeliverableRequest.outputName} 生成未执行：Artifact Worker 授权已取消。`
                : `${fileDeliverableRequest.outputName} was not generated because the Artifact Worker approval was cancelled.`;
              await input.onDelta(streamedText);
              await emitWorkerProgress("failed", "Artifact Worker approval was denied");
              session.status = "waiting_human";
              session.metadata = {
                ...getSessionMetadataObject(session),
                pending_decision: "Retry and approve the Artifact Worker action when ready.",
                latest_orchestrator_intent: "artifact_worker_denied",
                requested_artifact_name: fileDeliverableRequest.outputName,
                requested_artifact_worker_status: "denied",
                latest_artifact_worker_action_id: workerAction.action_id,
              };
            } else {
              if (approvedAction?.status !== "running" || approvedAction.result?.approved !== true) {
                throw Object.assign(new Error("Desktop did not return a verified Artifact Worker approval."), {
                  code: "desktop_approval_unattested",
                });
              }
              await emitWorkerProgress("running", "Checking Docker and Artifact Worker image");
              try {
                const preflightArtifactWorker = options?.artifactWorker?.preflight ||
                  (options?.artifactWorker?.run ? async () => {} : checkArtifactWorkerAvailability);
                await preflightArtifactWorker();
                const sourceAttachment = fileDeliverableRequest.sourceAttachmentId
                  ? listSessionAttachments(input.sessionId).find(
                      (attachment) => attachment.attachment_id === fileDeliverableRequest.sourceAttachmentId,
                    ) || null
                  : null;
                const sourceContent = sourceAttachment
                  ? conversationFileBinaryContent(input.sessionId, sourceAttachment)
                  : null;
                const deterministicConversion = !!sourceAttachment && FILE_CONVERSION_ACTION_PATTERN.test(userText);
                const rerenderRequested = !!sourceAttachment && (
                  FILE_REGENERATION_ACTION_PATTERN.test(userText) ||
                  FILE_ARTIFACT_QUALITY_REPAIR_PATTERN.test(userText)
                );
                const preferSourceConversion = deterministicConversion && !!sourceAttachment &&
                  canPreferArtifactSourceConversion(sourceAttachment.name, fileDeliverableRequest.outputName);
                const persistedSourceText = sourceAttachment
                  ? conversationFileContent(sourceAttachment).replaceAll("\0", "").trim()
                  : "";
                const inlineSource = !sourceAttachment && /\.(?:pdf|docx)$/iu.test(fileDeliverableRequest.outputName)
                  ? verbatimMarkdownContent(userText) : null;
                const deterministicRerender = Boolean(inlineSource) || rerenderRequested && persistedSourceText.length >= 16;
                let generatedContent = inlineSource || persistedSourceText;
                const executeArtifactWorker = options?.artifactWorker?.run || runArtifactWorker;
                let extractedSourceContent: string | null = null;
                let semanticRepairRounds = 0;
                let workerEvidence: ConversationProviderEvidence | {
                  response_source: "deterministic_fallback";
                  fallback_reason: string;
                } = conversationEvidence;
                if (!deterministicConversion && !deterministicRerender) {
                  if (sourceAttachment && !rerenderRequested && !generatedContent.trim() && sourceContent?.length) {
                    await emitWorkerProgress("running", "Extracting source content in Artifact Worker");
                    const extracted = await executeArtifactWorker({
                      signal: input.signal,
                      outputName: sourceAttachment.name,
                      sourceName: sourceAttachment.name,
                      sourceContent,
                      preferSourceConversion: true,
                      title: path.basename(sourceAttachment.name, path.extname(sourceAttachment.name)),
                    });
                    extractedSourceContent = extracted.extractedText;
                    if (!extractedSourceContent.trim()) {
                      throw new ArtifactWorkerError(
                        "artifact_source_extraction_empty",
                        "Artifact Worker could not extract readable text from the binary source.",
                      );
                    }
                  }
                  await emitWorkerProgress("running", "Generating structured artifact content with the model");
                  const generated = await generateConversationFileDeliverable({
                    session,
                    sessionId: input.sessionId,
                    request: fileDeliverableRequest,
                    sourceContentOverride: extractedSourceContent,
                    turnRequestId,
                    signal: input.signal,
                  });
                  if (!generated.file) {
                    throw new ArtifactWorkerError(
                      "artifact_content_incomplete",
                      "The model did not provide complete source content for the Artifact Worker.",
                    );
                  }
                  generatedContent = generated.file.content;
                  semanticRepairRounds = generated.semanticRepairRounds;
                  workerEvidence = generated.evidence;
                }
                await emitWorkerProgress("running", "Rendering and validating artifact in Docker");
                const workerResult = await executeArtifactWorker({
                  signal: input.signal,
                  outputName: fileDeliverableRequest.outputName,
                  content: generatedContent,
                  sourceName: sourceAttachment?.name || null,
                  sourceContent,
                  preferSourceConversion,
                  title: path.basename(
                    fileDeliverableRequest.outputName,
                    path.extname(fileDeliverableRequest.outputName),
                  ),
                });
                assertTurnLease();
                const persisted = await persistConversationArtifactWorkerDeliverable({
                  session,
                  sessionId: input.sessionId,
                  userText,
                  request: fileDeliverableRequest,
                  result: workerResult,
                  actionId: workerAction.action_id,
                  evidence: workerEvidence,
                  semanticRepairRounds,
                });
                assertTurnLease();
                completeConversationAction({
                  action: approvedAction,
                  result: {
                    ok: true,
                    approved: true,
                    desktop_attested: true,
                    artifact_id: persisted.artifactId,
                    output_name: workerResult.outputName,
                    mime_type: workerResult.mimeType,
                    size_bytes: workerResult.content.byteLength,
                    sha256: workerResult.sha256,
                    worker_version: workerResult.workerVersion,
                    validation: workerResult.validation,
                  },
                });
                await emitWorkerProgress("succeeded", "Artifact generated and verified");
                assertTurnLease();
                const completedCheckpoint = transitionArtifactDeliveryCheckpoint({
                  checkpoint,
                  session,
                  sourceAssistantMessageId: persisted.assistantMessage.message_id,
                  progressSummary: String(persisted.assistantMessage.content.text || "Artifact Worker completed."),
                  completedDetail: "The sandboxed Artifact Worker generated and verified the requested file.",
                  providerEvidence: workerEvidence.response_source === "provider" ? workerEvidence : undefined,
                });
                updateTaskCheckpointLongTaskRuntime(
                  completedCheckpoint,
                  buildLongTaskRuntimeState(session, completedCheckpoint, {
                    evidence: workerEvidence.response_source === "provider" ? workerEvidence : null,
                    messageId: persisted.assistantMessage.message_id,
                  }),
                );
                await input.onDelta(String(persisted.assistantMessage.content.text || ""));
                return {
                  session: buildSessionSummary(input.sessionId) || session,
                  assistantMessage: persisted.assistantMessage,
                };
              } catch (error) {
                const exposed = error instanceof ArtifactWorkerError;
                const code = exposed ? error.code : "artifact_worker_failed";
                const recoverableWorkerEnvironmentFailure = exposed && [
                  "artifact_worker_image_unavailable",
                  "artifact_worker_docker_unavailable",
                  "artifact_worker_registry_unavailable",
                ].includes(code);
                completeConversationAction({
                  action: approvedAction,
                  result: {
                    ok: false,
                    approved: true,
                    desktop_attested: true,
                    code,
                    message: exposed
                      ? error.message
                      : "The sandboxed Artifact Worker could not complete safely.",
                  },
                  errorCode: code,
                });
                await emitWorkerProgress("failed", "Artifact Worker failed validation or execution");
                streamedText = /[\u3400-\u9fff]/u.test(userText)
                  ? `Artifact Worker 未能生成 ${fileDeliverableRequest.outputName}：${exposed ? error.message : "沙盒执行或产出物校验失败。"}`
                  : `Artifact Worker could not generate ${fileDeliverableRequest.outputName}: ${exposed ? error.message : "sandbox execution or artifact validation failed."}`;
                await input.onDelta(streamedText);
                session.status = recoverableWorkerEnvironmentFailure ? "waiting_human" : "failed";
                session.metadata = {
                  ...getSessionMetadataObject(session),
                  pending_decision: recoverableWorkerEnvironmentFailure
                    ? "Fix the Artifact Worker environment, then retry the artifact."
                    : "Retry the artifact after fixing the reported Worker error.",
                  latest_orchestrator_intent: recoverableWorkerEnvironmentFailure
                    ? "artifact_worker_preflight_failed"
                    : "artifact_worker_failed",
                  requested_artifact_name: fileDeliverableRequest.outputName,
                  requested_artifact_worker_status: "failed",
                  latest_artifact_worker_action_id: workerAction.action_id,
                  latest_artifact_worker_error_code: code,
                  // A failed Worker has not produced a verifiable output. The
                  // request must be retried explicitly after the environment
                  // or content problem is fixed; it is never an implicit
                  // "generate remaining files" continuation.
                  missing_artifact_names: [],
                };
              }
            }
          }
        } else {
          const generated = await generateConversationFileDeliverable({
            session,
            sessionId: input.sessionId,
            request: fileDeliverableRequest,
            turnRequestId,
            signal: input.signal,
          });
          if (generated.file) {
            assertTurnLease();
            const assistantMessage = await persistConversationFileDeliverable({
              session,
              sessionId: input.sessionId,
              userText,
              request: fileDeliverableRequest,
              file: generated.file,
              evidence: generated.evidence,
              semanticRepairRounds: generated.semanticRepairRounds,
            });
            assertTurnLease();
            const completedCheckpoint = transitionArtifactDeliveryCheckpoint({
              checkpoint,
              session,
              sourceAssistantMessageId: assistantMessage.message_id,
              progressSummary: String(assistantMessage.content.text || "File deliverable completed."),
              completedDetail: "The requested file deliverable was persisted.",
              providerEvidence: generated.evidence,
            });
            updateTaskCheckpointLongTaskRuntime(
              completedCheckpoint,
              buildLongTaskRuntimeState(session, completedCheckpoint, {
                evidence: generated.evidence,
                messageId: assistantMessage.message_id,
              }),
            );
            await input.onDelta(String(assistantMessage.content.text || ""));
            await runBackgroundMemoryReviewFailOpen(input.sessionId, {
              fetchImpl: options?.conversation?.fetchImpl,
              signal: input.signal,
              trigger: "task_completion",
              triggerId: assistantMessage.message_id,
            });
            return {
              session: buildSessionSummary(input.sessionId) || session,
              assistantMessage,
            };
          }
          streamedText = generated.failureReason
            ? generated.failureReason
            : /[\u3400-\u9fff]/u.test(userText)
              ? "模型连续返回了说明性回复，但没有提供完整文件内容。本轮保持未完成，请重试文件生成。"
              : "The model repeatedly returned explanatory text without the complete file. This task remains incomplete; retry file generation.";
          await input.onDelta(streamedText);
          conversationEvidence = generated.evidence;
          session.status = "waiting_human";
          session.metadata = {
            ...getSessionMetadataObject(session),
            pending_decision: "Retry the incomplete file deliverable.",
            latest_orchestrator_intent: "deliver_file_incomplete",
          };
        }
      } else {
        if (!input.automaticResume) {
          await input.onPhase?.({
            phase: "responding",
            summary: "The selected model is working on the response",
          });
        }
        const remainingToolRounds = typeof input.maxToolRounds === "number"
          ? Math.max(0, Math.floor(input.maxToolRounds) - (input.accumulatedToolRounds || 0))
          : undefined;
        if (remainingToolRounds === 0) {
          throw Object.assign(new Error("Conversation Agent reached the caller tool round limit."), {
            code: "conversation_tool_round_limit",
          });
        }
        const providerDagOrchestrationContext = providerDagProposalRequired
          ? await buildProviderDagProposalContext(session, interpretation.workingGoal || userText)
          : undefined;
        const providerDagResponseContract = providerDagProposalRequired
          ? [
              resumeContract,
              PROVIDER_DAG_RESPONSE_CONTRACT,
            ].filter(Boolean).join("\n\n")
          : resumeContract;
        const allProviderToolNames = getConversationToolDefinitions(
          session.workspace_id || "default",
          input.allowedToolNames,
        ).map((tool) => tool.name);
        const existingDagProposals = filterActionableDagProposals(listSessionDagProposals(input.sessionId), (dagId) =>
          getAgentDag(session.workspace_id || "default", dagId)?.status || null,
        );
        // Per-turn execution shape, threaded separately from the legacy mode so
        // that Auto can reach `delegated` without being collapsed to direct.
        // Legacy persisted decisions predate the field; map them by mode.
        const turnExecutionShape = executionShapeFromDecision(interpretation.orchestrationDecision);
        const capabilityProjection = delegatedAgentTurn && suppliedCapabilityProjection
          ? restoreCheckpointCapabilityProjection({ capability_projection: suppliedCapabilityProjection }, allProviderToolNames)
          : pinnedRouteProfile
          ? restoreCheckpointCapabilityProjection(pinnedRouteProfile, allProviderToolNames)
          : resumeSource || input.automaticResume
            ? projectConversationCapabilities({
                message: checkpointSourceUserText,
                mode: "direct",
                requiresDag: false,
                isCheckpointResume: true,
                callerAllowedToolNames: allProviderToolNames,
              })
          : delegatedAgentTurn
            ? projectConversationCapabilities({
                message: checkpointSourceUserText,
                mode: "delegated",
                requiresDag: false,
                callerAllowedToolNames: allProviderToolNames,
              })
          : deferredScheduleRequest
            ? projectConversationCapabilities({
                message: checkpointSourceUserText,
                mode: "direct",
                requiresDag: false,
                deferredSchedule: true,
                callerAllowedToolNames: allProviderToolNames,
              })
          : projectConversationCapabilities({
              message: checkpointSourceUserText,
              mode: delegatedAgentTurn ? "delegated" : turnExecutionShape === "direct" ? "direct" : "orchestration",
              requiresDag: interpretation.orchestrationDecision.requires_dag,
              hasAttachments: conversationFileCandidates(input.sessionId).length > 0,
              hasConfirmedDag: existingDagProposals.some((proposal) => proposal.status === "confirmed"),
              hasUnfinishedToolChain: resumeToolHistory.length > 0,
              deferredSchedule: deferredScheduleRequest,
              callerAllowedToolNames: allProviderToolNames,
            });
        const directOrchestrationExclusions = ["workflow_recommend", "delegate_task", "delegate_batch",
          ...(!delegatedAgentTurn && existingDagProposals.some(isEditableDagProposal) ? [] : ["dag_propose"])];
        const directDiscoverableToolNames = turnExecutionShape === "direct"
          ? allProviderToolNames.filter((toolName) =>
              !directOrchestrationExclusions.includes(toolName)
            )
          : allProviderToolNames;
        const persistedDiscoverableToolNames = pinnedRouteProfile?.discoverable_tool_names === null
          ? null
          : pinnedRouteProfile?.discoverable_tool_names.filter((toolName) => allProviderToolNames.includes(toolName));
        const discoverableToolNames = persistedDiscoverableToolNames === undefined
          ? directDiscoverableToolNames
          : persistedDiscoverableToolNames;
        const requiresWebEvidence = authoritativeTaskEvidence
          ? input.completionContext?.requires_web_evidence === true
          : input.completionContext?.requires_web_evidence === true || checkpoint.route_profile?.requires_web_evidence === true;
        if (!pinnedRouteProfile || delegatedAgentTurn && input.completionContext) {
          const routePreference = getTaskExecutionRoutePreference(session);
          checkpoint = updateTaskCheckpointRouteProfile(checkpoint, {
            schema_version: 1,
            source_user_message_id: checkpoint.source_user_message_id,
            orchestration_decision: structuredClone(interpretation.orchestrationDecision),
            capability_projection: structuredClone(capabilityProjection),
            discoverable_tool_names: discoverableToolNames ? [...discoverableToolNames] : null,
            route_preference_updated_at: routePreference.updated_at,
            dag_proposal_state_signature: dagProposalStateSignature(input.sessionId),
            created_at: nowIso(),
            requires_web_evidence: requiresWebEvidence,
          }, { authoritativeTaskContract: authoritativeTaskEvidence });
        }
        if (capabilityProjection.profile === "clock_lookup") {
          const clockResult = await executeConversationTool({
            session,
            call: { id: `${turnRequestId || userMessage.message_id}:clock`, name: "system_clock_read", arguments: {} },
            turnRequestId,
            reusableActionIds: reusableCheckpointActionIds,
            signal: input.signal,
            onProgress: input.onToolProgress,
          });
          const renderedClock = renderClockToolResult(userText, clockResult);
          if (!renderedClock) throw Object.assign(new Error("Trusted system clock could not be read."), {
            code: "system_clock_unavailable",
          });
          streamedText = renderedClock;
          await input.onDelta(renderedClock);
          conversationEvidence = {
            response_source: "deterministic_fallback",
            fallback_reason: "The trusted Control Plane clock answered this request without invoking a Provider.",
            finish_reason: "stop",
            continuation_rounds: 0,
            semantic_repair_rounds: 0,
            continuation_limit_reached: false,
            context_compacted: false,
            compaction_count: 0,
            in_loop_compaction_count: 0,
            context_snapshot_id: null,
            context_pressure_peak_tokens: 0,
            active_context_tokens: 0,
            projected_tool_count: 1,
            projected_tool_names: ["system_clock_read"],
            tool_schema_tokens_estimated: 0,
            capability_projection: {
              profile: capabilityProjection.profile,
              confidence: capabilityProjection.confidence,
              finalization_mode: capabilityProjection.finalization_mode,
              reason: capabilityProjection.reason,
            },
            pruned_tool_result_count: 0,
            repeated_tool_call_limit_reached: false,
            tool_rounds: 1,
            tool_round_limit_reached: false,
            action_ids: clockResult.action_id ? [clockResult.action_id] : [],
            memory_context_id: null,
            memory_recall: { status: "not_requested", error_code: null },
            active_skills: [],
            completion_contract: {
              status: "satisfied",
              reason: "The trusted Control Plane clock produced the requested current time.",
              successful_action_ids: clockResult.action_id ? [clockResult.action_id] : [],
              failed_action_ids: [],
            },
          };
        } else {
        const providerAllowedToolNames = providerDagProposalRequired
          ? new Set(allProviderToolNames.filter((toolName) =>
              [
                "agent_list",
                "agent_team_list",
                "agent_capabilities",
                "provider_model_search",
                "agent_provision",
                "workflow_recommend",
                "dag_propose",
                "dag_status",
                "tool_result_read",
              ].includes(toolName)
            ))
          : capabilityProjection.allowed_tool_names !== null
            ? new Set(capabilityProjection.allowed_tool_names)
          : delegatedAgentTurn
            ? new Set(allProviderToolNames)
          : turnExecutionShape === "delegated"
            ? new Set(allProviderToolNames.filter((toolName) =>
                !["workflow_recommend", "dag_propose"].includes(toolName)
              ))
          : turnExecutionShape === "direct"
            ? new Set(allProviderToolNames.filter((toolName) =>
                !directOrchestrationExclusions.includes(toolName)
              ))
          : input.allowedToolNames
            ? new Set(input.allowedToolNames)
            : new Set<string>();
        if (turnExecutionShape === "delegated" && !delegatedAgentTurn) {
          // The Main Agent still owns temporary delegation. Keep its normal
          // workspace/result readers while adding only the delegation tools
          // that are registered for this turn.
          for (const toolName of [
            "delegate_task",
            "delegate_batch",
            "workspace_list",
            "workspace_read_text",
            "workspace_search",
            "workspace_status",
            "workspace_diff",
            "workspace_git",
            "tool_result_read",
          ]) {
            if (allProviderToolNames.includes(toolName)) providerAllowedToolNames.add(toolName);
          }
        }
        const providerDiscoverableToolNames = discoverableToolNames
          ? new Set(discoverableToolNames)
          : input.allowedToolNames;
        const providerMaxToolRounds = capabilityProjection.max_tool_rounds === undefined
          ? remainingToolRounds
          : remainingToolRounds === undefined
            ? capabilityProjection.max_tool_rounds
            : Math.min(remainingToolRounds, capabilityProjection.max_tool_rounds);
        const providerMaxToolCalls = typeof input.maxToolCalls === "number"
          ? Math.min(input.maxToolCalls, capabilityProjection.max_tool_calls ?? Number.POSITIVE_INFINITY)
          : capabilityProjection.max_tool_calls;
        const completionContext: ConversationCompletionContext = {
          schema_version: 1,
          source_user_request: checkpointSourceUserText,
          // A changed execution route can invalidate the tool projection, but
          // continuing the same source request must retain its evidence bar.
          requires_web_evidence: requiresWebEvidence,
          capability_projection: structuredClone(capabilityProjection),
        };
        if (routeAutoUpgradeNotice) {
          streamedText = routeAutoUpgradeNotice;
          await input.onDelta(`${routeAutoUpgradeNotice}\n\n`);
        }
        // Providers such as OpenCode require a generic `tool_choice=required`
        // to enter the orchestration tool path. Keep that compatibility gate
        // for ordinary DAG requests, but leave the round unconstrained when
        // the user explicitly names a model so the Main Agent can search the
        // catalog before submitting the proposal.
        const modelSelectionRequested = hasWorkspaceModelSelectionSignal(checkpointSourceUserText, session.workspace_id || "default");
        const crossHarnessRequested = interpretation.orchestrationDecision.evidence?.signals.includes("explicit_cross_harness_execution");
        const requiredOrchestrationTool = providerDagProposalRequired && !modelSelectionRequested && !crossHarnessRequested
          ? "dag_propose"
          : undefined;
        const reply = await streamProviderConversationReply({
          session,
          messages: listSessionMessages(input.sessionId),
          fetchImpl: options?.conversation?.fetchImpl,
          firstResponseTimeoutMs: options?.conversation?.firstResponseTimeoutMs,
          signal: input.signal,
          turnRequestId,
          executionBudget: providerExecutionBudget,
          runtimeBudget: input.runtimeBudget,
          onRuntimePhase: input.onRuntimePhase,
          responseContract: providerDagResponseContract,
          orchestrationContext: providerDagOrchestrationContext,
          allowedToolNames: providerAllowedToolNames,
          requiredToolName: requiredOrchestrationTool,
          discoverableToolNames: providerDiscoverableToolNames,
          capabilityProjection,
          completionContext,
          latencyClass: resumeSource || input.automaticResume ? "long_task" : undefined,
          skillActivation: input.skillActivation,
          maxToolRounds: providerMaxToolRounds,
          maxToolCalls: providerMaxToolCalls,
          maxOutputTokens: input.maxOutputTokens,
          reusableActionIds: reusableCheckpointActionIds,
          resumeToolHistory,
          deferHumanInputCommit: true,
          onBeforeContextCompaction: async (event) => {
            await runBackgroundMemoryReviewFailOpen(input.sessionId, {
              fetchImpl: options?.conversation?.fetchImpl,
              signal: input.signal,
              trigger: "context_compaction",
              triggerId: event.through_message_id,
              sourceText: event.source_text,
              sourceMessageId: event.through_message_id,
            });
          },
          onDelta: async (delta) => {
            streamedText += delta;
            providerDeltaText += delta;
            await input.onDelta(delta);
          },
          onReasoningActivity: async () => {
            await input.onPhase?.({
              phase: "responding",
              summary: "The selected model is analyzing the task before producing the next visible update",
            });
          },
          onReasoningDelta: input.onReasoningDelta,
          onFallback: async ({ fromModel, toModel, reason }) => {
            await input.onPhase?.({
              phase: "retrying",
              summary: `Switching from ${fromModel} to fallback model ${toModel} (${reason})`,
            });
          },
          onToolProgress: input.onToolProgress,
          onDesktopCapability: input.onDesktopCapability,
          toolExecutor: (toolInput) => {
            // Text streamed before a tool call is narration of work in
            // progress, not the turn's closing answer.
            lastToolBoundaryOffset = providerDeltaText.length;
            if (options?.conversation?.toolExecutor) return options.conversation.toolExecutor(toolInput);
            return executeConversationTool({
            ...toolInput,
            reusableActionIds: reusableCheckpointActionIds,
            createPresentationArtifact: (request) => createConversationPresentationArtifact({
              session,
              sessionId: input.sessionId,
              userText,
              ...request,
              signal: toolInput.signal,
            }),
            createDocumentArtifact: (request) => createConversationDocumentArtifact({
              session,
              sessionId: input.sessionId,
              userText,
              ...request,
              signal: toolInput.signal,
            }),
            createSpreadsheetArtifact: (request) => createConversationSpreadsheetArtifact({
              session,
              sessionId: input.sessionId,
              userText,
              ...request,
              signal: toolInput.signal,
            }),
            createPdfArtifact: (request) => createConversationPdfArtifact({
              session,
              sessionId: input.sessionId,
              userText,
              ...request,
              signal: toolInput.signal,
            }),
            });
          },
        });
        closingTurnText = lastToolBoundaryOffset > 0 ? providerDeltaText.slice(lastToolBoundaryOffset).trim() || null : null;
        streamedText = routeAutoUpgradeNotice
          ? `${routeAutoUpgradeNotice}\n\n${reply.text}`
          : reply.text;
        conversationEvidence = reply.evidence;
        carryDelegatedAgentDagLinks(session, getSession(input.sessionId));
        if (providerDagProposalObligation) {
          const dagProposalAction = [
            ...reply.evidence.action_ids
            .map((actionId) => getConversationAction(input.sessionId, actionId))
            .filter((action): action is ConversationActionRecord => Boolean(action)),
            ...reviewableResumedDagProposalActions,
          ].find((action) => action.tool_name === "dag_propose" && action.status === "succeeded");
          if (!dagProposalAction) {
            throw Object.assign(new Error(
              "规划尚未通过校验：Main Agent 未成功提交可审阅的 DAG Proposal。请查看本轮工具错误。",
            ), {
              code: "conversation_dag_proposal_required",
              requested_provider_connection_id: activeConnectionId,
              requested_model: activeModel,
              partial_evidence: {
                ...reply.evidence,
                completion_contract: {
                  ...reply.evidence.completion_contract,
                  status: "blocked",
                  reason: "Main Agent did not successfully submit a validated DAG Proposal. Inspect this turn's tool errors.",
                },
              },
            });
          }
        }
        }
      }
    } catch (error) {
      conversationTurnFailed = true;
      const signalReason = input.signal?.reason;
      const signalReasonCode = signalReason && typeof signalReason === "object" && "code" in signalReason
        ? String((signalReason as { code?: unknown }).code || "")
        : "";
      const rawErrorCode = error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code || "conversation_failed")
        : "conversation_failed";
      const manuallyInterrupted = rawErrorCode === "conversation_manual_interrupt" ||
        signalReasonCode === "conversation_manual_interrupt" ||
        signalReasonCode === "agent_dag_manual_pause" ||
        signalReasonCode === "subagent_task_paused";
      // Mid-flight steering aborts a delegated turn on purpose so the runner
      // can continue the same child conversation with the new instruction.
      // It is neither a failure nor a user stop: no fallback prose may be
      // written into the child session, and its status must stay running.
      const steeringInterrupted = delegatedAgentTurn && (
        rawErrorCode === "subagent_steering_interrupt" || signalReasonCode === "subagent_steering_interrupt"
      );
      const providerTimedOut = rawErrorCode === "conversation_provider_timeout" ||
        signalReasonCode === "conversation_provider_timeout";
      const taskBudgetExceeded = rawErrorCode === "agent_task_timeout" || signalReasonCode === "agent_task_timeout";
      const providerCircuitOpen = rawErrorCode === "conversation_provider_circuit_open";
      const providerTimeoutSeconds = providerTimedOut && error && typeof error === "object" && "timeout_ms" in error &&
        typeof (error as { timeout_ms?: unknown }).timeout_ms === "number"
        ? Math.ceil(Number((error as { timeout_ms: number }).timeout_ms) / 1_000)
        : 90;
      const fallbackReason = providerTimedOut && signalReason instanceof Error
        ? signalReason.message
        : error instanceof Error
          ? error.message
          : "Conversation Provider failed.";
      const partialProviderEvidence = error && typeof error === "object" && "partial_evidence" in error
        ? (error as { partial_evidence?: ConversationProviderEvidence }).partial_evidence || null
        : null;
      // A Provider can fail after streaming usage but before returning a
      // normal turn result. Account that evidence at the interruption
      // boundary so retries and the UI do not under-report the attempt.
      const interruptedRuntime = partialProviderEvidence
        ? buildLongTaskRuntimeState(session, checkpoint, {
            evidence: partialProviderEvidence,
            messageId: `interrupted:${checkpoint.checkpoint_id}:${checkpoint.version}`,
          })
        : undefined;
      const errorCode = manuallyInterrupted
        ? "conversation_manual_interrupt"
        : taskBudgetExceeded
          ? "agent_task_timeout"
          : providerTimedOut
            ? "conversation_provider_timeout"
            : rawErrorCode;
      // A required orchestration tool is a planning contract, not a transient
      // provider interruption. The provider may have completed a prose reply,
      // but the requested workflow was not created. Keep this at an explicit
      // human decision boundary instead of marking the Task as failed or
      // spending automatic retries on the same route.
      const planningContractBlocked =
        errorCode === "conversation_required_tool_unsatisfied" ||
        errorCode === "conversation_required_tool_not_allowed" ||
        errorCode === "conversation_dag_proposal_required";
      if (errorCode === "conversation_turn_lease_fenced") throw error;
      assertTurnLease();
      if (steeringInterrupted) {
        const steeringReason = fallbackReason || "Interrupted to apply a steering instruction.";
        transitionTaskCheckpoint(checkpoint, {
          status: "resumable",
          reason: "manual_interrupt",
          detail: steeringReason,
          progressSummary: streamedText || "Interrupted to apply a steering instruction; completed work is saved.",
          nextAction: "Continue the same conversation with the steering instruction applied.",
          errorCode: "subagent_steering_interrupt",
          errorMessage: steeringReason,
          autoResumeEligible: false,
          providerEvidence: partialProviderEvidence,
          longTaskRuntime: interruptedRuntime,
        });
        carryDelegatedAgentDagLinks(session, getSession(input.sessionId));
        saveSession(session);
        throw Object.assign(new Error(steeringReason), { code: "subagent_steering_interrupt" });
      }
      const interrupted = providerTimedOut || providerCircuitOpen || input.signal?.aborted === true ||
        (error instanceof Error && error.name === "AbortError") ||
        /aborted|terminated|network|fetch failed|socket|timed out|DNS lookup|ENOTFOUND|EAI_AGAIN|HTTP (?:429|5\d\d)/iu.test(fallbackReason);
      const desktopInterrupted = desktopLocalTurn && (manuallyInterrupted || interrupted || Boolean(streamedText.trim()) ||
        errorCode === "desktop_codex_execution_failed" || errorCode === "desktop_claude_execution_failed" ||
        errorCode === "conversation_provider_first_response_timeout" || errorCode === "conversation_turn_timeout");
      const desktopRetryAction = "Explicitly retry to start a fresh local model response from the saved conversation.";
      const toolBudgetInterrupted = errorCode === "conversation_tool_round_limit" ||
        errorCode === "conversation_tool_call_limit";
      const continuationBudgetInterrupted = errorCode === "conversation_continuation_limit" &&
        partialProviderEvidence?.continuation_limit_reached === true;
      const hasPersistedToolEvidence = Boolean(
        partialProviderEvidence?.action_ids.length ||
        partialProviderEvidence?.tool_rounds ||
        partialProviderEvidence?.completion_contract?.successful_action_ids.length ||
        listConversationActions(input.sessionId).some((action) => action.status === "succeeded"),
      );
      const transientAuthorizationFailure = /HTTP 401/iu.test(fallbackReason) && hasPersistedToolEvidence;
      const providerRejectedContinuation = errorCode === "conversation_provider_http_error" &&
        /HTTP 400/iu.test(fallbackReason) &&
        hasPersistedToolEvidence;
      const workspaceInterrupted = errorCode === "conversation_workspace_interrupted";
      const workspaceErrorCode = error && typeof error === "object" && "workspace_error_code" in error && typeof error.workspace_error_code === "string"
        ? error.workspace_error_code
        : null;
      const artifactWorkerInterrupted = workspaceInterrupted && isArtifactWorkerUnavailableErrorCode(workspaceErrorCode);
      const artifactWorkerRetryAction = workspaceErrorCode === "artifact_worker_docker_unavailable"
        ? "Start Docker Desktop, then retry generating the missing files."
        : "Build or install the configured Artifact Worker image, then retry generating the missing files.";
      const desktopAuthorizationBlocked = DESKTOP_AUTHORIZATION_FAILURE_CODES.has(errorCode);
      const capabilityGapBlocked = errorCode === "agent_capability_gap";
      const savedProposal = !manuallyInterrupted && !input.signal?.aborted && fallbackReason === "Conversation Provider returned an empty response."
        ? findDagProposalCreatedByTurn(input.sessionId, checkpoint.created_at)
        : null;
      const savedProposalReady = savedProposal?.status === "review_ready" &&
        (savedProposal.metadata.intent_conformance as { status?: unknown } | undefined)?.status !== "failed";
      const resumable = !taskBudgetExceeded && (manuallyInterrupted || workspaceInterrupted || interrupted || desktopInterrupted || toolBudgetInterrupted || continuationBudgetInterrupted ||
        transientAuthorizationFailure || providerRejectedContinuation);
      const partialToolRounds = partialProviderEvidence?.tool_rounds || 0;
      const toolBudgetAfterAttempt = (input.accumulatedToolRounds || 0) + partialToolRounds;
      const callerToolBudgetAvailable = typeof input.maxToolRounds !== "number" || toolBudgetAfterAttempt < input.maxToolRounds;
      // A no-first-response timeout is visible and user recoverable. Do not
      // silently spend all automatic resume attempts on the same dead route.
      const willAutoResume = resumable && !desktopLocalTurn && !input.signal?.aborted && !manuallyInterrupted && !providerTimedOut && !providerCircuitOpen && !workspaceInterrupted &&
        !desktopAuthorizationBlocked && !providerRejectedContinuation && !continuationBudgetInterrupted && callerToolBudgetAvailable && checkpoint.auto_resume_eligible &&
        checkpoint.resume_attempts < checkpoint.max_resume_attempts;
      const recoveryAuditMessage = willAutoResume
        ? createSessionMessage({
            session_id: input.sessionId,
            role: "orchestrator",
            kind: "text",
            content: {
              text: streamedText.trim(),
              ...(partialProviderEvidence || { response_source: "deterministic_fallback", fallback_reason: fallbackReason }),
              recovery_attempt: true,
              publish_to_conversation: false,
              recovery_source_checkpoint_id: checkpoint.checkpoint_id,
              recovery_attempt_number: checkpoint.resume_attempts + 1,
            },
          })
        : null;
      if (savedProposalReady) {
        // The tool committed a review checkpoint before the Provider's empty
        // closing reply. Keep that boundary; a failed checkpoint cannot later
        // transition back to waiting_human during normal proposal finalization.
        transitionTaskCheckpoint(checkpoint, {
          status: "waiting_human", reason: "waiting_approval",
          detail: `DAG proposal ${savedProposal.proposal_id} was saved before the Provider returned an empty reply.`,
          nextAction: "Review the saved Proposal. No workflow has started.",
          errorCode, errorMessage: fallbackReason,
          providerEvidence: partialProviderEvidence, longTaskRuntime: interruptedRuntime,
        });
      } else if (desktopAuthorizationBlocked) {
        // Direct artifact preflight fails before Provider evidence exists. Keep
        // the same human boundary as tool-loop authorization failures.
        const nextAction = "Open this Task in My Mate Desktop, review its authorization, then explicitly retry. No action was executed.";
        transitionTaskCheckpoint(checkpoint, {
          status: "waiting_human", reason: "waiting_approval", detail: fallbackReason,
          nextAction, errorCode, errorMessage: fallbackReason, autoResumeEligible: false,
          providerEvidence: partialProviderEvidence, longTaskRuntime: interruptedRuntime,
        });
        session.status = "waiting_human";
        session.metadata = {
          ...getSessionMetadataObject(session),
          pending_decision: nextAction,
          latest_orchestrator_intent: "desktop_authorization_required",
        };
      } else if (capabilityGapBlocked) {
        transitionTaskCheckpoint(checkpoint, {
          status: "waiting_human",
          reason: "waiting_approval",
          detail: fallbackReason,
          progressSummary: streamedText || "The DAG Proposal is preserved but cannot start until its capability gaps are resolved.",
          nextAction: "Open Review plan, resolve the Agent role and tool capability gaps, then confirm the Proposal again.",
          errorCode,
          errorMessage: fallbackReason,
          providerEvidence: partialProviderEvidence,
          longTaskRuntime: interruptedRuntime,
          ...(recoveryAuditMessage ? { sourceAssistantMessageId: recoveryAuditMessage.message_id } : {}),
        });
        session.status = "waiting_human";
        session.metadata = {
          ...getSessionMetadataObject(session),
          pending_decision: "Resolve the DAG Proposal capability gaps in Review plan, then confirm it again.",
          latest_orchestrator_intent: "dag_proposal_capability_gap",
        };
      } else if (planningContractBlocked) {
        transitionTaskCheckpoint(checkpoint, {
          status: "waiting_human",
          reason: "waiting_approval",
          detail: fallbackReason,
          progressSummary: streamedText || "The selected model returned a reply, but did not create the required reviewable workflow plan.",
          nextAction: "Retry the planning request with the selected model, or switch models before trying again. No workflow has started.",
          errorCode,
          errorMessage: fallbackReason,
          providerEvidence: partialProviderEvidence,
          longTaskRuntime: interruptedRuntime,
        });
        session.status = "waiting_human";
        session.metadata = {
          ...getSessionMetadataObject(session),
          pending_decision: "The selected model did not create the required reviewable workflow plan. Retry or switch models before trying again.",
          latest_orchestrator_intent: "dag_proposal_required",
        };
      } else {
        transitionTaskCheckpoint(checkpoint, {
          status: resumable ? "resumable" : "failed",
          reason: manuallyInterrupted
            ? "manual_interrupt"
            : taskBudgetExceeded
            ? "unrecoverable_error"
            : workspaceInterrupted
            ? "workspace_interrupted"
            : interrupted || desktopInterrupted || transientAuthorizationFailure || providerRejectedContinuation
            ? input.signal?.aborted
              ? "client_disconnected"
              : "provider_interrupted"
            : toolBudgetInterrupted
              ? "tool_round_limit"
              : continuationBudgetInterrupted
                ? "continuation_limit"
              : "unrecoverable_error",
          detail: fallbackReason,
          progressSummary: manuallyInterrupted
            ? streamedText || "Task stopped at your request. Completed work and conversation context are saved."
            : streamedText || "The model turn stopped before a complete reply was available.",
          nextAction: resumable
            ? desktopInterrupted
              ? desktopRetryAction
              : artifactWorkerInterrupted
              ? artifactWorkerRetryAction
              : manuallyInterrupted
              ? "Continue from the saved task state when you are ready."
              : providerTimedOut
              ? "Retry this response or switch the conversation model, then continue from the saved checkpoint."
              : "Resume from the persisted checkpoint without repeating completed work."
            : "Review the error and retry with corrected configuration or guidance.",
          errorCode,
          errorMessage: fallbackReason,
          ...(desktopLocalTurn || manuallyInterrupted || input.signal?.aborted ? { autoResumeEligible: false } : {}),
          providerEvidence: partialProviderEvidence,
          longTaskRuntime: interruptedRuntime,
          ...(recoveryAuditMessage ? { sourceAssistantMessageId: recoveryAuditMessage.message_id } : {}),
        });
      }
      if (taskBudgetExceeded) {
        try { finalizeConversationCodingTransaction(session, { carriedOnly: true }); } catch { /* preserve timeout error */ }
        session.status = "failed";
        carryDelegatedAgentDagLinks(session, getSession(input.sessionId));
        saveSession(session);
        throw Object.assign(new Error(fallbackReason), { code: "agent_task_timeout" });
      }
      if (manuallyInterrupted) {
        session.status = "waiting_human";
        session.metadata = {
          ...getSessionMetadataObject(session),
          pending_decision: desktopInterrupted ? desktopRetryAction : "Task stopped at your request. Continue from the saved task state when you are ready.",
          latest_orchestrator_intent: "conversation_manual_interrupt",
        };
      } else if (desktopInterrupted) {
        session.status = "waiting_human";
        session.metadata = {
          ...getSessionMetadataObject(session),
          pending_decision: desktopRetryAction,
          latest_orchestrator_intent: "desktop_local_turn_interrupted",
        };
      } else if (workspaceInterrupted) {
        session.status = "waiting_human";
        session.metadata = {
          ...getSessionMetadataObject(session),
          pending_decision: artifactWorkerInterrupted
            ? artifactWorkerRetryAction
            : "Restore the Workspace runtime, then explicitly continue from the persisted checkpoint.",
          latest_orchestrator_intent: artifactWorkerInterrupted
            ? "artifact_worker_preflight_failed"
            : "workspace_runtime_interrupted",
          ...(artifactWorkerInterrupted
            ? {
                requested_artifact_worker_status: "failed",
                latest_artifact_worker_error_code: workspaceErrorCode,
              }
            : {}),
        };
      } else if (providerTimedOut) {
        session.status = "waiting_human";
        session.metadata = {
          ...getSessionMetadataObject(session),
          pending_decision: "Retry the saved response or switch the conversation model.",
          latest_orchestrator_intent: "conversation_provider_timeout",
        };
      } else if (providerRejectedContinuation) {
        session.status = "waiting_human";
        session.metadata = {
          ...getSessionMetadataObject(session),
          pending_decision: "The model rejected the tool continuation request. Retry from the saved checkpoint or switch models.",
          latest_orchestrator_intent: "conversation_provider_continuation_rejected",
        };
      }
      if (manuallyInterrupted) {
        try { finalizeConversationCodingTransaction(session, { carriedOnly: true }); } catch { /* preserve interrupt error */ }
        assertTurnLease();
        carryDelegatedAgentDagLinks(session, getSession(input.sessionId));
        saveSession(session);
        throw Object.assign(
          new Error(desktopInterrupted ? `Task stopped. ${desktopRetryAction}` : "Task stopped. Conversation history, completed work, and generated files are saved; continue when you are ready."),
          { code: "conversation_interrupted" },
        );
      }
      const usesChinese = /[\u3400-\u9fff]/u.test(userText);
      if (willAutoResume) {
        const nextResumeAttempt = checkpoint.resume_attempts + 1;
        const transientServiceFailure = providerCircuitOpen ||
          /HTTP (?:429|5\d\d)|network|fetch failed|socket|DNS lookup|ENOTFOUND|EAI_AGAIN/iu.test(fallbackReason);
        const retryDelayMs = transientServiceFailure ? conversationResumeBackoffMs(nextResumeAttempt) : 0;
        const retryDelaySeconds = Math.ceil(retryDelayMs / 1_000);
        await input.onPhase?.({
          phase: "retrying",
          summary: usesChinese
            ? retryDelayMs
              ? `模型服务暂时不可用，${retryDelaySeconds} 秒后自动重试（${nextResumeAttempt}/${checkpoint.max_resume_attempts}）`
              : `模型服务暂时不可用，正在从 Checkpoint 重试（${nextResumeAttempt}/${checkpoint.max_resume_attempts}）`
            : retryDelayMs
              ? `The model service is temporarily unavailable. Retrying in ${retryDelaySeconds}s (${nextResumeAttempt}/${checkpoint.max_resume_attempts})`
              : `The model service is temporarily unavailable. Retrying from the checkpoint (${nextResumeAttempt}/${checkpoint.max_resume_attempts})`,
        });
        return {
          automatic_resume: true,
          retry_delay_ms: retryDelayMs,
          next_input: {
            ...input,
            content: undefined,
            resumeLatestUser: true,
            automaticResume: true,
            accumulatedToolRounds: toolBudgetAfterAttempt,
            turnLease,
          },
        };
      }
      const providerTemporarilyUnavailable = providerTimedOut || providerCircuitOpen ||
        /HTTP (?:429|5\d\d)|network|fetch failed|socket|timed out|DNS lookup|ENOTFOUND|EAI_AGAIN/iu.test(fallbackReason);
      const automaticRetryLimitReached = resumable && checkpoint.auto_resume_eligible &&
        checkpoint.resume_attempts >= checkpoint.max_resume_attempts;
      const fallbackText = savedProposalReady
        ? usesChinese
          ? "执行提案已保存，模型的最终文字回复为空。请打开“Review plan”审阅已保存的提案；工作流尚未启动。"
          : "The execution proposal is saved for review, but the model's final text reply was empty. Open Review plan to inspect the saved proposal; the workflow has not started."
        : desktopAuthorizationBlocked
        ? usesChinese
          ? "这一步需要 My Mate Desktop 授权，本轮未执行操作。请在桌面客户端打开同一任务，审阅授权后明确重试。"
          : "This step requires My Mate Desktop authorization; no action was executed this turn. Open the same Task in Desktop, review its authorization, then explicitly retry."
        : desktopInterrupted
        ? (streamedText ? "\n\n" : "") + (usesChinese
          ? `本机模型响应已中断（${fallbackReason}）。已保存任务状态。手动重试会根据已保存的对话发起新的本机响应。`
          : `The local model response was interrupted: ${fallbackReason} Task state is saved. ${desktopRetryAction}`)
        : providerTimedOut && resumable
        ? usesChinese
          ? `模型在 ${providerTimeoutSeconds} 秒内没有返回响应。本轮已暂停并保存任务状态；点击“继续”重试，或先切换模型。`
          : `The model did not return a response within ${providerTimeoutSeconds} seconds. This Turn is paused with its Task state saved; retry, or switch models first.`
        : providerTemporarilyUnavailable && resumable
        ? usesChinese
          ? automaticRetryLimitReached
            ? `模型服务持续不可用，自动重试已达到 ${checkpoint.max_resume_attempts}/${checkpoint.max_resume_attempts}。本轮已暂停，任务状态和已完成工作均已保存；请稍后重试或切换模型。`
            : "模型服务暂时不可用，本轮已暂停，任务状态和已完成工作均已保存；请稍后继续。"
          : automaticRetryLimitReached
            ? `The model service remained unavailable after ${checkpoint.max_resume_attempts}/${checkpoint.max_resume_attempts} automatic retries. This Turn is paused and all Task state is saved; retry later or switch models.`
            : "The model service is temporarily unavailable. This Turn is paused and all Task state is saved; continue later."
          : (error as { code?: unknown })?.code === "conversation_provider_unavailable" ||
              ((error as { code?: unknown })?.code === "agent_not_found" &&
                !activeConnectionId &&
                !activeModel &&
                !requiresOrchestration &&
                !providerDagProposalRequired)
          ? buildSessionConversationReply({
            session,
            sessionId: input.sessionId,
            userText,
            seededGoal,
            })
          : planningContractBlocked
            ? usesChinese
              ? "这次没能生成可审阅的工作流计划，任何步骤都还没有开始。请重试；如果再次出现，可以换一个模型。"
              : "My Mate could not produce a reviewable workflow plan this time, and nothing has started. Retry, or switch to another model if it happens again."
          : streamedText
            ? usesChinese
              ? willAutoResume
                ? `\n\n模型响应已中断：${fallbackReason}。正在从持久检查点自动续回。`
              : `\n\n模型响应已中断：${fallbackReason}。请从持久检查点继续本轮任务。`
            : willAutoResume
              ? `\n\nThe model response was interrupted: ${fallbackReason}. Automatically resuming from the persistent checkpoint.`
              : `\n\nThe model response was interrupted: ${fallbackReason}. Continue this task from its persistent checkpoint.`
          : resumable
            ? usesChinese
              ? willAutoResume
                ? `模型响应已中断：${fallbackReason}。正在从持久检查点自动续回。`
                : `模型响应已中断：${fallbackReason}。请从持久检查点继续本轮任务。`
              : willAutoResume
                ? `The model response was interrupted: ${fallbackReason}. Automatically resuming from the persistent checkpoint.`
                : `The model response was interrupted: ${fallbackReason}. Continue this task from its persistent checkpoint.`
          : errorCode === "conversation_dag_proposal_required"
            ? usesChinese
              ? `这次没能生成可审阅的工作流计划，任何步骤都还没有开始。请重试；如果再次出现，可以换一个模型。`
              : `My Mate could not produce a reviewable workflow plan this time, and nothing has started. Retry, or switch to another model if it happens again.`
          : errorCode === "conversation_provider_model_mismatch" || errorCode === "conversation_selected_model_unavailable"
            ? `未使用所选模型：${fallbackReason} 本轮已失败，未创建或启动工作流。`
          : errorCode === "agent_capability_gap"
            ? usesChinese
              ? `执行方案尚有未解决的 Agent 能力或权限缺口：${fallbackReason}。这不是模型连接失败；Proposal 已保留。请打开“Review plan”，为受影响节点选择符合角色要求的 Agent，并启用缺失工具后重新确认。`
              : `The execution plan has unresolved Agent capability or permission gaps: ${fallbackReason}. This is not a model connection failure, and the Proposal was preserved. Open Review plan, assign Agents that satisfy the required roles, enable the missing tools, and confirm again.`
            : usesChinese
              ? `模型连接失败：${fallbackReason}。本轮没有创建或修改工作流。请重试，或在 Settings 中重新测试这个 Connection。`
              : `Model connection failed: ${fallbackReason}. No workflow was created or changed. Retry, or test this Connection again in Settings.`;
      streamedText += fallbackText;
      await input.onDelta(fallbackText);
      conversationEvidence = partialProviderEvidence || {
        response_source: "deterministic_fallback",
        fallback_reason: fallbackReason,
      };
      if (planningContractBlocked && conversationEvidence.response_source === "provider") {
        conversationEvidence = {
          ...conversationEvidence,
          completion_contract: {
            ...conversationEvidence.completion_contract,
            status: "blocked",
            reason: "The selected model did not successfully submit a validated, reviewable DAG Proposal. Inspect this turn's tool errors.",
          },
        };
      }
    }

    // A future request must never fall through to immediate artifact generation just
    // because the Provider acknowledged it without calling schedule_create. Keep a
    // deterministic server-side safety net for relative one-time requests.
    if (!conversationTurnFailed && deferredScheduleRequest && !hasSuccessfulScheduleCreate(input.sessionId)) {
      const runAt = deferredScheduleRunAt(userText);
      if (runAt) {
        const metadata = getSessionMetadataObject(session);
        const schedule = createUserSchedule({
            workspaceId: session.workspace_id || "default",
            name: deterministicDeferredScheduleName(userText),
            prompt: userText,
            taskMode: "new_task",
            autonomyMode: metadata.autonomy_mode === "review_first" || metadata.autonomy_mode === "autopilot"
              ? metadata.autonomy_mode
              : "assisted",
            providerConnectionId: activeConnectionId || null,
            model: activeModel || null,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
            recurrence: { kind: "once", run_at: runAt },
            enabled: true,
            createdBy: session.created_by || "conversation-agent",
        });
        const usesChinese = /[\u3400-\u9fff]/u.test(userText);
        const notice = usesChinese
          ? `已创建一次性定时任务（Schedule ID: ${schedule.schedule_id}），将在 ${schedule.next_run_at} 执行。到点后会创建新的 Task 并生成 Excel。`
          : `Created a one-time scheduled Task (Schedule ID: ${schedule.schedule_id}) for ${schedule.next_run_at}. It will create a new Task and generate the Excel then.`;
        streamedText = `${streamedText.trim()}\n\n${notice}`.trim();
        await input.onDelta(`\n\n${notice}`);
        session.metadata = {
          ...getSessionMetadataObject(session),
          latest_orchestrator_intent: "schedule_created",
          latest_schedule_id: schedule.schedule_id,
          latest_schedule_next_run_at: schedule.next_run_at,
        };
      }
    }

    let turnWorkspaceChangeSummary: ConversationWorkspaceChangeSummary | null = null;
    const codingExecutionInterrupted = conversationEvidence.response_source === "provider" && (
      conversationEvidence.tool_round_limit_reached ||
      conversationEvidence.continuation_limit_reached ||
      conversationEvidence.completion_contract.status !== "satisfied"
    );
    {
      // An interrupted reply only refreshes a Change Set it kept working on;
      // it never opens a new review of half-done work (docs/146 U-24).
      const previousChangeSetId = String(getSessionMetadataObject(session).latest_workspace_change_set_id || "");
      const codingChangeSet = finalizeConversationCodingTransaction(session, { carriedOnly: conversationTurnFailed || codingExecutionInterrupted });
      if (codingChangeSet) {
        turnWorkspaceChangeSummary = summarizeConversationWorkspaceChangeSet(codingChangeSet);
        const usesChinese = /[\u3400-\u9fff]/u.test(userText);
        const updated = codingChangeSet.change_set_id === previousChangeSetId;
        const notice = usesChinese
          ? `${updated ? "已更新隔离工作区里的同一份改动" : "已在隔离工作区完成改动"}（共 ${codingChangeSet.changes.length} 个文件），真实工作目录尚未修改。你可以继续让我改，满意后在 Inbox 审阅并一次应用。`
          : `${updated ? "Updated the same Change Set in the isolated Workspace" : "Made the changes in the isolated Workspace"} (${codingChangeSet.changes.length} file${codingChangeSet.changes.length === 1 ? "" : "s"} so far). Your folder is unchanged. Keep asking for changes, then review and apply them once from Inbox.`;
        streamedText = `${streamedText.trim()}\n\n${notice}`;
        await input.onDelta(`\n\n${notice}`);
        session.status = "waiting_human";
        session.metadata = {
          ...getSessionMetadataObject(session),
          pending_decision: "Review and apply or reject the Workspace Change Set.",
          latest_orchestrator_intent: "workspace_change_review",
          latest_workspace_change_set_id: codingChangeSet.change_set_id,
          latest_coding_transaction_id: codingChangeSet.node_run_id,
        };
      }
    }

    const guardedOrchestrationClaims = conversationEvidence.response_source === "provider" &&
      !delegatedAgentTurn && !conversationTurnFailed
      ? guardConversationOrchestrationClaims(input.sessionId, streamedText.trim())
      : { text: streamedText.trim(), rejected: false, invalidIds: [] as string[] };
    if (guardedOrchestrationClaims.rejected && conversationEvidence.response_source === "provider") {
      const providerEvidence = conversationEvidence;
      streamedText = guardedOrchestrationClaims.text;
      await input.onDelta(`\n\n${guardedOrchestrationClaims.text}`);
      conversationEvidence = {
        ...providerEvidence,
        completion_contract: {
          ...providerEvidence.completion_contract,
          status: "incomplete",
          reason: "The Provider made an orchestration-state claim without a matching durable Control Plane record.",
        },
      };
      session.status = "waiting_human";
      session.metadata = {
        ...getSessionMetadataObject(session),
        pending_decision: "Create or start the DAG through the server-backed orchestration transition.",
        latest_orchestrator_intent: "orchestration_claim_rejected",
        rejected_orchestration_ids: guardedOrchestrationClaims.invalidIds,
      };
    }

    const guardedArtifactClaims = guardConversationArtifactClaims(input.sessionId, streamedText.trim());
    if (guardedArtifactClaims.rejected) {
      streamedText = guardedArtifactClaims.text;
      await input.onDelta(`\n\n${guardedArtifactClaims.text}`);
      conversationEvidence = { ...conversationEvidence, completion_contract: {
        successful_action_ids: [], failed_action_ids: [], ...conversationEvidence.completion_contract,
        status: "incomplete", reason: "The claimed artifacts were not verified by the server.",
      } };
      session.status = "waiting_human";
      session.metadata = {
        ...getSessionMetadataObject(session),
        pending_decision: "Regenerate the file through the server-backed deliverable flow.",
        latest_orchestrator_intent: "artifact_claim_rejected",
        rejected_artifact_ids: guardedArtifactClaims.artifactIds,
      };
    }
    const verifiedTools = verifiedArtifactTools(input.sessionId, conversationEvidence);
    const turnDagProposal = findDagProposalCreatedByTurn(input.sessionId, checkpoint.created_at);
    const turnProposalConformance = turnDagProposal?.metadata?.intent_conformance;
    const turnProposalConformanceFailed = isPlainObject(turnProposalConformance) &&
      turnProposalConformance.status === "failed";
    // Permission/dependency blockers take precedence over generic artifact warnings.
    const artifactTurnBlocked = conversationEvidence.completion_contract?.status === "blocked";
    const incompleteArtifactInvocationIds = guardedArtifactClaims.rejected || artifactTurnBlocked
      ? []
      : unfinishedArtifactPromise(streamedText.trim(), conversationEvidence, verifiedTools);
    const artifactProgressText = /(?:请稍等|稍等一下|正在(?:调用|生成|导出|处理)|我现在(?:开始|马上)|please\s+wait|working\s+on\s+it|(?:now\s+)?(?:starting|generating|exporting|creating)[\s\S]{0,80}(?:file|pdf|docx|pptx|xlsx))/iu
      // Judge only what the Provider said after its last tool call. Opening
      // narration such as "我现在开始调研…" ahead of a finished answer is not an
      // unfulfilled promise (session 8wnm9r, Shanghai research node).
      .test(closingTurnText !== null && streamedText.includes(closingTurnText) ? closingTurnText : streamedText);
    const artifactPromiseWithoutInvocation = (turnDagProposal?.status !== "review_ready" || turnProposalConformanceFailed) &&
      !guardedArtifactClaims.rejected && !artifactTurnBlocked &&
      conversationEvidence.response_source === "provider" &&
      artifactProgressText && verifiedTools.size === 0;
    if (incompleteArtifactInvocationIds.length || artifactPromiseWithoutInvocation) {
      const artifactInvocationIds = artifactPromiseWithoutInvocation
        ? getSkillHost().listInvocations(session.workspace_id || "default", session.session_id)
          // The provider completion contract can fail the invocation before
          // this outer deliverable guard runs. Keep that same-turn artifact
          // invocation eligible for the more specific output-verification
          // error instead of leaving the generic provider failure behind.
          .filter((invocation) =>
            (invocation.status === "loaded" || (
              invocation.status === "failed" &&
              (invocation.error_code === "conversation_provider_failed" || invocation.error_code?.startsWith("conversation_completion_"))
            )) && invocation.skill_id.startsWith("artifact-"))
          .map((invocation) => invocation.invocation_id)
        : [];
      getSkillHost().verifyInvocations(
        session,
        [...new Set([...incompleteArtifactInvocationIds, ...artifactInvocationIds])],
        "failed",
        "skill_artifact_output_unverified",
      );
      const incompleteNotice = /[\u3400-\u9fff]/u.test(userText)
        ? "模型只返回了准备或正在生成的说明，但没有创建经过服务端验证的真实产出物。本轮保持未完成，不会标记为任务完成。"
        : "The model only returned a preparation or in-progress message without a server-verified artifact. This turn remains incomplete.";
      streamedText = `${streamedText.trim()}\n\n${incompleteNotice}`;
      await input.onDelta(`\n\n${incompleteNotice}`);
      conversationEvidence = { ...conversationEvidence, completion_contract: {
        successful_action_ids: [], failed_action_ids: [], ...conversationEvidence.completion_contract, status: "incomplete", reason: incompleteNotice,
      } };
      session.status = "waiting_human";
      session.metadata = {
        ...getSessionMetadataObject(session),
        pending_decision: "Retry through the server-backed artifact deliverable flow.",
        latest_orchestrator_intent: "artifact_output_incomplete",
      };
    }

    assertTurnLease();
    const assistantMessage = persistSessionDecisionArtifacts({
          session,
          sessionId: input.sessionId,
          interpretation,
          userText,
          orchestratorText: streamedText.trim(),
          conversationEvidence,
          turnSummaryText: interpretation.turnText,
          workspaceChangeSummary: turnWorkspaceChangeSummary,
          publishToConversation: false,
    });
    const providerEvidence = conversationEvidence.response_source === "provider"
      ? conversationEvidence
      : null;
    const accumulatedToolRounds = (input.accumulatedToolRounds || 0) + (providerEvidence?.tool_rounds || 0) + artifactRecoveryToolRounds;
    let latestCheckpoint = getTaskCheckpoint(
      input.sessionId,
      checkpoint.checkpoint_id,
      session.workspace_id,
    ) || checkpoint;
    assertTurnLease();
    const longTaskRuntime = buildLongTaskRuntimeState(session, latestCheckpoint, {
      evidence: providerEvidence,
      messageId: assistantMessage.message_id,
    });
    latestCheckpoint = updateTaskCheckpointLongTaskRuntime(latestCheckpoint, longTaskRuntime);
    if (providerEvidence?.context_compacted && latestCheckpoint.status === "in_progress") {
      latestCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "in_progress",
        reason: "context_compacted",
        detail: "Earlier Conversation context was summarized before this turn continued.",
        contextSummary: taskCheckpointContextSummary(session),
        providerEvidence,
      });
    }
    const checkpointProgress = latestCheckpoint.resume_attempts > 0 && latestCheckpoint.progress_summary
      ? `${latestCheckpoint.progress_summary}\n${streamedText}`
      : streamedText;
    const checkpointCapabilityProfile = latestCheckpoint.route_profile?.capability_projection.profile;
    let finalCheckpoint = latestCheckpoint;
    let taskWasCompleted = false;
    runJsonStorageTransaction(() => {
    if (providerEvidence?.human_input_action_ids?.length) {
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "waiting_human", reason: "waiting_input", autoResumeEligible: false,
        detail: "The Agent is waiting for business input, not a failed execution or permission approval.",
        sourceAssistantMessageId: assistantMessage.message_id, progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session), nextAction: "Reply to the Agent's question to continue the original conversation.", providerEvidence,
      });
      session.status = "waiting_human";
      session.metadata = { ...getSessionMetadataObject(session), pending_decision: "Reply to the Agent's question.", human_input_action_ids: providerEvidence.human_input_action_ids };
      syncSessionWorkingState(input.sessionId, session);
    } else if (turnDagProposal && !turnProposalConformanceFailed && turnDagProposal.status === "review_ready") {
      // A corrected dag_propose is a durable human-review checkpoint.  Keep any
      // failed speculative actions in providerEvidence for audit, but do not let
      // them force an unnecessary automatic resume or strand the UI in Working.
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "waiting_human",
        reason: "waiting_approval",
        detail: `DAG proposal ${turnDagProposal.proposal_id} is ready for review; earlier failed tool attempts remain in the audit trail.`,
        sourceAssistantMessageId: assistantMessage.message_id,
        progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: "Check the steps and who does them, then approve the plan to start.",
        providerEvidence,
      });
      session.status = "waiting_human";
      session.metadata = {
        ...getSessionMetadataObject(session),
        latest_proposal_id: turnDagProposal.proposal_id,
        latest_proposal_status: turnDagProposal.status,
        pending_decision: "Check the steps and who does them, then approve the plan to start.",
        latest_orchestrator_intent: "dag_proposal_review_ready",
      };
      syncSessionWorkingState(input.sessionId, session);
    } else if (turnDagProposal && turnProposalConformanceFailed) {
      const gaps = Array.isArray(turnProposalConformance.gaps)
        ? turnProposalConformance.gaps.filter((item): item is string => typeof item === "string")
        : [];
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "resumable",
        reason: "dag_intent_conformance_failed",
        autoResumeEligible: false,
        detail: gaps.join("; ") || "The generated DAG does not match the explicit task structure.",
        sourceAssistantMessageId: assistantMessage.message_id,
        progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: "The plan does not yet match the steps you described. Ask My Mate to revise it, or adjust the steps in your request.",
        providerEvidence,
      });
      session.status = "planning";
      session.metadata = {
        ...getSessionMetadataObject(session),
        latest_proposal_id: turnDagProposal.proposal_id,
        latest_proposal_status: turnDagProposal.status,
        pending_decision: null,
        latest_orchestrator_intent: "dag_proposal_redraft_required",
      };
      syncSessionWorkingState(input.sessionId, session);
    } else if (latestCheckpoint.status === "resumable" && latestCheckpoint.reason === "workspace_interrupted") {
      // The failed command already established an explicit human continuation
      // boundary. Preserve it instead of converting it to a generic incomplete
      // checkpoint that Autopilot is allowed to resume immediately.
      finalCheckpoint = latestCheckpoint;
    } else if (
      latestCheckpoint.status === "resumable" &&
      latestCheckpoint.last_error_code === "conversation_provider_timeout"
    ) {
      finalCheckpoint = latestCheckpoint;
    } else if (
      latestCheckpoint.status === "resumable" &&
      latestCheckpoint.last_error_code === "conversation_provider_http_error" &&
      /HTTP 400/iu.test(latestCheckpoint.last_error_message || "")
    ) {
      // A rejected tool continuation is a user-visible recovery boundary.
      // Preserve the provider_interrupted reason and do not convert it into a
      // generic completion-contract retry that Autopilot can immediately loop.
      finalCheckpoint = latestCheckpoint;
    } else if (
      (longTaskRuntime.exhausted || providerEvidence?.budget_limit_reached === true) &&
      providerEvidence?.completion_contract.status !== "satisfied"
    ) {
      const budgetReason = longTaskRuntime.exhausted_reason || providerEvidence?.budget_limit_reason || null;
      const reason = budgetReason === "wall_time"
        ? "The long task reached its total wall-time budget."
        : budgetReason === "total_tokens"
          ? "The long task reached its cumulative token budget."
          : "The long task reached its total TurnAttempt budget.";
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "waiting_human",
        reason: "budget_limit",
        detail: reason,
        sourceAssistantMessageId: assistantMessage.message_id,
        progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: "Review progress and explicitly continue with a larger long-task budget if appropriate.",
        providerEvidence,
        longTaskRuntime,
      });
      session.status = "waiting_human";
      session.metadata = {
        ...getSessionMetadataObject(session),
        pending_decision: "Review the exhausted long-task budget before continuing.",
        latest_orchestrator_intent: "long_task_budget_exhausted",
      };
    } else if (incompleteArtifactInvocationIds.length > 0 || artifactPromiseWithoutInvocation) {
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "waiting_human",
        reason: "completion_contract_incomplete",
        detail: "The Provider described an artifact as in progress, but no server-verified output was persisted.",
        sourceAssistantMessageId: assistantMessage.message_id,
        progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: "Retry through the server-backed artifact deliverable flow.",
        providerEvidence,
      });
      session.status = "waiting_human";
    } else if (providerEvidence?.tool_round_limit_reached && providerEvidence.completion_contract.status !== "satisfied") {
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "resumable",
        reason: "tool_round_limit",
        detail: checkpointCapabilityProfile === "workspace_change"
          ? "The Provider reached its bounded tool round limit. The persistent coding transaction remains available for continuation."
          : providerEvidence.completion_contract.reason,
        sourceAssistantMessageId: assistantMessage.message_id,
        progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: checkpointCapabilityProfile === "workspace_change"
          ? "Call workspace_status and continue only the unfinished coding operations."
          : checkpointCapabilityProfile === "web_lookup"
            ? "Review saved evidence and the explicit tool budget, then continue only the unfinished lookup."
            : "Continue only the unfinished work using the saved tool receipts.",
        providerEvidence,
      });
    } else if (providerEvidence?.continuation_limit_reached && providerEvidence.completion_contract.status !== "satisfied") {
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "resumable",
        reason: "continuation_limit",
        detail: "The Provider reached its bounded continuation limit before the task finished.",
        sourceAssistantMessageId: assistantMessage.message_id,
        progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: "Continue the unfinished response from this checkpoint.",
        providerEvidence,
      });
    } else if (latestCheckpoint.status !== "failed" && providerEvidence?.completion_contract.status === "incomplete") {
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "resumable",
        reason: "completion_contract_incomplete",
        ...(desktopLocalTurn ? { autoResumeEligible: false } : {}),
        detail: providerEvidence.completion_contract.reason,
        sourceAssistantMessageId: assistantMessage.message_id,
        progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: providerEvidence.repeated_tool_call_limit_reached
          ? "Change source or strategy before continuing from the saved receipts; do not replay successful side effects."
          : "Continue only the unfinished work and verify the completion contract again.",
        providerEvidence,
      });
    } else if (latestCheckpoint.status !== "failed" && providerEvidence?.completion_contract.status === "blocked") {
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "waiting_human",
        reason: "waiting_approval",
        autoResumeEligible: !desktopLocalTurn && providerEvidence.completion_contract.auto_resume_eligible !== false,
        detail: providerEvidence.completion_contract.reason,
        sourceAssistantMessageId: assistantMessage.message_id,
        progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: providerEvidence.completion_contract.reason,
        providerEvidence,
      });
      session.status = "waiting_human";
      session.metadata = {
        ...getSessionMetadataObject(session),
        pending_decision: providerEvidence.completion_contract.reason,
        latest_orchestrator_intent: "task_completion_blocked",
      };
    } else if (
      latestCheckpoint.status === "in_progress" &&
      session.status === "waiting_human" &&
      session.metadata?.latest_orchestrator_intent === "artifact_worker_preflight_failed"
    ) {
      const errorCode = typeof session.metadata?.latest_artifact_worker_error_code === "string"
        ? session.metadata.latest_artifact_worker_error_code
        : "artifact_worker_preflight_failed";
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "waiting_human",
        reason: "workspace_interrupted",
        detail: String(session.metadata?.pending_decision || "The Artifact Worker environment is unavailable."),
        sourceAssistantMessageId: assistantMessage.message_id,
        progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: "Fix the Artifact Worker environment, then retry the artifact.",
        providerEvidence,
        errorCode,
        errorMessage: String(session.metadata?.pending_decision || "Artifact Worker environment unavailable."),
      });
    } else if (
      latestCheckpoint.status === "in_progress" &&
      session.status === "failed" &&
      session.metadata?.latest_orchestrator_intent === "artifact_worker_failed"
    ) {
      const errorCode = typeof session.metadata?.latest_artifact_worker_error_code === "string"
        ? session.metadata.latest_artifact_worker_error_code
        : "artifact_worker_failed";
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "failed",
        reason: "unrecoverable_error",
        detail: String(session.metadata?.pending_decision || "The Artifact Worker failed before producing a verified artifact."),
        sourceAssistantMessageId: assistantMessage.message_id,
        progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: "Fix the reported Artifact Worker error and send a new request.",
        providerEvidence,
        errorCode,
        errorMessage: String(session.metadata?.pending_decision || "Artifact Worker failed."),
      });
    } else if (
      latestCheckpoint.status === "in_progress" &&
      metadataStringList(session, "missing_artifact_names").length > 0
    ) {
      const missingNames = metadataStringList(session, "missing_artifact_names");
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: "waiting_human",
        reason: "completion_contract_incomplete",
        detail: `The Task cannot complete while requested files are missing: ${missingNames.join(", ")}.`,
        sourceAssistantMessageId: assistantMessage.message_id,
        progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: `Generate and verify the remaining files: ${missingNames.join(", ")}.`,
        providerEvidence,
      });
      session.status = "waiting_human";
      const artifactMetadata = getSessionMetadataObject(session);
      session.metadata = {
        ...artifactMetadata,
        pending_decision: typeof artifactMetadata.pending_decision === "string" && artifactMetadata.pending_decision.trim()
          ? artifactMetadata.pending_decision
          : `Complete the remaining requested files: ${missingNames.join(", ")}.`,
        latest_orchestrator_intent: typeof artifactMetadata.latest_orchestrator_intent === "string" &&
          artifactMetadata.latest_orchestrator_intent !== "deliver_file" &&
          artifactMetadata.latest_orchestrator_intent !== "deliver_files"
          ? artifactMetadata.latest_orchestrator_intent
          : "deliver_files_incomplete",
      };
    } else if (latestCheckpoint.status === "in_progress") {
      const waitingHuman = session.status === "waiting_human";
      // A reply the Control Plane wrote itself from durable state (status,
      // Proposal guidance, a drafted Proposal, a plan transition, a started
      // route) is the whole answer; there is no Provider contract to wait for.
      // Treating it as incomplete made the turn auto-resume until the resume
      // budget ran out.
      const controlPlaneReplyReason = !conversationTurnFailed && conversationEvidence.response_source === "deterministic_fallback"
        ? conversationEvidence.fallback_reason
        : null;
      const terminalOutcome = classifyTurnOutcome({
        providerEvidencePresent: Boolean(providerEvidence),
        providerFinishReason: providerEvidence?.finish_reason || null,
        completionContract: providerEvidence?.completion_contract ||
          (controlPlaneReplyReason !== null ? { status: "satisfied", reason: controlPlaneReplyReason } : null),
        blockedReason: waitingHuman
          ? String(session.metadata?.pending_decision || "The task requires user input or approval before it can continue.")
          : null,
        failureCode: conversationTurnFailed ? "conversation_turn_failed" : null,
      });
      const terminalStatus = checkpointStatusFor(terminalOutcome);
      finalCheckpoint = transitionTaskCheckpoint(latestCheckpoint, {
        status: terminalStatus,
        reason: terminalOutcome.kind === "completed"
          ? "turn_completed"
          : terminalOutcome.kind === "blocked"
            ? "waiting_input"
            : terminalOutcome.kind === "failed"
              ? "unrecoverable_error"
              : "completion_contract_incomplete",
        detail: terminalOutcome.kind === "completed"
          ? "The Conversation turn reached a verified completion contract."
          : terminalOutcome.kind === "blocked"
            ? terminalOutcome.reason
            : terminalOutcome.kind === "failed"
              ? `The Conversation turn failed: ${terminalOutcome.code}.`
              : terminalOutcome.kind === "incomplete"
                ? terminalOutcome.reason
                : "The Conversation turn did not reach a verifiable completion contract.",
        sourceAssistantMessageId: assistantMessage.message_id,
        progressSummary: checkpointProgress,
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: terminalStatus === "waiting_human"
          ? String(session.metadata?.pending_decision || "Provide the requested input.")
          : terminalStatus === "resumable"
            ? "Continue only the unfinished work and verify the completion contract again."
            : null,
        providerEvidence,
      });
    }
    // Delegation tools recorded their DAG on the stored Session during this
    // turn; keep those links before settling or saving (docs/146 U-27).
    carryDelegatedAgentDagLinks(session, getSession(input.sessionId));
    // Inventory rows read this so the sidebar can say "Waiting for your reply"
    // without loading every Task's checkpoints (docs/146 U-01).
    session.metadata = {
      ...getSessionMetadataObject(session),
      awaiting_user_reply: finalCheckpoint.status === "completed" &&
        finalCheckpoint.provider_state?.completion_contract?.awaiting_user_reply === true,
    };
    settleCompletedDirectConversationTask({
      sessionId: input.sessionId,
      session,
      checkpoint: finalCheckpoint,
      completionContract: conversationEvidence.completion_contract,
    });
    settleCompletedAgentDagConversationTask({
      sessionId: input.sessionId,
      session,
      checkpoint: finalCheckpoint,
    });
    taskWasCompleted = session.status === "completed";
    // The stored checklist must agree with the completed checkpoint; it is
    // what the terminal event, the stream snapshot and the next Turn read.
    if (finalCheckpoint.status === "completed") settleTaskChecklist(session);
    assertTurnLease();
    saveSession(session);
    if (providerEvidence?.resumed_human_input_action_ids?.length) {
      consumeHumanContinuation(input.sessionId, providerEvidence.resumed_human_input_action_ids);
    }
    });
    if (providerEvidence && (finalCheckpoint.status === "resumable" || finalCheckpoint.status === "waiting_human")) {
      setImmediate(() => {
        void runBackgroundMemoryReviewFailOpen(input.sessionId, {
          fetchImpl: options?.conversation?.fetchImpl,
          trigger: "checkpoint",
          triggerId: finalCheckpoint.checkpoint_id + `:${finalCheckpoint.version}`,
          sourceText: finalCheckpoint.context_summary || finalCheckpoint.progress_summary || undefined,
          sourceMessageId: assistantMessage.message_id,
        }).catch(() => undefined);
      });
    }
    const callerToolBudgetAvailable = typeof input.maxToolRounds !== "number" || accumulatedToolRounds < input.maxToolRounds;
    // DAG execution owns its own recovery boundary. Automatically replaying
    // the parent turn (or the hidden reducer turn) after a delegated tool
    // failure creates a second Provider response while child Agents are
    // already finishing, which surfaces as an interrupted message followed
    // by a spurious clarification. Resume only after the DAG/reducer publishes
    // a durable outcome or the user explicitly continues.
    const orchestrationManagedTurn =
      session.metadata?.subagent === true ||
      session.metadata?.orchestration_reduce === true ||
      session.metadata?.latest_agent_dag_aggregation_status === "running" ||
      sessionHasUnfinishedAgentDag(session);
    if (
      !desktopLocalTurn &&
      finalCheckpoint.status === "resumable" &&
      finalCheckpoint.last_error_code !== "conversation_provider_timeout" &&
      finalCheckpoint.last_error_code !== "conversation_provider_circuit_open" &&
      !(
        finalCheckpoint.last_error_code === "conversation_provider_http_error" &&
        /HTTP 400/iu.test(finalCheckpoint.last_error_message || "")
      ) &&
      (finalCheckpoint.reason === "continuation_limit" ||
        finalCheckpoint.reason === "tool_round_limit" ||
        finalCheckpoint.reason === "completion_contract_incomplete" ||
        finalCheckpoint.reason === "provider_interrupted") &&
      session.metadata?.latest_orchestrator_intent !== "orchestration_claim_rejected" &&
      !orchestrationManagedTurn &&
      finalCheckpoint.auto_resume_eligible &&
      callerToolBudgetAvailable &&
      finalCheckpoint.resume_attempts < finalCheckpoint.max_resume_attempts
    ) {
      saveSessionMessage({
        ...assistantMessage,
        content: { ...assistantMessage.content, recovery_attempt: true, publish_to_conversation: false },
      });
      await input.onPhase?.({
        phase: "retrying",
        summary: "Continuing unfinished work from the saved checkpoint; completed steps are preserved",
      });
      return {
        automatic_resume: true,
        next_input: {
          ...input,
          content: undefined,
          resumeLatestUser: true,
          automaticResume: true,
          accumulatedToolRounds,
          turnLease,
        },
      };
    }
    if (
      !desktopLocalTurn &&
      finalCheckpoint.status === "resumable" &&
      !orchestrationManagedTurn &&
      finalCheckpoint.auto_resume_eligible &&
      finalCheckpoint.resume_attempts >= finalCheckpoint.max_resume_attempts
    ) {
      runJsonStorageTransaction(() => {
        assertTurnLease();
        finalCheckpoint = transitionTaskCheckpoint(finalCheckpoint, {
          status: "failed",
          reason: "resume_limit",
          detail: "The bounded automatic resume budget was exhausted.",
          nextAction: "Review the partial result and explicitly retry with new guidance.",
        });
        session.status = "waiting_human";
        session.metadata = {
          ...getSessionMetadataObject(session),
          pending_decision: "Review the interrupted result before explicitly retrying.",
          latest_orchestrator_intent: "task_checkpoint_resume_limit",
        };
        assertTurnLease();
        saveSession(session);
      });
    }
    const { recovery_attempt: _recoveryAttempt, publish_to_conversation: _publishToConversation, ...visibleContent } = assistantMessage.content;
    assistantMessage.content = visibleContent;
    saveSessionMessage(assistantMessage);
    if (!conversationTurnFailed && finalCheckpoint.status === "completed") {
      setImmediate(async () => {
        await runBackgroundMemoryReviewFailOpen(input.sessionId, {
          fetchImpl: options?.conversation?.fetchImpl,
          sourceMessageId: userMessage.message_id,
          ...(taskWasCompleted ? {
            trigger: "task_completion" as const,
            triggerId: finalCheckpoint.checkpoint_id,
          } : {}),
        });
      });
    }
    return {
      session: buildSessionSummary(input.sessionId) || session,
      assistantMessage,
      toolRoundsUsed: accumulatedToolRounds,
      providerEvidence: providerEvidence || undefined,
      checkpointStatus: finalCheckpoint.status,
      turnFailed: conversationTurnFailed,
      terminalErrorCode: finalCheckpoint.last_error_code || null,
      terminalErrorMessage: finalCheckpoint.last_error_message || null,
    };
  }

  return { runSessionConversationTurnAttempt };
}
