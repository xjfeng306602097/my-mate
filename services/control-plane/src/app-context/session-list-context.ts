

import { listApprovals } from "../approval-store.js";

import { listHumanInputs } from "../human-input-store.js";

import { getSessionListRevision, getStorageRevision } from "../storage-backend.js";

import { getActiveWorkspaceId } from "../request-security.js";

import { getSession, listSessions } from "../session-store.js";
import { listRuns } from "../run-store.js";

import type { ApprovalRecord, MobileHomeResponse, MobileRunSummary, HumanInputRecord, MissionListItem, SessionRecord } from "../types.js";
import { isPlainObject } from "../utils.js";

import type { SessionListFilters } from "../app-helpers/session-route-types.js";

import { buildMobileRunSummary, buildMobileWorkflowSummaries, buildMobileInboxItems } from "../app-helpers/mobile-projection.js";
import { getSessionMetadataObject } from "../app-helpers/session-state.js";

import { sessionMatchesVisibility, compactPresentationSession, hasCurrentPartialAgentDagDelivery, currentPartialDeliveryMissingInputCount, currentPartialDeliveryResearchCoverage, type SessionSummaryProjection, listSessionSummaries, buildMissionListItem } from "../app-helpers/session-summary.js";
import { getDefaultSessionListFilters } from "../app-helpers/mission-detail.js";

export interface SessionListContextDeps {

}

export function createSessionListContext(deps: SessionListContextDeps) {

  function buildMobileHomeResponse(): MobileHomeResponse {
    const workspaceId = getActiveWorkspaceId() || "default";
    const pendingApprovalsByRun = new Map<string, ApprovalRecord[]>();
    for (const approval of listApprovals("pending")) {
      const items = pendingApprovalsByRun.get(approval.run_id) || [];
      items.push(approval);
      pendingApprovalsByRun.set(approval.run_id, items);
    }
    const pendingHumanInputsByRun = new Map<string, HumanInputRecord[]>();
    for (const input of listHumanInputs("pending")) {
      const items = pendingHumanInputsByRun.get(input.run_id) || [];
      items.push(input);
      pendingHumanInputsByRun.set(input.run_id, items);
    }
    const runSummaries = listRuns()
      .filter((run) => run.workspace_id === workspaceId)
      .map((run) => buildMobileRunSummary(run.run_id, pendingApprovalsByRun, pendingHumanInputsByRun))
      .filter((item): item is MobileRunSummary => !!item);
    const workflowSummaries = buildMobileWorkflowSummaries();
    const missionItems = listMissionItems().filter((item) =>
      (getSession(item.session_id)?.workspace_id || "default") === workspaceId,
    );
    // Inbox is the canonical source for intervention counts. In particular,
    // Workflow Gates do not have a legacy Run record, so deriving these
    // numbers from runSummaries alone makes a real mobile approval disappear
    // from the Home dashboard.
    const inboxItems = buildMobileInboxItems(workspaceId);
    const workflowGateRunIds = new Set(
      inboxItems
        .filter((item) => item.source === "workflow_gate" && item.workflow_run_id)
        .map((item) => item.workflow_run_id),
    );

    const overview = {
      total_runs: runSummaries.length + workflowSummaries.length,
      active_runs:
        runSummaries.filter((item) => ["queued", "running", "paused"].includes(item.status)).length +
        workflowSummaries.filter((item) =>
          item.active && item.status !== "waiting_human" && !workflowGateRunIds.has(item.workflow_run_id)
        ).length,
      waiting_runs:
        runSummaries.filter((item) => item.status === "waiting_human").length +
        workflowSummaries.filter((item) =>
          item.status === "waiting_human" || workflowGateRunIds.has(item.workflow_run_id)
        ).length,
      failed_runs:
        runSummaries.filter((item) => item.status === "failed").length +
        workflowSummaries.filter((item) => item.status === "failed").length,
      completed_runs:
        runSummaries.filter((item) => item.status === "completed").length +
        workflowSummaries.filter((item) => item.status === "completed").length,
      cancelled_runs:
        runSummaries.filter((item) => item.status === "cancelled").length +
        workflowSummaries.filter((item) => item.status === "cancelled").length,
      pending_approval_count: inboxItems.filter((item) => item.kind === "approval").length,
      pending_human_input_count: inboxItems.filter((item) => item.kind === "human_input").length,
    };
    const missionOverview = {
      total_missions: missionItems.length,
      active_missions: missionItems.filter((item) => ["planning", "ready_to_run", "running"].includes(item.status)).length,
      waiting_missions: missionItems.filter((item) => item.status === "waiting_human").length,
      missions_needing_attention: missionItems.filter((item) => {
        const snapshot = item.mission_snapshot;
        return (
          item.status === "waiting_human" ||
          item.status === "failed" ||
          snapshot?.missionStatusTone === "warn" ||
          snapshot?.missionStatusTone === "danger" ||
          !!snapshot?.nextActionLabel
        );
      }).length,
    };

    const actionableWorkflow =
      workflowSummaries.find((item) => item.current_blocker || item.status === "waiting_human" || item.status === "failed") ||
      workflowSummaries.find((item) => item.active) ||
      null;
    // Once a canonical Workflow is active or needs attention, it owns the
    // mobile focus surface. Legacy Run summaries remain available below as
    // compatibility data rather than competing for the primary card.
    const focusRun = actionableWorkflow
      ? null
      : runSummaries.find((item) => item.pending_approval_count + item.pending_human_input_count > 0) ||
        runSummaries.find((item) => ["running", "waiting_human", "paused", "failed"].includes(item.status)) ||
        runSummaries[0] ||
        null;
    const focusWorkflow = actionableWorkflow || (!focusRun ? workflowSummaries[0] || null : null);
    const focusSession =
      missionItems.find((item) => item.status === "waiting_human") ||
      missionItems.find((item) => item.status === "failed") ||
      missionItems.find((item) => !!item.mission_snapshot?.nextActionLabel) ||
      missionItems.find((item) => ["running", "planning", "ready_to_run"].includes(item.status)) ||
      missionItems[0] ||
      null;

    return {
      overview,
      missions: missionOverview,
      focus_session: focusSession,
      recent_sessions: missionItems.slice(0, 8),
      focus_run: focusRun,
      recent_runs: runSummaries.slice(0, 10),
      focus_workflow: focusWorkflow,
      recent_workflows: workflowSummaries.slice(0, 10),
      inbox: {
        pending_count:
          overview.pending_approval_count + overview.pending_human_input_count,
        pending_approval_count: overview.pending_approval_count,
        pending_human_input_count: overview.pending_human_input_count,
      },
    };
  }

  // Studio asks for the task tree, the compact list and the mission rail
  // together, and again after most interactions. Each projection used to read
  // and parse every Session record (tens of MB on a long-lived profile) on
  // the single request thread, stalling the turn the user was waiting on.
  // Results are reused until a record they read is written; the age cap covers
  // writers in other processes, which do not advance this process's revisions.
  const SESSION_LIST_CACHE_MAX_AGE_MS = 5_000;

  const sessionListCache = new Map<string, { revision: number; at: number; value: unknown }>();

  function cachedSessionList<T>(kind: string, filters: SessionListFilters | null, build: () => T, revision: () => number = getSessionListRevision): T {
    const key = `${kind}:${getActiveWorkspaceId() || ""}:${filters ? JSON.stringify(filters) : ""}`;
    const hit = sessionListCache.get(key);
    if (hit && hit.revision === revision() && Date.now() - hit.at < SESSION_LIST_CACHE_MAX_AGE_MS) return hit.value as T;
    const value = build();
    if (sessionListCache.size > 64) sessionListCache.clear();
    // Read the revision after building: a list read may lazily persist
    // compatibility state, and that write is part of this result.
    sessionListCache.set(key, { revision: revision(), at: Date.now(), value });
    return value;
  }

  // Read-only: the records are shared between list projections.
  const sessionsForLists = (): SessionRecord[] => cachedSessionList("records", null, () => listSessions());

  // Turn-internal state that no list renders. It is most of a list response's
  // bytes, and the coordination context is stored authority that must not be
  // sent to a client at all.
  const SESSION_LIST_OMITTED_METADATA = new Set(["mission_spec_contract", "context_working_set_query", "turn_context_log",
    "conversation_loop_context_snapshot", "context_assembly_metrics", "agent_dag_coordination_context"]);

  function listCompactSessionSummariesForClient(filters: SessionListFilters) {
    return cachedSessionList("compact-client", filters, () => listCompactSessionSummaries(filters).map((item) => ({ ...item,
      metadata: Object.fromEntries(Object.entries(item.metadata).filter(([key]) => !SESSION_LIST_OMITTED_METADATA.has(key))) })));
  }

  function listCompactSessionSummaries(filters: SessionListFilters) {
    return cachedSessionList("compact", filters, () => buildCompactSessionSummaries(filters));
  }

  function buildCompactSessionSummaries(filters: SessionListFilters) {
    const query = filters.query?.toLowerCase() || "";
    return sessionsForLists()
      .filter((session) => sessionMatchesVisibility(session, filters))
      .map((session) => ({ session, presentation: compactPresentationSession(session) }))
      .filter(({ presentation }) => !filters.status || presentation.session.status === filters.status)
      .filter(({ presentation }) => !query || [
        presentation.session.session_id,
        presentation.session.title,
        presentation.session.status,
        presentation.session.current_goal,
        presentation.session.current_plan_summary,
      ].some((value) => typeof value === "string" && value.toLowerCase().includes(query)))
      .map(({ presentation }) => {
        const compact = presentation.session;
        const metadata = getSessionMetadataObject(compact);
        return {
          session_id: compact.session_id,
          title: compact.title,
          status: compact.status,
          created_by: compact.created_by,
          created_at: compact.created_at,
          updated_at: compact.updated_at,
          current_goal: compact.current_goal,
          current_plan_summary: compact.current_plan_summary,
          latest_run_id: compact.latest_run_id,
          active_run_ids: compact.active_run_ids,
          last_orchestrator_message_id: compact.last_orchestrator_message_id,
          confirmed_plan_revision: compact.confirmed_plan_revision,
          confirmed_plan_option: compact.confirmed_plan_option,
          confirmed_proposal_id: compact.confirmed_proposal_id,
          archived: compact.archived,
          archived_at: compact.archived_at,
          archived_by: compact.archived_by,
          hidden: compact.hidden,
          hidden_at: compact.hidden_at,
          hidden_by: compact.hidden_by,
          metadata,
          agent_dag_acceptance_pending: presentation.acceptancePending,
          mission_spec: null,
          mission_spec_contract: compact.mission_spec_contract || null,
          mission_snapshot: null,
          working_goal: typeof metadata.working_goal === "string" ? metadata.working_goal : compact.current_goal,
          constraints_summary: typeof metadata.constraints_summary === "string" ? metadata.constraints_summary : null,
          open_question_count: Array.isArray(metadata.open_questions) ? metadata.open_questions.length : 0,
          pending_decision: typeof metadata.pending_decision === "string" ? metadata.pending_decision : null,
          latest_orchestrator_intent: typeof metadata.latest_orchestrator_intent === "string" ? metadata.latest_orchestrator_intent : null,
          workspace_state: isPlainObject(metadata.workspace_state) ? metadata.workspace_state : {},
          message_count: 0,
        };
      });
  }

  function listTaskTreeSessionSummaries(filters: SessionListFilters) {
    return cachedSessionList("task-tree", filters, () => buildTaskTreeSessionSummaries(filters));
  }

  function buildTaskTreeSessionSummaries(filters: SessionListFilters) {
    return sessionsForLists()
      .filter((session) => sessionMatchesVisibility(session, filters))
      .map((session) => ({ session, presentation: compactPresentationSession(session) }))
      .filter(({ presentation }) => !filters.status || presentation.session.status === filters.status)
      .filter(({ presentation }) => !filters.query || [presentation.session.session_id, presentation.session.title, presentation.session.status]
        .some((value) => typeof value === "string" && value.toLowerCase().includes(filters.query!.toLowerCase())))
      .map(({ presentation }) => {
        const compact = presentation.session;
        const metadata = getSessionMetadataObject(compact);
        const localProjectId = typeof metadata.local_project_id === "string" ? metadata.local_project_id : "";
        const workspaceState = isPlainObject(metadata.workspace_state) ? metadata.workspace_state : {};
        return {
          session_id: compact.session_id,
          title: compact.title,
          status: compact.status,
          updated_at: compact.updated_at,
          archived: compact.archived,
          archived_at: compact.archived_at,
          hidden: compact.hidden,
          agent_dag_acceptance_pending: presentation.acceptancePending,
          workspace_change_review_pending: compact.status === "waiting_human" && metadata.latest_orchestrator_intent === "workspace_change_review",
          agent_dag_partial_delivery: hasCurrentPartialAgentDagDelivery(compact),
          agent_dag_missing_input_count: currentPartialDeliveryMissingInputCount(compact),
          agent_dag_research_coverage: currentPartialDeliveryResearchCoverage(compact),
          mission_spec_contract: presentation.acceptancePending ? compact.mission_spec_contract || null : null,
          metadata: { local_project_id: localProjectId, awaiting_user_reply: metadata.awaiting_user_reply === true, latest_agent_dag_status: metadata.latest_agent_dag_status },
          awaiting_user_reply: metadata.awaiting_user_reply === true,
          workspace_state: {
            stage: typeof workspaceState.stage === "string" ? workspaceState.stage : null,
            run_status: typeof workspaceState.run_status === "string" ? workspaceState.run_status : null,
            next_recommended_action: typeof workspaceState.next_recommended_action === "string" ? workspaceState.next_recommended_action : null,
          },
        };
      });
  }

  function listMissionItems(filters: SessionListFilters = getDefaultSessionListFilters()): MissionListItem[] {
    // Mission items also read messages and runs, so any write invalidates them.
    return cachedSessionList("missions", filters, () => buildMissionItems(filters), getStorageRevision);
  }

  function buildMissionItems(filters: SessionListFilters): MissionListItem[] {
    // Studio requests the mission rail immediately after Desktop startup.
    // Building a full summary for every historical Session re-reads its
    // complete message/workspace projection and can monopolize the event
    // loop on a multi-gigabyte SQLite profile. Use the already-persisted
    // compact projection for Desktop; opening a Session still builds its
    // complete detail on demand. Operators can opt into the legacy full list
    // when investigating historical data.
    const summaries = process.env.MY_MATE_DESKTOP_RUNTIME === "1" && process.env.MY_MATE_DESKTOP_FULL_MISSION_LIST !== "1"
      ? listCompactSessionSummaries(filters) as unknown as SessionSummaryProjection[]
      : listSessionSummaries(filters);
    return summaries
      .map((session) => buildMissionListItem(session.session_id, session))
      .filter((item): item is MissionListItem => !!item)
      .filter((mission) => sessionMatchesVisibility(mission, filters));
  }

  return { listCompactSessionSummariesForClient, listCompactSessionSummaries, listTaskTreeSessionSummaries, listMissionItems, buildMissionItems, buildMobileHomeResponse };
}
