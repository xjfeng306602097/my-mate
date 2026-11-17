

import type { DeterministicConversationEvidence } from '../conversation-artifact-types.js';

import { isEditableDagProposal, listSessionDagProposals } from "../dag-proposal-store.js";

import { evaluateOrchestrationPolicy } from "../orchestration-policy.js";

import { withoutNegatedReviewRequests } from "../orchestration-signals.js";

import { listSessionMessages } from "../session-message-store.js";

import { type ConversationProviderEvidence } from "../conversation-provider.js";
import { projectConversationCapabilities } from "../conversation-capability-projection.js";

import { resolveSessionConversationIntent, routeConversationIntent } from "../conversation-intent-router.js";
import { refineConversationIntent } from "../conversation-intent-intelligence.js";

import { getTaskExecutionRoutePreference } from "../task-execution-route.js";

import { sessionHasUnfinishedAgentDag } from "../agent-dag-session-status.js";

import { getAgentDag } from "../agent-orchestration-store.js";

import type { SessionRecord, SessionMessageRecord } from "../types.js";
import { isPlainObject, nowIso } from "../utils.js";

import { type ConversationWorkspaceChangeSummary, filterActionableDagProposals } from "../app-helpers/conversation-turn-support.js";

import { appendSessionMessage, extractPlanOptionExecutionConfig } from "../app-helpers/session-plan.js";

import { syncSessionWorkingState, getSessionMetadataObject, resolveSessionConfirmationTarget, clearSessionRouteStaleState, getLatestSessionGoal, getLatestMessageByKinds } from "../app-helpers/session-state.js";
import { buildSessionTurnUserRead, buildSessionWorkspaceImpact, buildSessionGeneratedOutputs, isExplicitOrchestrationContinuation, detectSessionMessageIntentRefined, summarizeSessionConstraints, buildOrchestratorDecisionText, inferSessionOpenQuestions, pickPrimaryOpenQuestion, inferConstraintEffect, buildSessionTurnSummary } from "../app-helpers/session-intent.js";

import { type CreateAppOptions } from "../app-helpers/app-options.js";

export interface SessionInterpretContextDeps {
  options: CreateAppOptions | undefined;
}

export function createSessionInterpretContext(deps: SessionInterpretContextDeps) {
  const { options } = deps;

  function persistSessionDecisionArtifacts(input: {
    session: SessionRecord;
    sessionId: string;
    interpretation: Awaited<ReturnType<typeof interpretSessionMessage>>;
    userText: string;
    orchestratorText: string;
    turnSummaryText?: string;
    conversationEvidence?: ConversationProviderEvidence | DeterministicConversationEvidence;
    workspaceChangeSummary?: ConversationWorkspaceChangeSummary | null;
    createdAt?: string;
    publishToConversation?: boolean;
  }): SessionMessageRecord {
    const orchestratorMessage = appendSessionMessage({
      sessionId: input.sessionId,
      role: "orchestrator",
      kind: "text",
      content: {
        text: input.orchestratorText,
        ...(input.conversationEvidence || { response_source: "deterministic_fallback" }),
        ...(input.publishToConversation === false ? {
          recovery_attempt: true,
          publish_to_conversation: false,
        } : {}),
        ...(input.workspaceChangeSummary ? {
          workspace_change_set_id: input.workspaceChangeSummary.change_set_id,
          workspace_change_summary: input.workspaceChangeSummary,
        } : {}),
      },
      createdAt: input.createdAt,
    });
    appendSessionMessage({
      sessionId: input.sessionId,
      role: "system",
      kind: "goal_update_card",
      content: {
        working_goal: input.interpretation.workingGoal,
        constraints_summary: input.interpretation.constraintsSummary,
        open_questions: input.interpretation.openQuestions,
      },
      createdAt: input.createdAt,
    });
    appendSessionMessage({
      sessionId: input.sessionId,
      role: "system",
      kind: "decision_card",
      content: {
        pending_decision: input.interpretation.pendingDecision,
        latest_orchestrator_intent: input.interpretation.intent,
      },
      createdAt: input.createdAt,
    });
    syncSessionWorkingState(input.sessionId, input.session);
    const workspaceState = getSessionMetadataObject(input.session).workspace_state as Record<string, unknown>;
    const autoTransition =
      input.interpretation.shouldAutoDraft
        ? "draft"
        : input.interpretation.shouldAutoPlan
          ? "plan"
          : input.interpretation.shouldAutoRevise
            ? "revise"
            : input.interpretation.intent === "ask_run"
              ? "run"
              : null;
    appendSessionMessage({
      sessionId: input.sessionId,
      role: "orchestrator",
      kind: "orchestrator_turn",
      content: {
        source_assistant_message_id: orchestratorMessage.message_id,
        intent: input.interpretation.intent,
        summary: input.turnSummaryText || input.interpretation.turnText,
        narrative_reply: input.orchestratorText,
        user_text: input.userText,
        user_read: buildSessionTurnUserRead({
          intent: input.interpretation.intent,
          userText: input.userText,
          workingGoal: input.interpretation.workingGoal,
          constraintsSummary: input.interpretation.constraintsSummary,
        }),
        workspace_impact: buildSessionWorkspaceImpact({
          intent: input.interpretation.intent,
          pendingDecision: input.interpretation.pendingDecision,
          routeShouldGoStale: input.interpretation.shouldMarkRouteStale,
          staleReason: input.interpretation.staleReason,
          workingGoal: input.interpretation.workingGoal,
          constraintsSummary: input.interpretation.constraintsSummary,
          primaryOpenQuestion: input.interpretation.primaryOpenQuestion,
          constraintEffect: input.interpretation.constraintEffect,
          shouldAutoDraft: input.interpretation.shouldAutoDraft,
        }),
        next_action_label:
          typeof workspaceState?.next_recommended_label === "string"
            ? workspaceState.next_recommended_label
            : autoTransition === "draft"
              ? "Draft the workflow"
              : autoTransition === "plan"
                ? "Create plan options"
                : autoTransition === "revise"
                  ? "Revise the route"
                  : autoTransition === "run"
                    ? "Open execution"
                    : "Continue the thread",
        next_action_detail:
          typeof workspaceState?.next_recommended_detail === "string"
            ? workspaceState.next_recommended_detail
            : input.interpretation.pendingDecision,
        generated_outputs: buildSessionGeneratedOutputs({
          intent: input.interpretation.intent,
          workingGoal: input.interpretation.workingGoal,
          constraintsSummary: input.interpretation.constraintsSummary,
          openQuestions: input.interpretation.openQuestions,
          routeShouldGoStale: input.interpretation.shouldMarkRouteStale,
          workspaceState,
          primaryOpenQuestion: input.interpretation.primaryOpenQuestion,
          constraintEffect: input.interpretation.constraintEffect,
        }),
        workspace_stage:
          typeof workspaceState?.stage === "string"
            ? workspaceState.stage
            : null,
        auto_transition: autoTransition,
      },
      createdAt: input.createdAt,
    });
    appendSessionMessage({
      sessionId: input.sessionId,
      role: "system",
      kind: "workspace_snapshot_card",
      content: workspaceState,
      createdAt: input.createdAt,
    });
    input.session.updated_at = orchestratorMessage.created_at;
    input.session.last_orchestrator_message_id = orchestratorMessage.message_id;
    return orchestratorMessage;
  }

  /** Lock the unambiguous plan route resolved from the thread (moved from the HTTP-only path). */
  function lockSessionPlanRoute(
    session: SessionRecord,
    target: ReturnType<typeof resolveSessionConfirmationTarget>,
    interpretation: Awaited<ReturnType<typeof interpretSessionMessage>>,
  ): void {
    if (target.revision === null || target.option === null) return;
    session.confirmed_plan_revision = target.revision;
    session.confirmed_plan_option = target.option;
    const executionConfig = extractPlanOptionExecutionConfig(
      target.planningMessage && target.planningMessage.kind === "plan_options_card"
        ? { ...target.planningMessage, content: { ...target.planningMessage.content, selected_option: target.option } }
        : target.planningMessage,
    );
    session.current_plan_summary = executionConfig
      ? `Confirmed plan v${target.revision} (${target.option}) using ${executionConfig.template_id}.`
      : `Confirmed plan v${target.revision} (${target.option}).`;
    session.metadata = {
      ...clearSessionRouteStaleState(session),
      working_goal: session.current_goal,
      constraints_summary: typeof session.metadata?.constraints_summary === "string"
        ? session.metadata.constraints_summary as string
        : interpretation.constraintsSummary,
      open_questions: interpretation.openQuestions,
      pending_decision: "The execution source is locked. Run it when you are ready, or revise from this confirmed route.",
      latest_orchestrator_intent: "confirm_ready",
    };
  }

  async function interpretSessionMessage(input: {
    sessionId: string;
    session: SessionRecord;
    userText: string;
    seededGoal: boolean;
    signal?: AbortSignal;
  }): Promise<{
    intent: ReturnType<typeof detectSessionMessageIntentRefined>["intent"];
    workingGoal: string | null;
    constraintsSummary: string | null;
    pendingDecision: string | null;
    openQuestions: string[];
    primaryOpenQuestion: string | null;
    turnText: string;
    shouldAutoDraft: boolean;
    shouldAutoPlan: boolean;
    shouldAutoRevise: boolean;
    reviseInstructions: string | null;
    shouldMarkRouteStale: boolean;
    staleReason: string | null;
    constraintEffect: string | null;
    orchestrationDecision: ReturnType<typeof evaluateOrchestrationPolicy>;
  }> {
    const deterministicIntent = routeConversationIntent(input.userText);
    const initiallyRouted = input.seededGoal
      ? { ...deterministicIntent, intent: "capture_goal" as const, confidence: 1 }
      : projectConversationCapabilities({ message: input.userText, mode: "direct", requiresDag: false }).profile === "clock_lookup"
        ? deterministicIntent
      : await refineConversationIntent(input.session, deterministicIntent, {
          fetchImpl: options?.conversation?.fetchImpl,
          signal: input.signal,
        });
    const proposals = listSessionDagProposals(input.sessionId);
    const actionableProposals = filterActionableDagProposals(proposals, (dagId) =>
      getAgentDag(input.session.workspace_id || "default", dagId)?.status ?? null,
    );
    // A Task the user set to Workflow is planned as one even when its wording
    // alone would not cross the durable-Workflow threshold (docs/146 U-04).
    const executionRoute = getTaskExecutionRoutePreference(input.session);
    const workflowRouteSelected = executionRoute.mode === "workflow";
    const workflowRouteDecision = workflowRouteSelected
      ? { forcedMode: "dynamic" as const, sourceReason: "The user chose to plan this Task as a Workflow." }
      : {};
    const proposalRevisionRouteDecision = initiallyRouted.intent === "ask_revise" && actionableProposals.some(isEditableDagProposal)
      ? { forcedMode: "dynamic" as const, sourceReason: "The user is revising an existing durable DAG Proposal; Agent binding details are plan edits, not a new delegated task." }
      : {};
    const recommendationContinuationRequested = !input.seededGoal &&
      Boolean(input.session.current_goal || getLatestSessionGoal(input.sessionId)) &&
      isExplicitOrchestrationContinuation(input.userText);
    const priorGoal = input.session.current_goal || getLatestSessionGoal(input.sessionId) || "";
    const recoveryReviewFollowup = !input.seededGoal &&
      /(?:\b(?:recover|recovery|resume|checkpoint|long.?running|durable)\b|恢复|续跑|断点|长任务|持久)/iu.test(priorGoal) &&
      // Reviewing a preview is not an instruction to add a workflow gate,
      // even when the earlier brief mentions database persistence or recovery.
      // A report can describe an already completed review node. Only an
      // affirmative insertion request adds a new checkpoint to the workflow.
      /(?:\b(?:add|insert|include)\b[\s\S]{0,64}\b(?:review(?:er)?|approval|checkpoint|human.?gate)\b|(?:增加|新增|加入|添加|补上|设置|安排).{0,32}(?:评审|复核|审核|审批|检查点|review))/iu.test(withoutNegatedReviewRequests(input.userText));
    const persistedOrchestrationContext = /(?:\b(?:dag|workflow|orchestrat(?:e|ion)|checkpoint|resume|recover|parallel|concurrent|fan.?out|review|approval|durable|long.?running)\b|工作流|编排|流程图|断点|恢复|并行|评审|审核|持久|长任务)/iu.test(
      input.session.current_goal || getLatestSessionGoal(input.sessionId) || "",
    );
    const recommendationRouteDecision = recommendationContinuationRequested && persistedOrchestrationContext
      ? { forcedMode: "dynamic" as const, sourceReason: "The user accepted the recommended durable orchestration route for the current workflow context." }
      : {};
    const recoveryReviewRouteDecision = recoveryReviewFollowup
      ? { forcedMode: "dynamic" as const, sourceReason: "A review gate was added to the existing recovery-oriented workflow." }
      : {};
    const persistedMessages = listSessionMessages(input.sessionId);
    const latestReplyContract = persistedMessages.filter(message => message.role === "orchestrator" && message.kind === "text")
      .at(-1)?.content.completion_contract;
    const answeringClarification = isPlainObject(latestReplyContract) && latestReplyContract.awaiting_user_reply === true &&
      /^(?:\s*\d+\s*[.、:：)]|(?:yes(?: please)?|ok(?:ay)?|接受|可以|好的?|同意|确认)[!！.。\s]*$)/iu.test(input.userText);
    const usesTaskContext = (intent: typeof initiallyRouted.intent) => !input.seededGoal && (
      !["capture_goal", "clarify"].includes(intent) ||
      (intent === "clarify" && answeringClarification) ||
      recommendationContinuationRequested || recoveryReviewFollowup
    );
    const evaluateTurnPolicy = (includeTaskContext: boolean, goal: string | null) => evaluateOrchestrationPolicy({
      missionSpec: includeTaskContext ? input.session.mission_spec_contract || null : null,
      userText: includeTaskContext ? [goal, input.userText].filter(Boolean).join("\n") : input.userText,
      selectedTemplateId: executionRoute.mode === "template"
        ? executionRoute.template_id
        : includeTaskContext ? input.session.mission_spec_contract?.route.selectedTemplateId || null : null,
      ...workflowRouteDecision,
      ...recommendationRouteDecision,
      ...recoveryReviewRouteDecision,
      ...proposalRevisionRouteDecision,
    });
    const preliminaryDecision = evaluateTurnPolicy(usesTaskContext(initiallyRouted.intent), input.session.current_goal);
    const confirmationTarget = resolveSessionConfirmationTarget(input.sessionId, input.session);
    let routed = input.seededGoal
      ? initiallyRouted
      : resolveSessionConversationIntent(input.userText, initiallyRouted, input.session, {
          proposals: actionableProposals,
          has_unconfirmed_plan: confirmationTarget.available && !confirmationTarget.alreadyConfirmed,
          has_route: proposals.length > 0 || confirmationTarget.planningMessage !== null ||
            getLatestMessageByKinds(input.sessionId, ["draft_card"]) !== null,
          requires_dag: preliminaryDecision.requires_dag,
        });
    const explicitOrchestrationContinuation = recommendationContinuationRequested &&
      preliminaryDecision.requires_dag &&
      isExplicitOrchestrationContinuation(input.userText);
    if (explicitOrchestrationContinuation) {
      routed = {
        ...routed,
        intent: "ask_draft",
        confidence: 1,
        source: "deterministic",
        reason: "Matched an explicit workflow continuation instruction against the current durable orchestration decision.",
        directive_text: input.userText.trim(),
      };
    }
    const detected = { intent: routed.intent, directiveText: routed.directive_text };
    const latestPlanningMessage = getLatestMessageByKinds(input.sessionId, ["plan_options_card", "plan_card"]);
    const latestDraftMessage = getLatestMessageByKinds(input.sessionId, ["draft_card"]);
    const newWorkflowBrief = detected.intent === "ask_draft" && input.userText.trim().length > 160
      && !sessionHasUnfinishedAgentDag(input.session)
      && proposals.some((proposal) => proposal.compiled_agent_dag_id
        && getAgentDag(input.session.workspace_id || "default", proposal.compiled_agent_dag_id)?.status === "completed");
    const workingGoal =
      input.seededGoal || detected.intent === "capture_goal" || newWorkflowBrief
        ? input.userText.trim()
        : input.session.current_goal || getLatestSessionGoal(input.sessionId);
    const constraintsSummary = summarizeSessionConstraints(
      [...persistedMessages, {
        message_id: "preview",
        session_id: input.sessionId,
        role: "user",
        kind: "text",
        content: { text: input.userText },
        created_at: nowIso(),
        linked_run_id: null,
        linked_node_run_id: null,
      }],
      workingGoal,
    );
    const pendingDecision = buildOrchestratorDecisionText(
      input.sessionId,
      detected.intent,
      input.session,
    );
    const previewSession: SessionRecord = {
      ...input.session,
      current_goal: workingGoal,
      metadata: {
        ...getSessionMetadataObject(input.session),
        working_goal: workingGoal,
        constraints_summary: constraintsSummary,
        pending_decision: pendingDecision,
      },
    };
    const routeExists = !!latestPlanningMessage || !!latestDraftMessage;
    const routeShouldGoStale =
      routeExists &&
      !input.seededGoal &&
      (detected.intent === "add_constraint" || detected.intent === "capture_goal");
    const staleReason =
      routeShouldGoStale
        ? latestPlanningMessage
          ? "The latest instruction changed the brief after a plan already existed."
          : "The latest instruction changed the brief after a DAG draft already existed."
        : null;
    const orchestrationDecision = evaluateTurnPolicy(usesTaskContext(detected.intent) && !newWorkflowBrief, workingGoal);
    const openQuestions = explicitOrchestrationContinuation
      ? []
      : inferSessionOpenQuestions(input.sessionId, previewSession, orchestrationDecision);
    const primaryOpenQuestion = pickPrimaryOpenQuestion(openQuestions);
    const constraintEffect = inferConstraintEffect(constraintsSummary);
    // Conversation DAG planning belongs to the selected Main Agent Provider.
    // The deterministic planner remains available through the explicit
    // /dag-draft management API, but must not replace that Provider in chat.
    const shouldAutoDraft = false;
    const turnText = buildSessionTurnSummary({
      intent: detected.intent,
      userText: input.userText,
      workingGoal,
      constraintsSummary,
      routeShouldGoStale,
      staleReason,
      primaryOpenQuestion,
      constraintEffect,
      shouldAutoDraft,
    });
    return {
      intent: detected.intent,
      workingGoal,
      constraintsSummary,
      pendingDecision,
      openQuestions,
      primaryOpenQuestion,
      turnText,
      shouldAutoDraft,
      shouldAutoPlan: detected.intent === "ask_plan",
      shouldAutoRevise: detected.intent === "ask_revise" && !proposals.some(isEditableDagProposal),
      reviseInstructions: detected.directiveText,
      shouldMarkRouteStale: routeShouldGoStale,
      staleReason,
      constraintEffect,
      orchestrationDecision,
    };
  }

  return { persistSessionDecisionArtifacts, lockSessionPlanRoute, interpretSessionMessage };
}
