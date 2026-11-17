

import { saveSession } from "../session-store.js";

import type { SessionRecord, SessionMessageRecord } from "../types.js";

import { syncSessionWorkingState, getSessionMetadataObject, getLatestMessageByKinds, getSessionRouteStaleState, getSessionOpenQuestions, buildSessionWorkspaceState } from "./session-state.js";
import { appendSessionMessage } from "./session-plan.js";
import { detectSessionMessageIntentRefined, pickPrimaryOpenQuestion, inferConstraintEffect } from "./session-intent.js";

export function appendAutoOrchestratorTurn(input: {
  session: SessionRecord;
  sessionId: string;
  intent:
    | "ask_draft"
    | "ask_plan"
    | "ask_revise"
    | "ask_confirm"
    | "ask_run";
  summary: string;
  narrativeReply: string;
  userText: string;
  userRead: string;
  workspaceImpact: string;
  generatedOutputs: string[];
  autoTransition: "draft" | "plan" | "revise" | "run";
  nextActionLabel?: string | null;
  nextActionDetail?: string | null;
  createdAt?: string;
}): void {
  syncSessionWorkingState(input.sessionId, input.session);
  const workspaceState = getSessionMetadataObject(input.session).workspace_state as Record<string, unknown>;
  appendSessionMessage({
    sessionId: input.sessionId,
    role: "orchestrator",
    kind: "orchestrator_turn",
    content: {
      intent: input.intent,
      summary: input.summary,
      narrative_reply: input.narrativeReply,
      user_text: input.userText,
      user_read: input.userRead,
      workspace_impact: input.workspaceImpact,
      next_action_label:
        input.nextActionLabel ||
        (typeof workspaceState?.next_recommended_label === "string"
          ? workspaceState.next_recommended_label
          : null),
      next_action_detail:
        input.nextActionDetail ||
        (typeof workspaceState?.next_recommended_detail === "string"
          ? workspaceState.next_recommended_detail
          : null),
      generated_outputs: input.generatedOutputs,
      workspace_stage:
        typeof workspaceState?.stage === "string" ? workspaceState.stage : null,
      auto_transition: input.autoTransition,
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
}

export function persistSessionTransitionOutcome(input: {
  session: SessionRecord;
  sessionId: string;
  text: string;
  latestIntent: string;
  pendingDecision: string;
  errorCode?: string | null;
  failedTransition?: "draft" | "plan" | "confirm" | "revise" | "run";
}): SessionMessageRecord {
  const orchestratorMessage = appendSessionMessage({
    sessionId: input.sessionId,
    role: "orchestrator",
    kind: "text",
    content: {
      text: input.text,
      failed_transition: input.failedTransition || null,
      error_code: input.errorCode || null,
    },
  });
  input.session.metadata = {
    ...getSessionMetadataObject(input.session),
    pending_decision: input.pendingDecision,
    latest_orchestrator_intent: input.latestIntent,
  };
  syncSessionWorkingState(input.sessionId, input.session);
  input.session.last_orchestrator_message_id = orchestratorMessage.message_id;
  input.session.updated_at = orchestratorMessage.created_at;
  saveSession(input.session);
  return orchestratorMessage;
}

export function buildSessionConversationReply(input: {
  session: SessionRecord;
  sessionId: string;
  userText: string;
  seededGoal: boolean;
}): string {
  const latestPlanningMessage = getLatestMessageByKinds(input.sessionId, ["plan_options_card", "plan_card"]);
  const latestDraftMessage = getLatestMessageByKinds(input.sessionId, ["draft_card"]);
  const { planStale, staleReason } = getSessionRouteStaleState(input.sessionId, input.session);
  const metadata = getSessionMetadataObject(input.session);
  const detectedIntent = detectSessionMessageIntentRefined(input.userText).intent;
  const intent =
    detectedIntent ||
    (typeof metadata.latest_orchestrator_intent === "string"
      ? metadata.latest_orchestrator_intent.trim()
      : null);
  const workingGoal =
    typeof metadata.working_goal === "string" && metadata.working_goal.trim()
      ? metadata.working_goal.trim()
      : input.session.current_goal;
  const constraintsSummary =
    typeof metadata.constraints_summary === "string" && metadata.constraints_summary.trim()
      ? metadata.constraints_summary.trim()
      : null;
  const openQuestions = getSessionOpenQuestions(input.session);
  const primaryOpenQuestion = pickPrimaryOpenQuestion(openQuestions);
  const constraintEffect = inferConstraintEffect(constraintsSummary);
  const confirmedRevision = input.session.confirmed_plan_revision;
  const confirmedOption = input.session.confirmed_plan_option;
  const workspaceState = buildSessionWorkspaceState(input.sessionId, input.session);
  const nextMove =
    typeof workspaceState.next_recommended_detail === "string" && workspaceState.next_recommended_detail.trim()
      ? workspaceState.next_recommended_detail.trim()
      : typeof workspaceState.pending_decision === "string" && workspaceState.pending_decision.trim()
        ? workspaceState.pending_decision.trim()
        : "Keep refining the brief or ask me to generate the next orchestration artifact.";
  const routeState =
    typeof workspaceState.plan_stale === "boolean" && workspaceState.plan_stale
      ? "the current route is stale against the latest brief"
      : typeof workspaceState.confirmed_plan_revision === "number"
        ? `the mission is anchored to route v${workspaceState.confirmed_plan_revision} / ${
            typeof workspaceState.confirmed_plan_option === "string"
              ? workspaceState.confirmed_plan_option
              : "primary"
          }`
        : typeof workspaceState.active_plan_revision === "number"
          ? `the latest active route is v${workspaceState.active_plan_revision} / ${
              typeof workspaceState.active_plan_option === "string"
                ? workspaceState.active_plan_option
                : "primary"
            }`
          : workspaceState.has_active_draft === true
            ? "a DAG draft exists, but it has not been promoted into route options yet"
            : "the mission is still being shaped and does not have an active route yet";

  if (intent === "ask_status") {
    return `Right now, ${routeState}. Next I recommend: ${nextMove}`;
  }
  if (planStale && latestPlanningMessage) {
    const revision =
      typeof latestPlanningMessage.content.revision === "number"
        ? latestPlanningMessage.content.revision
        : null;
    return revision
      ? `I recorded that mission change. It shifts the brief enough that route v${revision} should be refreshed before you confirm or run it. ${staleReason || "Revise the route when you want me to rebuild it."}`
      : `I recorded that mission change. The current route should be refreshed before execution continues.`;
  }
  if (latestPlanningMessage?.kind === "plan_options_card" || latestPlanningMessage?.kind === "plan_card") {
    const revision =
      typeof latestPlanningMessage.content.revision === "number"
        ? latestPlanningMessage.content.revision
        : null;
    const selectedOption =
      confirmedRevision === revision && confirmedOption
        ? confirmedOption
        : latestPlanningMessage.kind === "plan_options_card" &&
            latestPlanningMessage.content.selected_option === "alternative"
          ? "alternative"
          : "primary";
    if (revision) {
      return confirmedRevision === revision && confirmedOption
        ? `I logged that note against confirmed route v${revision} / ${selectedOption} without rebuilding it yet. Right now, that confirmed route still stands. Next I recommend: say Revise when you want me to rebuild the route around this new note.`
        : `I logged that note against route v${revision} / ${selectedOption} without rebuilding it yet. Right now, that route still stands. Next I recommend: say Revise when you want me to turn this note into a new route revision.`;
    }
    return "I logged that note. The latest route stays unchanged until you explicitly revise it.";
  }
  if (latestDraftMessage) {
    return "I logged that note without changing the current DAG draft. Right now, the draft remains the active working shape. Next I recommend: promote it into route options when you want a concrete comparison.";
  }
  if (input.seededGoal) {
    if (primaryOpenQuestion) {
      return `Right now, I anchored the mission around: ${workingGoal}. Before I choose an execution route, I need one detail from you: ${primaryOpenQuestion}`;
    }
    return workingGoal
      ? `Right now, I anchored the mission around: ${workingGoal}. There is no active route yet. Next I recommend: ${nextMove}`
      : "I captured the mission brief. Ask for a DAG draft when you want me to start orchestration.";
  }
  if (intent === "add_constraint") {
    if (!latestPlanningMessage && !latestDraftMessage && constraintEffect) {
      return `I folded that into the mission brief. In the next workflow pass, I will reflect it by ${constraintEffect}. Right now, ${routeState}. Next I recommend: ${nextMove}`;
    }
    return constraintsSummary
      ? `I folded that into the mission brief: ${constraintsSummary}. Right now, ${routeState}. Next I recommend: ${nextMove}`
      : `I tightened the mission brief with that instruction. Right now, ${routeState}. Next I recommend: ${nextMove}`;
  }
  if (intent === "clarify" || intent === "capture_goal") {
    if (intent === "clarify") {
      return `I treated that as a follow-up question or note, so the active mission stayed as-is. Right now, ${routeState}. Next I recommend: ${nextMove}`;
    }
    return workingGoal
      ? `Right now, I refreshed the mission around: ${workingGoal}. ${routeState.charAt(0).toUpperCase()}${routeState.slice(1)}. Next I recommend: ${nextMove}`
      : `I updated the active mission. Right now, ${routeState}. Next I recommend: ${nextMove}`;
  }
  return `I logged that note. Right now, ${routeState}. Next I recommend: ${nextMove}`;
}
