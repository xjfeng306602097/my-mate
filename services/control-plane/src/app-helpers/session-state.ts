

import { agentDagAcceptanceGate, agentDagDeliveryPendingDecision } from "../agent-dag-delivery.js";

import { getDagProposal, listSessionDagProposals } from "../dag-proposal-store.js";

import { synchronizeExecutionShapeDecision } from "../orchestration-policy.js";
import { synchronizeMissionEvolution } from "../mission-evolution.js";

import { synchronizeMissionInterview } from "../interview-policy.js";

import { listSessionMessages } from "../session-message-store.js";
import { listConversationActions } from "../conversation-action-store.js";

import { type ConversationProviderEvidence } from "../conversation-provider.js";

import { syncConversationGreetingTitle } from "../conversation-intent-router.js";

import { getSession } from "../session-store.js";

import { getRunRouteOrLegacy } from "../run-route-store.js";

import { getTaskExecutionRoutePreference } from "../task-execution-route.js";

import { carryDelegatedAgentDagLinks, sessionHasUnfinishedAgentDag } from "../agent-dag-session-status.js";

import { getAgentDag, listAgentDags } from "../agent-orchestration-store.js";

import type { DagProposalRecord, MissionSpecContract, SessionRecord, SessionMessageRecord } from "../types.js";
import { isPlainObject } from "../utils.js";
import { type MissionWorkspaceProjection } from "../mission-workspace.js";

import type { PersistedMissionRouteState, PersistedMissionRevisionLineage } from "../app-helpers/session-route-types.js";

import { summarizeSessionConstraints, isMetaDraftChoiceQuestion, detectSessionMessageIntentRefined } from "./session-intent-text.js";
import { buildSessionThreadMessages } from "./session-thread-messages.js";
import { getPlanningMessageByRevision } from "./session-plan-lookup.js";
import { buildMaterializedMissionProjection } from "./mission-projection-core.js";

export function getLatestSessionGoal(sessionId: string): string | null {
  const session = getSession(sessionId);
  if (session?.current_goal && session.current_goal.trim()) {
    return session.current_goal.trim();
  }
  const messages = listSessionMessages(sessionId);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "user" || message.kind !== "text") {
      continue;
    }
    const text = message.content.text;
    if (typeof text === "string" && text.trim()) {
      return text.trim();
    }
  }
  return null;
}

export function getSessionMetadataObject(session: SessionRecord): Record<string, unknown> {
  return isPlainObject(session.metadata) ? session.metadata : {};
}

export function buildPersistedMissionContractState(
  missionProjection: MissionWorkspaceProjection,
): {
  routeState: PersistedMissionRouteState;
  requestedOutputs: string[];
  revisionLineage: PersistedMissionRevisionLineage;
  specContract: MissionSpecContract;
} {
  const route = missionProjection.missionSpec.route;
  const revisionLineage = missionProjection.missionSpec.revisionLineage;

  return {
    routeState: {
      active_revision: route.activeRevision,
      active_option: route.activeOption,
      latest_revision: route.latestRevision,
      latest_option: route.activeOption,
      confirmed_revision: route.confirmedRevision,
      confirmed_option: route.confirmedOption,
      selected_template_id: route.selectedTemplateId,
      selected_template_name: route.selectedTemplateName,
      alternative_available: route.alternativeAvailable,
      stale: route.stale,
      stale_reason: route.staleReason,
    },
    requestedOutputs: [...missionProjection.missionSpec.requestedOutputs],
    revisionLineage: {
      source_revision: revisionLineage.sourceRevision,
      source_option: revisionLineage.sourceOption,
      latest_revision: revisionLineage.latestRevision,
      confirmed_revision: revisionLineage.confirmedRevision,
      confirmed_option: revisionLineage.confirmedOption,
    },
    specContract: missionProjection.missionSpecContract,
  };
}

export function getEffectiveConstraintsSummary(sessionId: string, session: SessionRecord): string | null {
  return summarizeSessionConstraints(
    listSessionMessages(sessionId),
    session.current_goal || getLatestSessionGoal(sessionId),
  );
}

export function getSessionOpenQuestions(session: SessionRecord): string[] {
  const metadata = getSessionMetadataObject(session);
  const value = metadata.open_questions;
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .filter((item) => !isMetaDraftChoiceQuestion(item));
}

export function isExecutionAnchoredSessionStatus(status: SessionRecord["status"]): boolean {
  return [
    "running",
    "waiting_human",
    "completed",
    "failed",
    "cancelled",
  ].includes(status);
}

export function getSessionRouteStaleState(
  sessionId: string,
  session: SessionRecord,
  preloadedMessages?: SessionMessageRecord[],
): {
  planStale: boolean;
  staleReason: string | null;
} {
  const metadata = getSessionMetadataObject(session);
  const planStale = metadata.route_stale === true;
  const staleReason =
    typeof metadata.stale_reason === "string" && metadata.stale_reason.trim()
      ? metadata.stale_reason.trim()
      : null;
  if (!planStale) {
    return {
      planStale: false,
      staleReason: null,
    };
  }

  const latestRouteAnchor = getLatestMessageByKinds(sessionId, ["plan_options_card", "plan_card", "draft_card"], preloadedMessages);
  if (!latestRouteAnchor) {
    return {
      planStale,
      staleReason,
    };
  }

  const hasMutatingFollowUp = listSessionMessages(sessionId).some((message) => {
    if (
      message.role !== "user" ||
      message.kind !== "text" ||
      typeof message.content.text !== "string" ||
      message.created_at <= latestRouteAnchor.created_at
    ) {
      return false;
    }
    const intent = detectSessionMessageIntentRefined(message.content.text).intent;
    return intent === "add_constraint" || intent === "capture_goal";
  });

  if (!hasMutatingFollowUp) {
    return {
      planStale: false,
      staleReason: null,
    };
  }

  return {
    planStale,
    staleReason,
  };
}

export function clearSessionRouteStaleState(session: SessionRecord): Record<string, unknown> {
  const metadata = getSessionMetadataObject(session);
  return {
    ...metadata,
    route_stale: false,
    stale_reason: null,
  };
}

export function resolvePlanningMessageOption(
  message: SessionMessageRecord | null,
  fallbackOption?: "primary" | "alternative" | null,
): "primary" | "alternative" | null {
  if (!message) {
    return null;
  }
  if (message.kind === "plan_options_card") {
    if (message.content.selected_option === "alternative") {
      return "alternative";
    }
    if (fallbackOption === "alternative" && isPlainObject(message.content.alternative)) {
      return "alternative";
    }
    return "primary";
  }
  if (message.kind === "plan_card") {
    return "primary";
  }
  return null;
}

export function resolveSessionConfirmationTarget(
  sessionId: string,
  session: SessionRecord,
  preloadedMessages?: SessionMessageRecord[],
): {
  available: boolean;
  blocked: "no_plan" | "stale" | null;
  revision: number | null;
  option: "primary" | "alternative" | null;
  planningMessage: SessionMessageRecord | null;
  alreadyConfirmed: boolean;
} {
  const latestPlanningMessage = getLatestMessageByKinds(sessionId, ["plan_options_card", "plan_card"], preloadedMessages);
  if (!latestPlanningMessage) {
    return {
      available: false,
      blocked: "no_plan",
      revision: null,
      option: null,
      planningMessage: null,
      alreadyConfirmed: false,
    };
  }

  const metadata = getSessionMetadataObject(session);
  const planStale = metadata.route_stale === true;
  const revision =
    typeof latestPlanningMessage.content.revision === "number"
      ? latestPlanningMessage.content.revision
      : null;
  const option = resolvePlanningMessageOption(latestPlanningMessage, session.confirmed_plan_option);
  const alreadyConfirmed =
    revision !== null &&
    option !== null &&
    session.confirmed_plan_revision === revision &&
    session.confirmed_plan_option === option;

  if (planStale) {
    return {
      available: false,
      blocked: "stale",
      revision,
      option,
      planningMessage: latestPlanningMessage,
      alreadyConfirmed,
    };
  }

  return {
    available: revision !== null && option !== null,
    blocked: revision !== null && option !== null ? null : "no_plan",
    revision,
    option,
    planningMessage: latestPlanningMessage,
    alreadyConfirmed,
  };
}

export function buildSessionWorkspaceState(
  sessionId: string,
  session: SessionRecord,
  preloadedMessages?: SessionMessageRecord[],
): Record<string, unknown> {
  const threadMessages = preloadedMessages ?? buildSessionThreadMessages(sessionId);
  const latestPlanningMessage = getLatestMessageByKinds(sessionId, ["plan_options_card", "plan_card"], threadMessages);
  const latestDraftMessage = getLatestMessageByKinds(sessionId, ["draft_card"], threadMessages);
  const latestRunSummary = getLatestMessageByKinds(sessionId, ["summary_card"], threadMessages);
  const latestSubtask = getLatestMessageByKinds(sessionId, ["subtask_card"], threadMessages);
  const dagProposals = listSessionDagProposals(sessionId);
  const latestProposal = dagProposals[0] || null;
  // A replaced review draft remains in history, but cannot block the current plan.
  const latestReviewReadyProposal = latestProposal?.status === "review_ready" ? latestProposal : null;
  const pendingApprovalCount = threadMessages.filter((message) => message.kind === "approval_card").length;
  const pendingHumanInputCount = threadMessages.filter((message) => message.kind === "human_input_card").length;
  const artifactCount = threadMessages.filter((message) => message.kind === "artifact_card").length;
  const interventionMessages = threadMessages.filter((message) => message.kind === "intervention_card");
  const dagPatchMessages = threadMessages.filter((message) => message.kind === "dag_patch_card");
  const pendingInterventionCount = interventionMessages.filter((message) => {
    const status = typeof message.content.status === "string" ? message.content.status : "";
    return status === "queued_for_next_pass" || status === "needs_review" || status === "recorded";
  }).length;
  const pendingDagPatchCount = dagPatchMessages.filter((message) => {
    const status = typeof message.content.status === "string" ? message.content.status : "";
    return status === "proposed" || status === "needs_confirmation";
  }).length;
  const latestIntervention = interventionMessages[interventionMessages.length - 1] || null;
  const latestDagPatch = dagPatchMessages[dagPatchMessages.length - 1] || null;
  const metadata = getSessionMetadataObject(session);
  const { planStale, staleReason } = getSessionRouteStaleState(sessionId, session, threadMessages);
  const confirmedPlanningMessage =
    typeof session.confirmed_plan_revision === "number"
      ? getPlanningMessageByRevision(sessionId, session.confirmed_plan_revision)
      : null;
  const activePlanningMessage = isExecutionAnchoredSessionStatus(session.status)
    ? confirmedPlanningMessage || latestPlanningMessage
    : latestPlanningMessage || confirmedPlanningMessage;
  const activePlanRevision =
    activePlanningMessage && typeof activePlanningMessage.content.revision === "number"
      ? activePlanningMessage.content.revision
      : null;
  const activePlanOption =
    activePlanningMessage === confirmedPlanningMessage && session.confirmed_plan_option
      ? session.confirmed_plan_option
      : resolvePlanningMessageOption(activePlanningMessage, session.confirmed_plan_option);
  const selectedPlanOptionContent =
    activePlanningMessage?.kind === "plan_options_card"
      ? activePlanningMessage.content[activePlanOption || "primary"]
      : null;
  const activePlanContent: Record<string, unknown> | null =
    activePlanningMessage?.kind === "plan_options_card"
      ? isPlainObject(selectedPlanOptionContent)
        ? selectedPlanOptionContent
        : null
      : activePlanningMessage?.kind === "plan_card"
        ? activePlanningMessage.content
        : null;
  const activePlanValidation = isPlainObject(activePlanContent?.validation)
    ? activePlanContent.validation
    : null;
  const activePlanWarnings = Array.isArray(activePlanValidation?.warnings)
    ? activePlanValidation.warnings.filter((item): item is string => typeof item === "string")
    : [];
  const activePlanNodeCount =
    isPlainObject(activePlanContent?.candidate_plan) &&
    Array.isArray(activePlanContent.candidate_plan.compiled_nodes)
      ? activePlanContent.candidate_plan.compiled_nodes.length
      : null;
  const activePlanReadyFrontierCount =
    isPlainObject(activePlanContent?.candidate_plan) &&
    Array.isArray(activePlanContent.candidate_plan.frontier)
      ? activePlanContent.candidate_plan.frontier.length
      : null;
  const draftTemplate = latestDraftMessage && isPlainObject(latestDraftMessage.content.draft_template)
    ? latestDraftMessage.content.draft_template
    : null;
  const latestSubtaskProgress = latestSubtask && isPlainObject(latestSubtask.content.progress)
    ? latestSubtask.content.progress
    : null;
  const latestPlanRevision =
    latestPlanningMessage && typeof latestPlanningMessage.content.revision === "number"
      ? latestPlanningMessage.content.revision
      : null;
  const latestPlanOption = resolvePlanningMessageOption(latestPlanningMessage, session.confirmed_plan_option);
  const hasActiveDraft = !!latestDraftMessage;
  const hasActivePlan = !!latestPlanningMessage;
  const hasConfirmedPlan = typeof session.confirmed_plan_revision === "number";
  const needsPlanConfirmation =
    !!latestPlanningMessage &&
    !planStale &&
    !(
      hasConfirmedPlan &&
      latestPlanRevision !== null &&
      latestPlanRevision === session.confirmed_plan_revision &&
      latestPlanOption !== null &&
      latestPlanOption === session.confirmed_plan_option
    );
  const needsConfirmation = latestReviewReadyProposal !== null || needsPlanConfirmation;
  const needsReplan = planStale && (hasActiveDraft || hasActivePlan) && !isExecutionAnchoredSessionStatus(session.status);
  const recommendedConfirmationTarget = resolveSessionConfirmationTarget(sessionId, session, threadMessages);
  const nextRecommendedAction = (() => {
    if (pendingApprovalCount > 0) {
      return {
        action: "approve",
        label: "Resolve approvals",
        detail: "Approve or reject the pending step so the run can continue.",
      };
    }
    if (pendingHumanInputCount > 0) {
      return {
        action: "input",
        label: "Submit requested input",
        detail: "Provide the missing structured input so the current node can resume.",
      };
    }
    if (latestReviewReadyProposal) {
      return {
        action: "confirm",
        label: "Review execution plan",
        detail: "Check the steps and who does them, then approve the plan to start.",
      };
    }
    if (session.status === "running" || session.status === "waiting_human") {
      if (pendingDagPatchCount > 0) {
        return {
          action: "review_patch",
          label: "Review proposed change",
          detail:
            latestDagPatch && typeof latestDagPatch.content.summary === "string"
              ? `A DAG patch proposal is waiting for review: ${latestDagPatch.content.summary}`
              : "A runtime patch proposal is waiting for review.",
        };
      }
      if (pendingInterventionCount > 0) {
        return {
          action: "review_intervention",
          label: "Intervention captured",
          detail:
            latestIntervention && typeof latestIntervention.content.summary === "string"
              ? `The latest runtime guidance is recorded for review: ${latestIntervention.content.summary}`
              : "Runtime guidance is recorded in the workspace for the next orchestration pass.",
        };
      }
      return {
        action: "monitor",
        label: "Monitor execution",
        detail: "Watch the live run narrative and intervene only if a gate appears.",
      };
    }
    if (session.status === "completed") {
      return {
        action: "review",
        label: "Review outputs",
        detail: "Inspect the final summary and returned artifacts before issuing the next revision.",
      };
    }
    if (needsReplan) {
      return {
        action: hasActivePlan ? "revise" : "draft",
        label: hasActivePlan ? "Revise the route" : "Refresh the draft",
        detail:
          staleReason ||
          (hasActivePlan
            ? "The latest instruction changed the task framing, so the current plan should be revised."
            : "The latest instruction changed the task framing, so the current draft should be refreshed."),
      };
    }
    if (hasActivePlan && needsConfirmation) {
      return {
        action: "confirm",
        label: "Confirm a route",
        detail: "Lock the preferred plan option before opening a real run.",
      };
    }
    if (hasConfirmedPlan) {
      return activePlanValidation?.passed
        ? {
            action: "run",
            label: "Launch the run",
            detail: "Open a strict run from the confirmed plan option.",
          }
        : {
            action: "revise",
            label: "Revise the confirmed route",
            detail: "The confirmed option still carries warnings that should be addressed before a strict run.",
          };
    }
    if (hasActiveDraft) {
      return {
        action: "plan",
        label: "Create plan options",
        detail: "Promote the current DAG draft into a primary route and a backup route.",
      };
    }
    return {
      action: "clarify",
      label: "Continue the conversation",
      detail: "Tell My Mate the outcome you want and anything it must respect, and it will pick how to do the work.",
    };
  })();

  return {
    stage:
      session.status === "completed"
        ? "deliver"
        : latestReviewReadyProposal && !latestDraftMessage
          ? "confirm"
          : session.status === "waiting_human"
            ? "waiting"
            : session.status === "running"
              ? "execute"
              : typeof session.confirmed_plan_revision === "number"
                ? "confirm"
                : latestPlanningMessage
                  ? "compare"
                  : latestDraftMessage
                    ? "draft"
                    : "understand",
    working_goal:
      typeof metadata.working_goal === "string" && metadata.working_goal.trim()
        ? metadata.working_goal.trim()
        : session.current_goal,
    constraints_summary: getEffectiveConstraintsSummary(sessionId, session),
    pending_decision:
      typeof metadata.pending_decision === "string" && metadata.pending_decision.trim()
        ? metadata.pending_decision.trim()
        : latestReviewReadyProposal
          ? "Check the steps and who does them, then approve the plan to start."
          : null,
    open_questions: getSessionOpenQuestions(session),
    latest_orchestrator_intent:
      typeof metadata.latest_orchestrator_intent === "string" && metadata.latest_orchestrator_intent.trim()
        ? metadata.latest_orchestrator_intent.trim()
        : null,
    draft_template_id:
      draftTemplate && typeof draftTemplate.template_id === "string" && draftTemplate.template_id.trim()
        ? draftTemplate.template_id.trim()
        : null,
    draft_template_name:
      draftTemplate && typeof draftTemplate.name === "string" && draftTemplate.name.trim()
        ? draftTemplate.name.trim()
        : null,
    draft_node_count:
      draftTemplate && Array.isArray(draftTemplate.nodes) ? draftTemplate.nodes.length : null,
    has_active_draft: hasActiveDraft,
    active_plan_revision: activePlanRevision,
    active_plan_option: activePlanOption,
    latest_plan_revision: latestPlanRevision,
    latest_plan_option: latestPlanOption,
    has_active_plan: hasActivePlan,
    has_confirmed_plan: hasConfirmedPlan,
    active_plan_template_id:
      activePlanContent && typeof activePlanContent.template_id === "string" && activePlanContent.template_id.trim()
        ? activePlanContent.template_id.trim()
        : null,
    active_plan_template_name:
      activePlanContent && typeof activePlanContent.template_name === "string" && activePlanContent.template_name.trim()
        ? activePlanContent.template_name.trim()
        : null,
    active_plan_node_count: activePlanNodeCount,
    active_plan_ready_frontier_count: activePlanReadyFrontierCount,
    active_plan_warning_count: activePlanWarnings.length,
    active_plan_ready_for_strict_run:
      typeof activePlanValidation?.passed === "boolean"
        ? activePlanValidation.passed && activePlanWarnings.length === 0
        : null,
    active_plan_first_warning: activePlanWarnings[0] || null,
    confirmed_plan_revision: session.confirmed_plan_revision,
    confirmed_plan_option: session.confirmed_plan_option,
    plan_stale: planStale,
    stale_reason: staleReason,
    needs_replan: needsReplan,
    needs_confirmation: needsConfirmation,
    latest_proposal_id: latestProposal?.proposal_id || null,
    latest_proposal_status: latestProposal?.status || null,
    suggested_plan_revision: recommendedConfirmationTarget.revision,
    suggested_plan_option: recommendedConfirmationTarget.option,
    next_recommended_action: nextRecommendedAction.action,
    next_recommended_label: nextRecommendedAction.label,
    next_recommended_detail: nextRecommendedAction.detail,
    latest_run_id: session.latest_run_id,
    run_status: latestRunSummary && typeof latestRunSummary.content.status === "string"
      ? latestRunSummary.content.status
      : null,
    latest_run_summary:
      latestRunSummary && typeof latestRunSummary.content.current_summary === "string"
        ? latestRunSummary.content.current_summary
        : null,
    latest_subtask:
      latestSubtask && typeof latestSubtask.content.node_name === "string"
        ? {
            node_name: latestSubtask.content.node_name,
            status:
              typeof latestSubtask.content.status === "string"
                ? latestSubtask.content.status
                : null,
            progress_percent:
              latestSubtaskProgress && typeof latestSubtaskProgress.percent === "number"
                ? latestSubtaskProgress.percent
                : null,
            progress_message:
              latestSubtaskProgress && typeof latestSubtaskProgress.message === "string"
                ? latestSubtaskProgress.message
                : null,
          }
        : null,
    pending_approval_count: pendingApprovalCount,
    pending_human_input_count: pendingHumanInputCount,
    pending_intervention_count: pendingInterventionCount,
    pending_dag_patch_count: pendingDagPatchCount,
    latest_intervention_id:
      latestIntervention && typeof latestIntervention.content.intervention_id === "string"
        ? latestIntervention.content.intervention_id
        : null,
    latest_intervention_kind:
      latestIntervention && typeof latestIntervention.content.kind === "string"
        ? latestIntervention.content.kind
        : null,
    latest_intervention_status:
      latestIntervention && typeof latestIntervention.content.status === "string"
        ? latestIntervention.content.status
        : null,
    latest_intervention_summary:
      latestIntervention && typeof latestIntervention.content.summary === "string"
        ? latestIntervention.content.summary
        : null,
    latest_dag_patch_id:
      latestDagPatch && typeof latestDagPatch.content.patch_id === "string"
        ? latestDagPatch.content.patch_id
        : null,
    latest_dag_patch_status:
      latestDagPatch && typeof latestDagPatch.content.status === "string"
        ? latestDagPatch.content.status
        : null,
    latest_dag_patch_summary:
      latestDagPatch && typeof latestDagPatch.content.summary === "string"
        ? latestDagPatch.content.summary
        : null,
    artifact_count: artifactCount,
  };
}

export function getLatestMessageByKinds(
  sessionId: string,
  kinds: SessionMessageRecord["kind"][],
  preloadedMessages?: SessionMessageRecord[],
): SessionMessageRecord | null {
  const messages = preloadedMessages ?? buildSessionThreadMessages(sessionId);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (kinds.includes(message.kind)) {
      return message;
    }
  }
  return null;
}

export function syncSessionWorkingState(sessionId: string, session: SessionRecord): void {
  syncConversationGreetingTitle(session);
  const threadMessages = buildSessionThreadMessages(sessionId);
  const workspaceState = buildSessionWorkspaceState(sessionId, session, threadMessages);
  const missionProjection = buildMaterializedMissionProjection({
    session,
    messages: threadMessages,
    workspaceState,
    runRoute: session.latest_run_id
      ? getRunRouteOrLegacy(session.latest_run_id)
      : null,
  });
  const persistedMissionState = buildPersistedMissionContractState(missionProjection);
  const metadata = getSessionMetadataObject(session);
  session.metadata = {
    ...metadata,
    workspace_state: workspaceState,
    mission_route_state: persistedMissionState.routeState,
    mission_requested_outputs: persistedMissionState.requestedOutputs,
    mission_revision_lineage: persistedMissionState.revisionLineage,
    mission_spec_contract: persistedMissionState.specContract,
  };
  session.mission_spec = missionProjection.missionSpec;
  session.mission_spec_contract = missionProjection.missionSpecContract;
  session.mission_snapshot = missionProjection.missionSnapshot;
  if (missionProjection.missionSpecContract) {
    const evolution = synchronizeMissionEvolution({
      missionSpec: missionProjection.missionSpecContract,
      sourceMessageId: missionProjection.missionSpecContract.latestUserMessageId,
    });
    const interview = synchronizeMissionInterview({
      revision: evolution.revision,
      delta: evolution.delta,
    });
    const autonomyMode = metadata.autonomy_mode === "review_first" || metadata.autonomy_mode === "autopilot"
      ? metadata.autonomy_mode
      : "assisted";
    const routePreference = getTaskExecutionRoutePreference(session);
    const executionShape = synchronizeExecutionShapeDecision({
      revision: evolution.revision,
      interviewDecision: interview.decision,
      autonomyMode,
      selectedTemplateId: missionProjection.missionSpecContract.route.selectedTemplateId,
      userSelectedShape: routePreference.mode === "direct"
        ? "direct"
        : routePreference.mode === "workflow"
          ? "durable_dag"
          : null,
      confirmedDag: !!session.confirmed_proposal_id,
    });
    session.metadata = {
      ...getSessionMetadataObject(session),
      mission_spec_revision_id: evolution.revision.revision_id,
      mission_spec_revision: evolution.revision.revision,
      mission_delta_id: evolution.delta.delta_id,
      mission_delta_classification: evolution.delta.classification,
      interview_decision_id: interview.decision.decision_id,
      interview_mode: interview.decision.mode,
      mission_interview_id: interview.interview.interview_id,
      mission_interview_status: interview.interview.status,
      execution_shape_decision_id: executionShape.decision.decision_id,
      execution_shape_recommended: executionShape.decision.recommended_shape,
      execution_shape_selected: executionShape.decision.selected_shape,
      execution_shape_status: executionShape.decision.selection_status,
    };
  }
}

export function reopenTerminalConversationTask(session: SessionRecord): boolean {
  if (!["completed", "failed", "cancelled"].includes(session.status)) return false;
  session.status = "draft";
  session.metadata = {
    ...getSessionMetadataObject(session),
    open_questions: [],
    pending_decision: null,
    latest_orchestrator_intent: "task_follow_up_started",
  };
  return true;
}

export function settleCompletedDirectConversationTask(input: {
  sessionId: string;
  session: SessionRecord;
  checkpoint: import("../types.js").TaskCheckpointRecord;
  completionContract?: ConversationProviderEvidence["completion_contract"];
}): boolean {
  const metadata = getSessionMetadataObject(input.session);
  const decision = isPlainObject(metadata.orchestration_decision)
    ? metadata.orchestration_decision
    : null;
  const directExecution = decision?.mode === "direct" && decision.requires_dag === false;
  const hasOpenQuestions = getSessionOpenQuestions(input.session).length > 0;
  const contract = input.completionContract || input.checkpoint.provider_state?.completion_contract;
  const completionSatisfied = input.checkpoint.status === "completed" &&
    contract?.status === "satisfied" && !("awaiting_user_reply" in contract && contract.awaiting_user_reply === true);
  const hasDurableExecution =
    !!input.session.confirmed_proposal_id ||
    !!input.session.latest_run_id ||
    input.session.active_run_ids.length > 0 ||
    listSessionDagProposals(input.sessionId).some((proposal) =>
      ["review_ready", "confirmed"].includes(proposal.status)) ||
    sessionHasUnfinishedAgentDag(input.session);
  if (
    !directExecution ||
    !completionSatisfied ||
    hasOpenQuestions ||
    hasDurableExecution ||
    input.session.status === "waiting_human"
  ) return false;

  input.session.status = "completed";
  input.session.metadata = {
    ...metadata,
    open_questions: [],
    pending_decision: null,
    latest_orchestrator_intent: "task_completed",
    latest_completion_summary: input.checkpoint.progress_summary || null,
  };
  syncSessionWorkingState(input.sessionId, input.session);
  return true;
}

export function settleCompletedAgentDagConversationTask(input: {
  sessionId: string;
  session: SessionRecord;
  checkpoint: import("../types.js").TaskCheckpointRecord;
}): boolean {
  if (
    input.checkpoint.status !== "completed" ||
    input.checkpoint.provider_state?.completion_contract.status !== "satisfied"
  ) return false;
  const metadata = getSessionMetadataObject(input.session);
  const dagId = typeof metadata.latest_aggregated_agent_dag_id === "string"
    ? metadata.latest_aggregated_agent_dag_id
    : null;
  const persisted = getSession(input.sessionId);
  if (persisted) carryDelegatedAgentDagLinks(input.session, persisted);
  if (sessionHasUnfinishedAgentDag(input.session) ||
    typeof input.session.metadata.latest_agent_dag_id === "string" && input.session.metadata.latest_agent_dag_id !== dagId) return false;
  const dag = dagId ? getAgentDag(input.session.workspace_id || "default", dagId) : null;
  if (
    !dag ||
    dag.status !== "completed" ||
    metadata.latest_agent_dag_aggregation_status !== "completed" ||
    metadata.latest_agent_dag_aggregation_dag_status !== "completed" ||
    !agentDagAcceptanceGate(dag).allowed ||
    agentDagDeliveryPendingDecision(dag, input.session) !== null
  ) return false;
  if (persisted && ["failed", "cancelled"].includes(persisted.status)) return false;
  if (persisted?.status === "completed") {
    Object.assign(input.session, persisted);
    return true;
  }
  input.session.status = "completed";
  input.session.metadata = {
    ...getSessionMetadataObject(input.session),
    open_questions: [],
    pending_decision: null,
    latest_orchestrator_intent: "agent_dag_aggregated",
  };
  syncSessionWorkingState(input.sessionId, input.session);
  return true;
}

/**
 * A provider turn may contain a failed speculative tool call followed by a
 * successful repair.  Completion evidence intentionally preserves both
 * actions for audit, but a valid DAG proposal is still a user-facing
 * checkpoint and must stop the turn in proposal review instead of leaving
 * the session resumable/Working forever.
 */
export function findDagProposalCreatedByTurn(
  sessionId: string,
  turnStartedAt: string,
): DagProposalRecord | null {
  const action = listConversationActions(sessionId)
    .filter((candidate) =>
      candidate.tool_name === "dag_propose" &&
      candidate.status === "succeeded" &&
      candidate.created_at >= turnStartedAt,
    )
    .sort((left, right) => right.created_at.localeCompare(left.created_at))[0];
  if (!action || !action.result || typeof action.result !== "object") {
    return listSessionDagProposals(sessionId)
      .filter((proposal) => proposal.created_at >= turnStartedAt)
      .sort((left, right) => right.created_at.localeCompare(left.created_at))[0] || null;
  }
  const result = action.result as Record<string, unknown>;
  const proposalValue = result.proposal;
  const proposalId = proposalValue && typeof proposalValue === "object"
    ? (proposalValue as Record<string, unknown>).proposal_id
    : null;
  if (typeof proposalId !== "string" || !proposalId.trim()) return null;
  const proposal = getDagProposal(sessionId, proposalId);
  return proposal && (proposal.status === "draft" || proposal.status === "review_ready")
    ? proposal
    : null;
}

export function buildAuthoritativeConversationStatus(sessionId: string, userText: string): string {
  const session = getSession(sessionId);
  const usesChinese = /[\u3400-\u9fff]/u.test(userText);
  if (!session) return usesChinese ? "任务不存在。" : "The Task no longer exists.";
  const proposals = listSessionDagProposals(sessionId);
  const latestProposal = proposals[0] || null;
  const metadata = getSessionMetadataObject(session);
  const dagId = typeof metadata.latest_agent_dag_id === "string" && metadata.latest_agent_dag_id.trim()
    ? metadata.latest_agent_dag_id.trim()
    : latestProposal?.compiled_agent_dag_id || null;
  const sessionDags = listAgentDags(session.workspace_id || "default", sessionId);
  const dag = sessionDags.find((candidate) => candidate.dag_id === dagId) || sessionDags[0] || null;
  if (dag) {
    const statusCounts = dag.nodes.reduce<Record<string, number>>((counts, node) => {
      counts[node.status] = (counts[node.status] || 0) + 1;
      return counts;
    }, {});
    const running = statusCounts.running || 0;
    const completed = statusCounts.completed || 0;
    const waiting = (statusCounts.waiting_human || 0) + (statusCounts.blocked || 0);
    const failed = statusCounts.failed || 0;
    return usesChinese
      ? `真实 Agent DAG ${dag.dag_id} 当前状态：${dag.status}。节点共 ${dag.nodes.length} 个，已完成 ${completed}，执行中 ${running}，等待人工 ${waiting}，失败 ${failed}。Token 用量 ${dag.budget_usage.tokens}；此状态来自 Control Plane 持久记录。`
      : `Agent DAG ${dag.dag_id} is ${dag.status}. ${completed}/${dag.nodes.length} nodes completed, ${running} running, ${waiting} waiting for human input, and ${failed} failed. Token usage is ${dag.budget_usage.tokens}. This status comes from the durable Control Plane record.`;
  }
  if (latestProposal?.status === "draft" || latestProposal?.status === "review_ready") {
    return usesChinese
      ? `DAG Proposal ${latestProposal.proposal_id} 已生成，当前为 ${latestProposal.status}，正在等待确认；尚未启动任何 Agent DAG。`
      : `DAG Proposal ${latestProposal.proposal_id} is ${latestProposal.status} and awaiting confirmation. No Agent DAG has started yet.`;
  }
  if (latestProposal?.status === "confirmed") {
    return usesChinese
      ? `DAG Proposal ${latestProposal.proposal_id} 已确认，但没有找到已启动的 Agent DAG。可以明确发送“开始执行”。`
      : `DAG Proposal ${latestProposal.proposal_id} is confirmed, but no started Agent DAG exists. Send “start execution” to run it.`;
  }
  return usesChinese
    ? `当前没有真实 DAG Proposal、Agent DAG 或 Run。任务状态为 ${session.status}。`
    : `No durable DAG Proposal, Agent DAG, or Run exists. The Task status is ${session.status}.`;
}
