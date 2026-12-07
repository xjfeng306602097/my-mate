import { pendingConversationApprovals } from "../conversation-action-presentation.js";
import type { Request } from "express";
import { listApprovals } from "../approval-store.js";
import { listRuntimeWorkspaceChangeSetsForSession } from "../runtime/workspace-change-set.js";
import { agentDagDeliveryPendingDecision } from "../agent-dag-delivery.js";
import { listSessionDagProposals } from "../dag-proposal-store.js";
import { listHumanInputs } from "../human-input-store.js";
import { listSessionMessages, saveSessionMessage } from "../session-message-store.js";
import { listConversationActions } from "../conversation-action-store.js";
import { getSessionListRevision, runJsonStorageTransaction } from "../storage-backend.js";
import { getActiveWorkspaceId } from "../request-security.js";
import { looksLikeClarificationRequest } from "../conversation-provider.js";
import { getLatestTaskCheckpoint, transitionTaskCheckpoint } from "../task-checkpoint-store.js";
import { getSession, listSessions, saveSession } from "../session-store.js";
import { getRun } from "../run-store.js";
import { getRunRouteOrLegacy } from "../run-route-store.js";
import { projectSessionAgentDagStatus } from "../agent-dag-session-status.js";
import { planPartialDeliveryRepair } from "../agent-dag-state-edit-store.js";
import { getAgentDag, listAgentDagGates, listAgentDags } from "../agent-orchestration-store.js";
import type { MissionListItem, MissionRouteSummary, MissionView, SessionRecord, SessionStatus } from "../types.js";
import { isPlainObject, nowIso } from "../utils.js";
import type { SessionListVisibility, SessionListFilters } from "../app-helpers/session-route-types.js";
import { isPlanningContractFailure } from "../app-helpers/conversation-helpers.js";
import { getSingleParam } from "../app-helpers/request-helpers.js";
import { LEGACY_PROVIDER_CLARIFICATION_REASON, NORMALIZED_PROVIDER_CLARIFICATION_REASON } from "../app-helpers/conversation-turn-support.js";
import { getSessionLinkedRunIds } from "./session-runtime-steering.js";
import { getSessionMetadataObject, buildSessionWorkspaceState, buildPersistedMissionContractState, getEffectiveConstraintsSummary, getSessionOpenQuestions } from "./session-state.js";
import { buildMaterializedMissionProjection } from "./mission-projection-core.js";
import { buildSessionThreadMessages } from "./session-thread-messages.js";
export { buildSessionThreadMessages } from "./session-thread-messages.js";

/**
 * Older direct conversations treated a natural-language clarification as a
 * structured approval blocker. Migrate only that exact persisted shape when
 * there is no durable execution or human-gate evidence behind it.
 */
export function normalizeLegacyProviderClarificationState(
  sessionId: string,
  session: SessionRecord,
): SessionRecord {
  const metadata = getSessionMetadataObject(session);
  const legacySessionState =
    session.status === "waiting_human" &&
    metadata.pending_decision === LEGACY_PROVIDER_CLARIFICATION_REASON;
  const normalizedSessionState =
    session.status === "completed" &&
    typeof metadata.legacy_clarification_state_normalized_at === "string";
  if (!legacySessionState && !normalizedSessionState) return session;

  return runJsonStorageTransaction(() => {
    const currentSession = getSession(sessionId);
    if (!currentSession) return session;
    const currentMetadata = getSessionMetadataObject(currentSession);
    const currentLegacySessionState =
      currentSession.status === "waiting_human" &&
      currentMetadata.pending_decision === LEGACY_PROVIDER_CLARIFICATION_REASON;
    const currentNormalizedSessionState =
      currentSession.status === "completed" &&
      typeof currentMetadata.legacy_clarification_state_normalized_at === "string";
    if (!currentLegacySessionState && !currentNormalizedSessionState) return currentSession;

    const checkpoint = getLatestTaskCheckpoint(sessionId, currentSession.workspace_id);
    const contract = checkpoint?.provider_state?.completion_contract;
    const legacyCheckpointState = Boolean(
      checkpoint &&
      checkpoint.status === "waiting_human" &&
      checkpoint.reason === "waiting_approval" &&
      contract?.status === "blocked" &&
      contract.reason === LEGACY_PROVIDER_CLARIFICATION_REASON,
    );
    const normalizedCheckpointState = Boolean(
      checkpoint &&
      checkpoint.status === "completed" &&
      checkpoint.reason === "turn_completed" &&
      contract?.status === "satisfied" &&
      contract.reason === NORMALIZED_PROVIDER_CLARIFICATION_REASON,
    );
    if (!checkpoint || (!legacyCheckpointState && !normalizedCheckpointState)) return currentSession;

    const messages = listSessionMessages(sessionId);
    const assistantMessage = checkpoint.source_assistant_message_id
      ? messages.find((message) => message.message_id === checkpoint.source_assistant_message_id)
      : null;
    if (
      !assistantMessage ||
      assistantMessage.role !== "orchestrator" ||
      assistantMessage.kind !== "text" ||
      !looksLikeClarificationRequest(String(assistantMessage.content.text || ""))
    ) {
      return currentSession;
    }
    const messageContract = isPlainObject(assistantMessage.content.completion_contract)
      ? assistantMessage.content.completion_contract
      : null;
    const legacyMessageState =
      messageContract?.status === "blocked" &&
      messageContract.reason === LEGACY_PROVIDER_CLARIFICATION_REASON;
    const normalizedMessageState =
      messageContract?.status === "satisfied" &&
      messageContract.reason === NORMALIZED_PROVIDER_CLARIFICATION_REASON;
    if (!legacyMessageState && !normalizedMessageState) return currentSession;

    const workspaceId = currentSession.workspace_id || "default";
    const linkedRunIds = new Set(getSessionLinkedRunIds(sessionId));
    const sessionDags = listAgentDags(workspaceId, sessionId);
    const hasPendingStructuredBlocker =
      listApprovals("pending").some((approval) => linkedRunIds.has(approval.run_id)) ||
      pendingConversationApprovals(sessionId).length > 0 ||
      listHumanInputs("pending").some((input) => linkedRunIds.has(input.run_id)) ||
      sessionDags.some((dag) =>
        listAgentDagGates(workspaceId, dag.dag_id).some((gate) => gate.status === "pending"),
      ) ||
      typeof currentMetadata.pending_gate === "string" && Boolean(currentMetadata.pending_gate.trim());
    if (hasPendingStructuredBlocker) return currentSession;

    if (
      currentSession.confirmed_proposal_id ||
      currentSession.latest_run_id ||
      currentSession.active_run_ids.length > 0 ||
      listSessionDagProposals(sessionId).length > 0 ||
      sessionDags.length > 0 ||
      listConversationActions(sessionId).length > 0 ||
      listRuntimeWorkspaceChangeSetsForSession(sessionId).length > 0
    ) return currentSession;

    const satisfiedContract = {
      ...contract,
      status: "satisfied" as const,
      reason: NORMALIZED_PROVIDER_CLARIFICATION_REASON,
      successful_action_ids: [...(contract?.successful_action_ids || [])],
      failed_action_ids: [...(contract?.failed_action_ids || [])],
    };
    if (!normalizedMessageState) {
      saveSessionMessage({
        ...assistantMessage,
        content: {
          ...assistantMessage.content,
          completion_contract: satisfiedContract,
        },
      });
    }
    if (!normalizedCheckpointState) {
      transitionTaskCheckpoint(checkpoint, {
        status: "completed",
        reason: "turn_completed",
        detail: "Legacy Provider clarification state normalized: no structured user action was pending.",
        nextAction: null,
        completionContract: satisfiedContract,
      });
    }
    if (currentNormalizedSessionState) return currentSession;
    currentSession.status = "completed";
    currentSession.updated_at = nowIso();
    currentSession.metadata = {
      ...currentMetadata,
      pending_decision: null,
      latest_orchestrator_intent: "clarify",
      legacy_clarification_state_normalized_at: currentSession.updated_at,
    };
    return saveSession(currentSession);
  });
}

export function buildSessionSummary(sessionId: string) {
  let session = getSession(sessionId);
  if (!session) {
    return null;
  }

  session = projectSessionAgentDagStatus(normalizeLegacyProviderClarificationState(sessionId, session));

  const linkedRunIds = getSessionLinkedRunIds(sessionId);
  const linkedRuns = linkedRunIds
    .map((runId) => getRun(runId))
    .filter((run): run is NonNullable<typeof run> => !!run)
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  const latestLinkedRun = linkedRuns[0] || null;
  const baseMetadata = getSessionMetadataObject(session);
  const latestAgentDagId = typeof baseMetadata.latest_agent_dag_id === "string"
    ? baseMetadata.latest_agent_dag_id
    : "";
  const latestAgentDag = latestAgentDagId
    ? getAgentDag(session.workspace_id || "default", latestAgentDagId)
    : null;
  const activeRunIds = linkedRuns
    .filter((run) => ["queued", "running", "waiting_human", "paused", "blocked"].includes(run.status))
    .map((run) => run.run_id);
  let derivedStatus = session.status;
  if (latestLinkedRun) {
    if (latestLinkedRun.status === "waiting_human") {
      derivedStatus = "waiting_human";
    } else if (latestLinkedRun.status === "queued" || latestLinkedRun.status === "running") {
      derivedStatus = "running";
    } else if (latestLinkedRun.status === "completed") {
      derivedStatus = "completed";
    } else if (latestLinkedRun.status === "failed") {
      derivedStatus = "failed";
    } else if (latestLinkedRun.status === "cancelled") {
      derivedStatus = "cancelled";
    }
  }
  if (latestAgentDag?.session_id === sessionId && (!latestLinkedRun || latestAgentDag.updated_at >= latestLinkedRun.updated_at)) {
    derivedStatus = latestAgentDag.status === "draft"
      ? "planning"
      : latestAgentDag.status === "ready"
        ? "ready_to_run"
        : latestAgentDag.status === "paused"
          ? "waiting_human"
        : latestAgentDag.status;
  }

  // Older builds persisted a missing planning tool/DAG proposal as a
  // terminal Session failure. The checkpoint contains the authoritative
  // reason and this state is still recoverable through review, so project it
  // as a human decision without mutating the immutable checkpoint lifecycle.
  if (isPlanningContractFailure(getLatestTaskCheckpoint(sessionId, session.workspace_id))) {
    derivedStatus = "waiting_human";
  }

  const summaryUpdatedAt = [session.updated_at, latestLinkedRun?.updated_at, latestAgentDag?.updated_at]
    .filter((value): value is string => typeof value === "string")
    .sort()
    .at(-1) || session.updated_at;
  const summaryLatestRunId = latestLinkedRun?.run_id || session.latest_run_id;
  const summarySession: SessionRecord = {
    ...session,
    status: derivedStatus,
    updated_at: summaryUpdatedAt,
    latest_run_id: summaryLatestRunId,
    active_run_ids: activeRunIds,
  };
  const metadata = getSessionMetadataObject(summarySession);
  const threadMessages = buildSessionThreadMessages(sessionId);
  const workspaceState = buildSessionWorkspaceState(sessionId, summarySession, threadMessages);
  const missionProjection = buildMaterializedMissionProjection({
    session: summarySession,
    messages: threadMessages,
    workspaceState,
    runRoute: summaryLatestRunId
      ? getRunRouteOrLegacy(summaryLatestRunId)
      : null,
  });
  const persistedMissionState = buildPersistedMissionContractState(missionProjection);

  return {
    session_id: session.session_id,
    title: session.title,
    status: derivedStatus,
    created_by: session.created_by,
    created_at: session.created_at,
    updated_at: summaryUpdatedAt,
    current_goal: session.current_goal,
    current_plan_summary: session.current_plan_summary,
    latest_run_id: summaryLatestRunId,
    active_run_ids: activeRunIds,
    last_orchestrator_message_id: session.last_orchestrator_message_id,
    confirmed_plan_revision: session.confirmed_plan_revision,
    confirmed_plan_option: session.confirmed_plan_option,
    confirmed_proposal_id: session.confirmed_proposal_id,
    archived: session.archived,
    archived_at: session.archived_at,
    archived_by: session.archived_by,
    hidden: session.hidden,
    hidden_at: session.hidden_at,
    hidden_by: session.hidden_by,
    metadata: {
      ...metadata,
      workspace_state: workspaceState,
      mission_route_state: persistedMissionState.routeState,
      mission_requested_outputs: persistedMissionState.requestedOutputs,
      mission_revision_lineage: persistedMissionState.revisionLineage,
      mission_spec_contract: persistedMissionState.specContract,
    },
    mission_spec: missionProjection.missionSpec,
    mission_spec_contract: missionProjection.missionSpecContract,
    mission_snapshot: missionProjection.missionSnapshot,
    working_goal: typeof metadata.working_goal === "string" ? metadata.working_goal : session.current_goal,
    constraints_summary: getEffectiveConstraintsSummary(sessionId, summarySession),
    open_question_count: getSessionOpenQuestions(session).length,
    pending_decision: typeof metadata.pending_decision === "string" ? metadata.pending_decision : null,
    latest_orchestrator_intent:
      typeof metadata.latest_orchestrator_intent === "string" ? metadata.latest_orchestrator_intent : null,
    workspace_state: workspaceState,
    message_count: threadMessages.length,
  };
}

export function buildMissionListItem(
  sessionId: string,
  sessionOverride?: SessionSummaryProjection,
): MissionListItem | null {
  const session = sessionOverride || buildSessionSummary(sessionId);
  if (!session) {
    return null;
  }
  const persisted = getSession(sessionId) || session;
  const acceptancePending = hasCurrentAgentDagAcceptancePending(persisted);
  const displayStatus = acceptancePending || session.status === "completed" && session.mission_spec_contract?.status === "waiting_human"
    ? "waiting_human"
    : session.status;
  const missionView = buildMissionView(session);

  return {
    mission_id: session.session_id,
    session_id: session.session_id,
    title: session.title,
    status: displayStatus,
    updated_at: session.updated_at,
    created_at: session.created_at,
    archived: session.archived,
    archived_at: session.archived_at,
    archived_by: session.archived_by,
    hidden: session.hidden,
    hidden_at: session.hidden_at,
    hidden_by: session.hidden_by,
    latest_run_id: session.latest_run_id,
    active_run_ids: session.active_run_ids,
    message_count: session.message_count,
    agent_dag_acceptance_pending: acceptancePending,
    agent_dag_partial_delivery: hasCurrentPartialAgentDagDelivery(persisted),
    agent_dag_missing_input_count: currentPartialDeliveryMissingInputCount(persisted),
    agent_dag_research_coverage: currentPartialDeliveryResearchCoverage(persisted),
    workspace_change_review_pending: session.status === "waiting_human"
      && getSessionMetadataObject(session).latest_orchestrator_intent === "workspace_change_review",
    mission_projection: {
      spec: session.mission_spec_contract || null,
      view: missionView,
    },
    mission_spec: session.mission_spec || null,
    mission_spec_contract: session.mission_spec_contract || null,
    mission_snapshot: session.mission_snapshot || null,
    mission_view: missionView,
  };
}

export type SessionSummaryProjection = NonNullable<ReturnType<typeof buildSessionSummary>>;

export function formatMissionViewRouteLabel(route: MissionRouteSummary | null | undefined): string {
  if (!route) {
    return "Unrouted";
  }

  const revision = route.activeRevision ?? route.confirmedRevision ?? route.latestRevision;
  const option = route.activeOption || route.confirmedOption || "primary";
  if (typeof revision === "number") {
    return `v${revision} / ${option}`;
  }

  if (route.selectedTemplateName) {
    return route.selectedTemplateName;
  }

  return route.stale ? "Needs refresh" : "Unrouted";
}

export function buildMissionView(session: SessionSummaryProjection): MissionView {
  const spec = session.mission_spec;
  const snapshot = session.mission_snapshot;
  const pipelineSummary = spec?.pipelineSummary;
  const checkpointSummary = spec?.checkpointSummary;
  const workLabel = pipelineSummary
    ? `${pipelineSummary.active} live / ${pipelineSummary.total} total`
    : snapshot?.pipelines?.length
      ? `${snapshot.pipelines.length} workspace item${snapshot.pipelines.length === 1 ? "" : "s"}`
      : "Not materialized";
  const checkpointLabel = checkpointSummary
    ? `${checkpointSummary.completed}/${checkpointSummary.total}`
    : snapshot?.checkpoints?.length
      ? `${snapshot.checkpoints.length}`
      : "None";

  const workspaceState = isPlainObject(session.workspace_state) ? session.workspace_state : {};
  const statusPresentation: Record<SessionStatus, { label: string; tone: MissionView["statusTone"] }> = {
    draft: { label: "Draft", tone: "neutral" },
    planning: { label: "Understanding", tone: "neutral" },
    ready_to_run: { label: "Plan ready", tone: "warn" },
    running: { label: "Running", tone: "warn" },
    waiting_human: { label: "Waiting for you", tone: "warn" },
    completed: { label: "Completed", tone: "success" },
    failed: { label: "Needs attention", tone: "danger" },
    cancelled: { label: "Cancelled", tone: "neutral" },
  };
  const displayStatus = session.status === "completed" && session.mission_spec_contract?.status === "waiting_human"
    ? "waiting_human"
    : session.status;
  const liveStatus = statusPresentation[displayStatus];
  const liveNextActionLabel = typeof workspaceState.next_recommended_label === "string"
    ? workspaceState.next_recommended_label
    : null;
  const liveNextActionDetail = typeof workspaceState.next_recommended_detail === "string"
    ? workspaceState.next_recommended_detail
    : null;

  return {
    title: snapshot?.missionTitle || spec?.objective || session.title || session.session_id,
    summary:
      snapshot?.missionSummary ||
      spec?.decisionFocus ||
      spec?.sourceBrief ||
      session.current_goal ||
      "No mission summary yet",
    statusLabel: liveStatus.label,
    statusTone: liveStatus.tone,
    nextActionLabel: liveNextActionLabel || snapshot?.nextActionLabel || null,
    nextActionDetail: liveNextActionDetail || snapshot?.nextActionDetail || session.pending_decision || null,
    routeLabel: spec?.route
      ? formatMissionViewRouteLabel(spec.route)
      : typeof snapshot?.activeRouteRevision === "number"
        ? `v${snapshot.activeRouteRevision} / ${snapshot.activeRouteOption || "primary"}`
        : "Unrouted",
    workLabel,
    checkpointLabel,
    updatedLabel: session.updated_at,
  };
}

export function parseBooleanQuery(value: unknown): boolean {
  const raw = getSingleParam(value);
  if (!raw) {
    return false;
  }
  return ["1", "true", "yes", "y", "on"].includes(raw.toLowerCase());
}

export function parseSessionListVisibility(value: unknown): SessionListVisibility {
  const raw = getSingleParam(value)?.toLowerCase();
  if (raw === "archived" || raw === "hidden" || raw === "all") {
    return raw;
  }
  return "active";
}

export function buildSessionListFilters(query: Request["query"]): SessionListFilters {
  const visibility = parseSessionListVisibility(query.visibility);
  return {
    query: getSingleParam(query.q) || getSingleParam(query.search),
    status: getSingleParam(query.status),
    visibility,
    includeArchived: visibility === "all" || parseBooleanQuery(query.include_archived),
    includeHidden: visibility === "all" || parseBooleanQuery(query.include_hidden),
  };
}

export function sessionMatchesVisibility(
  session: Pick<SessionSummaryProjection, "archived" | "hidden">,
  filters: SessionListFilters,
): boolean {
  if (filters.visibility === "archived") {
    return session.archived && (!session.hidden || filters.includeHidden);
  }
  if (filters.visibility === "hidden") {
    return session.hidden;
  }
  if (filters.visibility === "all") {
    return true;
  }
  if (session.hidden && !filters.includeHidden) {
    return false;
  }
  if (session.archived && !filters.includeArchived) {
    return false;
  }
  return true;
}

export function searchableSessionText(session: SessionSummaryProjection): string {
  const spec = session.mission_spec;
  const snapshot = session.mission_snapshot;
  const view = buildMissionView(session);
  const values = [
    session.session_id,
    session.title,
    session.status,
    session.current_goal,
    session.current_plan_summary,
    session.latest_run_id,
    session.working_goal,
    session.constraints_summary,
    session.pending_decision,
    spec?.objective,
    spec?.sourceBrief,
    spec?.decisionFocus,
    ...(spec?.constraints || []),
    ...(spec?.requestedOutputs || []),
    ...(spec?.openQuestions || []),
    snapshot?.missionTitle,
    snapshot?.missionSummary,
    snapshot?.objective,
    snapshot?.nextActionLabel,
    snapshot?.nextActionDetail,
    snapshot?.latestUserInstruction,
    view.title,
    view.summary,
    view.statusLabel,
    view.nextActionLabel,
    view.nextActionDetail,
    view.routeLabel,
    view.workLabel,
    view.checkpointLabel,
  ];
  return values
    .filter((value): value is string => typeof value === "string" && !!value.trim())
    .join(" ")
    .toLowerCase();
}

export function sessionMatchesFilters(
  session: SessionSummaryProjection,
  filters: SessionListFilters,
): boolean {
  if (!sessionMatchesVisibility(session, filters)) {
    return false;
  }
  if (filters.status && session.status !== filters.status) {
    return false;
  }
  if (filters.query && !searchableSessionText(session).includes(filters.query.toLowerCase())) {
    return false;
  }
  return true;
}

// Parsing every Session record costs ~1 s on a long-lived profile; reuse it until
// a Session is written. The age cap covers writers in other processes.
let recordCache: { revision: number; at: number; workspace: string; records: SessionRecord[] } | null = null;
function recordsForSummaries(): SessionRecord[] {
  const revision = getSessionListRevision();
  const workspace = getActiveWorkspaceId() || "";
  if (recordCache && recordCache.revision === revision && recordCache.workspace === workspace && Date.now() - recordCache.at < 5_000) return recordCache.records;
  const records = listSessions();
  recordCache = { revision: getSessionListRevision(), at: Date.now(), workspace, records };
  return records;
}

/**
 * Records are ordered newest first, so a bounded caller stops building the
 * (expensive) per-Session summary as soon as it has enough matches instead of
 * materializing the whole inventory and slicing afterwards.
 */
export function listSessionSummaries(filters: SessionListFilters, options: { limit?: number } = {}): SessionSummaryProjection[] {
  const limit = Number.isInteger(options.limit) && Number(options.limit) > 0 ? Number(options.limit) : Infinity;
  const result: SessionSummaryProjection[] = [];
  for (const record of recordsForSummaries()) {
    if (result.length >= limit) break;
    if (!sessionMatchesVisibility(record, filters)) continue;
    const summary = buildSessionSummary(record.session_id);
    if (summary && sessionMatchesFilters(summary, filters)) result.push(summary);
  }
  return result;
}

export function hasCurrentAgentDagAcceptancePending(session: SessionRecord): boolean {
  if (session.status !== "completed") return false;
  const metadata = getSessionMetadataObject(session);
  const currentDagId = typeof metadata.latest_agent_dag_id === "string" ? metadata.latest_agent_dag_id : null;
  const aggregatedDagId = typeof metadata.latest_aggregated_agent_dag_id === "string" ? metadata.latest_aggregated_agent_dag_id : null;
  if (
    !currentDagId ||
    currentDagId !== aggregatedDagId ||
    metadata.latest_agent_dag_aggregation_dag_status !== "completed" ||
    metadata.latest_agent_dag_acceptance_status !== "blocked"
  ) return false;
  const dag = getAgentDag(session.workspace_id || "default", currentDagId);
  return dag?.session_id === session.session_id && dag.status === "completed";
}

export function hasCurrentPartialAgentDagDelivery(session: SessionRecord): boolean {
  const metadata = getSessionMetadataObject(session);
  const delivery = metadata.agent_dag_delivery;
  return session.status === "completed" && isPlainObject(delivery) &&
    typeof metadata.latest_agent_dag_id === "string" && delivery.dag_id === metadata.latest_agent_dag_id &&
    delivery.status === "partial" && delivery.partial_accepted === true;
}

export function currentPartialDeliveryMissingInputCount(session: SessionRecord): number {
  if (!hasCurrentPartialAgentDagDelivery(session)) return 0;
  const dag = getAgentDag(session.workspace_id || "default", String(session.metadata.latest_agent_dag_id));
  return dag?.session_id === session.session_id ? planPartialDeliveryRepair(dag)?.paths.length || 0 : 0;
}

export function currentPartialDeliveryResearchCoverage(session: SessionRecord): { verified: number; total: number } | undefined {
  if (!hasCurrentPartialAgentDagDelivery(session)) return;
  const delivery = session.metadata.agent_dag_delivery;
  const coverage = isPlainObject(delivery) ? delivery.research_coverage : null;
  if (isPlainObject(coverage) && typeof coverage.verified === "number" && typeof coverage.total === "number") {
    return { verified: coverage.verified, total: coverage.total };
  }
}

export function compactPresentationSession(session: SessionRecord): { session: SessionSummaryProjection | SessionRecord; acceptancePending: boolean } {
  session = projectSessionAgentDagStatus(session);
  const acceptancePending = hasCurrentAgentDagAcceptancePending(session);
  const planningContractBlocked = isPlanningContractFailure(getLatestTaskCheckpoint(session.session_id, session.workspace_id));
  const contract = session.mission_spec_contract;
  const metadata = getSessionMetadataObject(session);
  const deliveredDagId = typeof metadata.latest_aggregated_agent_dag_id === "string"
    ? metadata.latest_aggregated_agent_dag_id : null;
  if (!acceptancePending && session.status === "completed" && contract?.status === "waiting_human" &&
    deliveredDagId && deliveredDagId === metadata.latest_agent_dag_id &&
    metadata.latest_agent_dag_aggregation_status === "completed" &&
    ["succeeded", "partial"].includes(String(metadata.latest_agent_dag_acceptance_status))) {
    const dag = getAgentDag(session.workspace_id || "default", deliveredDagId);
    if (dag?.status === "completed" && agentDagDeliveryPendingDecision(dag, session) === null) {
      return { session: { ...session, mission_spec_contract: { ...contract, status: "completed",
        executionContract: contract.executionContract
          ? { ...contract.executionContract, status: "satisfied" } : undefined } }, acceptancePending };
    }
  }
  return {
    session: acceptancePending
      ? {
          ...session,
          status: "waiting_human",
          mission_spec_contract: contract
            ? {
                ...contract,
                status: "waiting_human",
                executionContract: contract.executionContract
                  ? { ...contract.executionContract, status: "awaiting_acceptance" }
                  : undefined,
              }
            : null,
        }
      : planningContractBlocked
        ? { ...session, status: "waiting_human" }
      : session,
    acceptancePending,
  };
}
