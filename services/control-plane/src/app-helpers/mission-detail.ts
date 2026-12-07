

import { metadataStringList } from '../conversation-artifact-naming.js';
import { listSessionInputAttachments, normalizeGeneratedArtifactName } from '../conversation-artifact-sources.js';

import { pendingConversationApprovals, publicConversationAction } from "../conversation-action-presentation.js";

import { AGENT_DAG_LIFECYCLE, AGENT_RUN_LIFECYCLE, AGENT_TASK_LIFECYCLE, SESSION_LIFECYCLE, isTerminalStatus } from "@my-mate/shared-types/domain-lifecycle";
import { listApprovals } from "../approval-store.js";
import { getRuntimeWorkspaceFileProjection, getRuntimeWorkspaceChangeSet } from "../runtime/workspace-change-set.js";
import { conversationSandboxFiles, getConversationCodingTransaction } from "../conversation-coding-workspace.js";
import { listArtifacts } from "../artifact-store.js";

import { listHumanInputs } from "../human-input-store.js";

import { publicAgentRunEvent } from "../routes/agent-run-query-routes.js";

import { listRecentSessionMessages, stripMessageReasoningContent } from "../session-message-store.js";
import { getConversationAction, listConversationActions, listRecentConversationActions } from "../conversation-action-store.js";
import { listBrowserPreviews, publicBrowserPreview } from "../browser-preview-store.js";
import { projectAgentTaskChangedFiles, projectBrowserDebugSummary, projectTaskGuide } from "../task-workspace-projection.js";
import { projectTaskSteeringState } from "../agent-task-instruction-store.js";

import { workspaceScopesForSession } from "../conversation-tools.js";

import { paginateWorkflowRunRoots } from "../workflow-run-projection.js";

import { getLatestTaskCheckpoint, getTaskCheckpointSessionAggregate } from "../task-checkpoint-store.js";

import { getActiveSessionWorkspaceBinding, publicWorkspaceBinding } from "../workspace-binding-store.js";

import { getTaskWorkspace, publicTaskWorkspace } from "../task-workspace-store.js";

import { listScorecards } from "../evaluation/scorecard-store.js";

import { listEvaluations } from "../evaluation/evaluation-store.js";

import { getAutopilotController } from "../autopilot-store.js";
import { buildMissionUiPlan } from "../mission-ui-planner.js";

import { listSupervisionAlerts } from "../supervision-store.js";
import { getSession } from "../session-store.js";
import { getRun } from "../run-store.js";

import { getRunRouteOrLegacy } from "../run-route-store.js";

import { getAgentRun, listWorkflowAgentRuns } from "../agent-runtime-store.js";
import { listAgentRunEvents } from "../agent-run-event-store.js";

import { getAgentDag, getAgentDagRetryPlan, getAgentTask, listAgentDagGates, listAgentDags, listAgentResults } from "../agent-orchestration-store.js";

import type { AgentDagGateRecord, AgentDelegationProjection, AgentResultRecord, MissionDetailResponse, RunRecord, SessionRecord, SessionWorkspaceChangeProjection, SessionWorkspaceChangeSetProjection, SessionWorkspaceDetailResponse, SessionWorkspaceFileProjection, SessionConversationSummary } from "../types.js";
import { isPlainObject } from "../utils.js";
import { planPartialDeliveryRepair } from "../agent-dag-state-edit-store.js";
import { MISSION_WORKSPACE_CONTRACT_VERSION } from "../mission-workspace.js";
import { artifactWorkerErrorCodeForDag, projectTaskAttention } from "../task-attention-projection.js";
import { type MissionMaterializerSource } from "../mission-materializer.js";
import { buildRuntimeRunProjection } from "../runtime/runtime-run-projection.js";

import type { SessionListFilters } from "../app-helpers/session-route-types.js";

import { runtimeArtifactDownloadUri } from "../app-helpers/runtime-artifact-helpers.js";

import { type SessionSummaryProjection, buildSessionSummary, buildMissionListItem, buildSessionThreadMessages } from "./session-summary.js";
import { getSessionLinkedRunIds } from "./session-runtime-steering.js";
import { reconcilePersistedConversationCompletions, workspaceChangeSetAcceptanceGate } from "./session-intent.js";
import { workflowRunListSummaries } from "./workflow-run-projection.js";

export function getDefaultSessionListFilters(): SessionListFilters {
  return {
    query: null,
    status: null,
    visibility: "active",
    includeArchived: false,
    includeHidden: false,
  };
}

export function resolveSessionWorkspaceRun(
  sessionId: string,
  requestedRunId: string | null,
  sessionOverride?: SessionSummaryProjection,
): RunRecord | null {
  const session = sessionOverride || buildSessionSummary(sessionId);
  if (!session) {
    return null;
  }
  if (!requestedRunId) {
    return session.latest_run_id ? getRun(session.latest_run_id) : null;
  }
  if (!getSessionLinkedRunIds(sessionId).includes(requestedRunId)) {
    return null;
  }
  return getRun(requestedRunId);
}

export function buildMissionDetailResponse(
  sessionId: string,
  selectedRunId: string | null = null,
  sessionOverride?: SessionSummaryProjection,
  includeConversation = true,
): MissionDetailResponse | null {
  const session = sessionOverride || buildSessionSummary(sessionId);
  if (!session) {
    return null;
  }

  const persistedSession = getSession(sessionId);
  if (persistedSession?.metadata?.subagent === true && persistedSession.status === "completed") {
    const checkpoint = getLatestTaskCheckpoint(sessionId, persistedSession.workspace_id);
    if (checkpoint?.status === "resumable" && ["tool_round_limit", "continuation_limit"].includes(checkpoint.reason)) {
      reconcilePersistedConversationCompletions(persistedSession);
    }
  }
  const legacySubAgentTaskId = persistedSession?.metadata?.subagent === true &&
    typeof persistedSession.metadata?.agent_task_id === "string" &&
    typeof persistedSession.metadata?.agent_task_status !== "string"
    ? persistedSession.metadata.agent_task_id
    : "";
  if (legacySubAgentTaskId) {
    const task = getAgentTask(persistedSession?.workspace_id || "default", legacySubAgentTaskId);
    const projectedStatus = task?.status === "completed"
      ? "completed"
      : task?.status === "failed"
        ? "failed"
        : task?.status === "cancelled"
          ? "cancelled"
          : task?.status === "blocked"
            ? "waiting_human"
            : task?.status === "running" || task?.status === "accepted"
              ? "running"
              : null;
    if (task && projectedStatus) {
      const latestResult = listAgentResults(task.task_id).at(-1) || null;
      session.status = projectedStatus;
      session.current_goal = session.current_goal || task.objective;
      session.current_plan_summary = session.current_plan_summary || latestResult?.summary || null;
    }
  }

  const mission = buildMissionListItem(sessionId, session);
  if (!mission) {
    return null;
  }

  const messages = includeConversation ? buildSessionThreadMessages(sessionId) : [];
  const workspaceState = isPlainObject(session.workspace_state) ? session.workspace_state : {};
  const selectedRun = resolveSessionWorkspaceRun(sessionId, selectedRunId, session);
  return {
    mission,
    session,
    messages,
    latest_run: selectedRun,
    attachments: listSessionInputAttachments(sessionId),
    workspace_state: workspaceState,
    next_actions: buildSessionNextActions(sessionId, session),
    workspace_contract_version: MISSION_WORKSPACE_CONTRACT_VERSION,
    mission_projection: mission.mission_projection,
    mission_spec: session.mission_spec || null,
    mission_spec_contract: session.mission_spec_contract || null,
    mission_snapshot: session.mission_snapshot || null,
    mission_view: mission.mission_view,
    runtime_projection: selectedRun
      ? buildRuntimeRunProjection(selectedRun.run_id)
      : null,
  };
}

export function buildMissionMaterializerSource(sessionId: string): MissionMaterializerSource | null {
  const session = buildSessionSummary(sessionId);
  if (!session) return null;
  const workspaceState = isPlainObject(session.workspace_state) ? session.workspace_state : {};
  return {
    session: session as SessionRecord,
    messages: buildSessionThreadMessages(sessionId),
    workspaceState,
    runRoute: session.latest_run_id ? getRunRouteOrLegacy(session.latest_run_id) : null,
  };
}

export function buildSessionNextActions(
  sessionId: string,
  sessionOverride?: SessionSummaryProjection,
): string[] {
  const session = sessionOverride || buildSessionSummary(sessionId);
  if (!session) {
    return [];
  }
  const workspaceState = isPlainObject(session.workspace_state) ? session.workspace_state : {};
  const actions: string[] = [];

  if (typeof workspaceState.next_recommended_action === "string" && workspaceState.next_recommended_action.trim()) {
    actions.push(workspaceState.next_recommended_action.trim());
  }
  if (typeof workspaceState.needs_confirmation === "boolean" && workspaceState.needs_confirmation) {
    actions.push("confirm");
  }
  if (typeof workspaceState.needs_replan === "boolean" && workspaceState.needs_replan) {
    actions.push("revise");
  }
  if (typeof workspaceState.pending_approval_count === "number" && workspaceState.pending_approval_count > 0) {
    actions.push("approve");
  }
  if (
    typeof workspaceState.pending_human_input_count === "number" &&
    workspaceState.pending_human_input_count > 0
  ) {
    actions.push("submit_human_input");
  }

  return [...new Set(actions)];
}

export function buildSessionWorkspaceDetailResponse(
  sessionId: string,
  selectedRunId: string | null = null,
  sessionOverride?: SessionSummaryProjection,
  includeConversation = true,
  recordTiming?: (name: string, durationMs: number) => void,
): SessionWorkspaceDetailResponse | null {
  let phaseStartedAt = performance.now();
  const mission = buildMissionDetailResponse(sessionId, selectedRunId, sessionOverride, includeConversation);
  if (!mission) {
    return null;
  }
  const sandboxSession = getSession(sessionId);
  const sandboxFiles = sandboxSession ? conversationSandboxFiles(sandboxSession, workspaceScopesForSession(sandboxSession)) : [];
  recordTiming?.("mission", performance.now() - phaseStartedAt);
  phaseStartedAt = performance.now();

  const run = mission.latest_run;
  const pendingApprovals = [
    ...(run ? listApprovals("pending").filter((item) => item.run_id === run.run_id) : []),
    ...pendingConversationApprovals(sessionId),
  ];
  const pendingHumanInputs = run
    ? listHumanInputs("pending").filter((item) => item.run_id === run.run_id)
    : [];
  const artifacts = run
    ? listArtifacts(run.run_id).map((artifact) => ({
        ...artifact,
        storage_uri: runtimeArtifactDownloadUri(run.run_id, artifact.artifact_id),
      }))
    : [];
  const projectWorkspaceChangeSetAcceptance = (changeSet: ReturnType<typeof getRuntimeWorkspaceChangeSet>) => {
    const acceptance = changeSet ? workspaceChangeSetAcceptanceGate(changeSet) : { allowed: false, reason: "Workspace Change Set acceptance record is unavailable." };
    const pending = changeSet?.status === "pending";
    return {
      can_apply: Boolean(pending && acceptance.allowed),
      acceptance_state: !pending
        ? "not_pending" as const
        : acceptance.allowed
          ? "ready" as const
          : changeSet
            ? "blocked" as const
            : "unavailable" as const,
      acceptance_reason: acceptance.reason,
    };
  };
  const projectWorkspaceChangeSet = (changeSet: ReturnType<typeof getRuntimeWorkspaceChangeSet>): SessionWorkspaceChangeSetProjection | null => {
    if (!changeSet || changeSet.session_id !== sessionId) return null;
    return {
      change_set_id: changeSet.change_set_id,
      status: changeSet.status,
      origin: changeSet.origin || "runtime" as const,
      ...projectWorkspaceChangeSetAcceptance(changeSet),
      source_root: changeSet.source_root,
      changes: changeSet.changes.map((change) => ({
        relative_path: change.relative_path,
        kind: change.kind,
        before_size_bytes: change.before_size_bytes,
        after_size_bytes: change.after_size_bytes,
        added_lines: change.diff.lines.filter((line) => line.kind === "added").length,
        deleted_lines: change.diff.lines.filter((line) => line.kind === "deleted").length,
      })),
      blocked_reason: changeSet.blocked_reason,
      created_at: changeSet.created_at,
      resolved_at: changeSet.resolved_at,
    };
  };
  const workspaceProjection = getRuntimeWorkspaceFileProjection(sessionId);
  const workspaceChangeSets = (workspaceProjection?.recent_change_sets || [])
    .map((changeSet) => ({
      ...changeSet,
      ...projectWorkspaceChangeSetAcceptance(getRuntimeWorkspaceChangeSet(changeSet.change_set_id)),
      change_set_id: changeSet.change_set_id,
      status: changeSet.status,
      origin: changeSet.origin,
      source_root: changeSet.source_root,
      changes: changeSet.changes,
      blocked_reason: changeSet.blocked_reason,
      created_at: changeSet.created_at,
      resolved_at: changeSet.resolved_at,
    }))
    .filter((changeSet) => Boolean(changeSet));
  const latestWorkspaceChangeSetId =
    typeof mission.session.metadata?.latest_workspace_change_set_id === "string"
      ? mission.session.metadata.latest_workspace_change_set_id.trim()
      : "";
  const preferredWorkspaceChangeSetId = workspaceProjection?.latest_pending_change_set_id ||
    latestWorkspaceChangeSetId ||
    workspaceProjection?.latest_change_set_id ||
    workspaceChangeSets[0]?.change_set_id ||
    "";
  const workspaceChangeSet = projectWorkspaceChangeSet(
    preferredWorkspaceChangeSetId ? getRuntimeWorkspaceChangeSet(preferredWorkspaceChangeSetId) : null,
  ) || workspaceChangeSets.find(
    (changeSet) => changeSet.change_set_id === preferredWorkspaceChangeSetId,
  ) || null;
  const workspaceFiles: SessionWorkspaceFileProjection[] = (workspaceProjection?.files || []).map((file) => ({
    relative_path: file.relative_path,
    kind: file.kind,
    status: file.status,
    origin: file.origin || "runtime",
    change_set_id: file.change_set_id,
    source_root: file.source_root,
    before_size_bytes: file.before_size_bytes,
    after_size_bytes: file.after_size_bytes,
    added_lines: file.added_lines,
    deleted_lines: file.deleted_lines,
    created_at: file.created_at,
  }));
  const effectiveWorkspaceChanges = new Map<string, SessionWorkspaceChangeProjection>(
    workspaceFiles.map((file) => [file.relative_path, file]),
  );
  recordTiming?.("workspace", performance.now() - phaseStartedAt);
  phaseStartedAt = performance.now();
  const workspaceId = mission.session.workspace_id || "default";
  const workspaceAgentDags = listAgentDags(workspaceId);
  const sessionAgentDags = workspaceAgentDags.filter((item) => item.session_id === sessionId);
  const latestAgentDagId = typeof mission.session.metadata?.latest_agent_dag_id === "string"
    ? mission.session.metadata.latest_agent_dag_id
    : "";
  const candidateAgentDag = latestAgentDagId ? getAgentDag(workspaceId, latestAgentDagId) : null;
  const fallbackAgentDag = candidateAgentDag?.session_id === sessionId
    ? candidateAgentDag
    : sessionAgentDags.find((item) => !item.parent_dag_id) || sessionAgentDags[0] || null;
  const codingTransaction = getConversationCodingTransaction(sessionId);
  const sessionRoots = sessionAgentDags.filter((item) => !item.parent_dag_id);
  // A confirmed proposal creates an immutable execution record. Preserve
  // every root DAG even when later rounds reuse the same title/objective;
  // Task activity treats each root as one historical workflow run. Active
  // runs lead the projection so the current execution remains prominent.
  const selectedRoots = sessionRoots.length
    ? [...sessionRoots].sort((left, right) => {
        const leftActive = ["completed", "failed", "cancelled"].includes(left.status) ? 0 : 1;
        const rightActive = ["completed", "failed", "cancelled"].includes(right.status) ? 0 : 1;
        return rightActive - leftActive || right.updated_at.localeCompare(left.updated_at);
      })
    : fallbackAgentDag
      ? [fallbackAgentDag]
      : [];
  // The singular projection drives the live Conversation progress surface.
  // Prefer the sorted active root over a stale metadata pointer so an older
  // terminal run can never replace a currently executing workflow.
  const agentDag = selectedRoots[0] || fallbackAgentDag;
  const projectedAgentDags = selectedRoots.length
    ? (() => {
        const projected = [...selectedRoots];
        const projectedIds = new Set(selectedRoots.map((item) => item.dag_id));
        for (let index = 0; index < projected.length; index += 1) {
          for (const child of workspaceAgentDags.filter((item) => item.parent_dag_id === projected[index]!.dag_id)) {
            if (projectedIds.has(child.dag_id)) continue;
            projected.push(child);
            projectedIds.add(child.dag_id);
          }
        }
        return projected;
      })()
    : [];
  // Session summary keeps every root DAG as one Task activity item, but the
  // live delegation surface belongs only to the currently selected root and
  // its descendants. Hydrating every historical root here turns a Session
  // with N completed Workflow runs into N task/run/session/result lookups
  // before the first screen can render. Historical node attempts are loaded
  // on demand by GET /api/agent-dags/:dagId when that Workflow item is opened.
  const delegationAgentDags = agentDag
    ? (() => {
        const selectedDagIds = new Set<string>();
        const pendingDagIds = [agentDag.dag_id];
        while (pendingDagIds.length) {
          const currentDagId = pendingDagIds.shift()!;
          if (selectedDagIds.has(currentDagId)) continue;
          selectedDagIds.add(currentDagId);
          pendingDagIds.push(...projectedAgentDags
            .filter((item) => item.parent_dag_id === currentDagId)
            .map((item) => item.dag_id));
        }
        return projectedAgentDags.filter((item) => selectedDagIds.has(item.dag_id));
      })()
    : [];
  const gatesByDagId = new Map<string, AgentDagGateRecord[]>();
  const agentDagGates = projectedAgentDags.flatMap((projectedDag) => {
    const dagGates = listAgentDagGates(workspaceId, projectedDag.dag_id);
    gatesByDagId.set(projectedDag.dag_id, dagGates);
    return dagGates.filter((gate) => gate.status === "pending");
  });
  const resultsByTaskId = new Map<string, AgentResultRecord[]>();
  const getTaskResults = (taskId: string): AgentResultRecord[] => {
    const cached = resultsByTaskId.get(taskId);
    if (cached !== undefined) return cached;
    const loaded = listAgentResults(taskId);
    resultsByTaskId.set(taskId, loaded);
    return loaded;
  };
  recordTiming?.("dag_lookup", performance.now() - phaseStartedAt);
  phaseStartedAt = performance.now();
  const agentDelegations = delegationAgentDags.length
    ? (() => {
        return delegationAgentDags.flatMap((projectedDag) => {
          let legacyRuns: ReturnType<typeof listWorkflowAgentRuns> | null = null;
          return projectedDag.nodes.map((node) => {
          const task = getAgentTask(workspaceId, node.task_id);
          const assignedRun = task?.assigned_agent_run_id
            ? getAgentRun(task.assigned_agent_run_id)
            : null;
          const needsLegacyRunLookup = !assignedRun &&
            (node.kind === "agent_task" || node.kind === "reviewer") &&
            !["queued", "ready"].includes(String(node.status)) &&
            // A terminal Workflow is already represented by its aggregate
            // Task activity item. Legacy attempt discovery belongs to the
            // on-demand Workflow detail; doing it during summary/SSE startup
            // can force a full flat AgentRun index scan before first paint.
            (includeConversation || !["completed", "failed", "cancelled"].includes(projectedDag.status));
          const run = assignedRun &&
            assignedRun.workspace_id === workspaceId &&
            assignedRun.workflow_run_id === projectedDag.dag_id &&
            assignedRun.node_run_id === node.node_id
            ? assignedRun
            : needsLegacyRunLookup
              ? (legacyRuns ||= listWorkflowAgentRuns(workspaceId, projectedDag.dag_id))
                .filter((item) => item.node_run_id === node.node_id)
                .sort((left, right) => right.created_at.localeCompare(left.created_at))[0] || null
              : null;
          const childSessionId = run?.session_id ||
            (typeof run?.metadata?.child_session_id === "string" ? run.metadata.child_session_id : null);
          // Summary/SSE payloads expose the stable child Session pointer but
          // defer its status, title, run and checkpoint hydration until the
          // user opens the Agent inspection surface.
          const childSession = includeConversation && childSessionId ? getSession(childSessionId) : null;
          const childSessionRun = childSession?.session_id
            ? resolveSessionWorkspaceRun(childSession.session_id, null)
            : null;
          const childRunUsage = childSessionRun as (typeof childSessionRun & {
            cumulative_input_tokens?: number;
            cumulative_output_tokens?: number;
            cumulative_total_tokens?: number;
          }) | null;
          const childCheckpointUsage = childSession?.session_id
            ? getTaskCheckpointSessionAggregate(childSession.session_id)
            : null;
          const usageSource = childCheckpointUsage || childRunUsage;
          const runUsageSummary = isPlainObject(run?.metadata?.usage_summary) ? run.metadata.usage_summary : null;
          const usage = usageSource && Number(usageSource.cumulative_total_tokens || 0) > 0
            ? {
                input_tokens: Number(usageSource.cumulative_input_tokens || 0),
                output_tokens: Number(usageSource.cumulative_output_tokens || 0),
                total_tokens: Number(usageSource.cumulative_total_tokens || 0),
                ...(childCheckpointUsage
                  ? {
                      cache_read_tokens: childCheckpointUsage.cumulative_cache_read_tokens,
                      cache_hit_ratio: childCheckpointUsage.cumulative_input_tokens > 0 && typeof childCheckpointUsage.cumulative_cache_read_tokens === "number"
                        ? Number((Math.min(childCheckpointUsage.cumulative_input_tokens, Math.max(0, childCheckpointUsage.cumulative_cache_read_tokens)) / childCheckpointUsage.cumulative_input_tokens).toFixed(4))
                        : null,
                      tool_rounds: childCheckpointUsage.tool_rounds,
                    }
                  : {}),
                ...(typeof runUsageSummary?.estimated_cost_usd === "number" ? { estimated_cost_usd: runUsageSummary.estimated_cost_usd } : {}),
              }
            : runUsageSummary && Number(runUsageSummary.total_tokens || 0) > 0
              ? {
                  input_tokens: Number(runUsageSummary.input_tokens || 0),
                  output_tokens: Number(runUsageSummary.output_tokens || 0),
                  total_tokens: Number(runUsageSummary.total_tokens || 0),
                  cache_read_tokens: typeof runUsageSummary.cache_read_tokens === "number" ? runUsageSummary.cache_read_tokens : null,
                  cache_hit_ratio: typeof runUsageSummary.cache_hit_ratio === "number" ? runUsageSummary.cache_hit_ratio : null,
                  estimated_cost_usd: typeof runUsageSummary.estimated_cost_usd === "number" ? runUsageSummary.estimated_cost_usd : null,
                  ...(typeof runUsageSummary.tool_rounds === "number" ? { tool_rounds: runUsageSummary.tool_rounds } : {}),
                }
              : null;
          const messages = includeConversation && childSession
            ? listRecentSessionMessages(childSession.session_id, 20).map(stripMessageReasoningContent)
            : [];
          const latestResult = task ? getTaskResults(task.task_id).at(-1) || null : null;
          const partialAccepted = node.metadata.completion_partial_accepted === true || node.metadata.loop_partial_accepted === true ||
            !!latestResult?.verification.evidence.partial_acceptance;
          const acceptanceStatus: "pending" | "verified" | "rejected" =
            latestResult?.verification.status === "verified"
              ? "verified"
              : latestResult?.verification.status === "rejected"
                ? "rejected"
                : "pending";
          const changedFiles = task ? projectAgentTaskChangedFiles({
            taskId: task.task_id,
            pathClaims: codingTransaction?.path_claims,
            files: workspaceFiles,
            changeSetId: codingTransaction?.change_set_id,
          }) : [];
          const events = includeConversation && run
            ? listAgentRunEvents({ workspaceId, agentRunId: run.agent_run_id, limit: 50 }).map(publicAgentRunEvent)
            : [];
          const binding = node.binding_snapshot;
          const roleLabel = node.name.toLowerCase().includes("product manager")
            ? "Product Manager"
            : node.name.toLowerCase().includes("frontend")
              ? "Frontend"
              : node.name.toLowerCase().includes("backend")
                ? "Backend"
                : node.name.toLowerCase().includes("tester")
                  ? "Tester"
                  : node.name.toLowerCase().includes("review")
                    ? "Reviewer"
                    : node.name.toLowerCase().includes("deploy")
                      ? "Deployment"
                      : binding.agent_role;
          const evidenceMode: AgentDelegationProjection["evidence_mode"] = node.metadata.evidence_mode === "simulated" || node.metadata.evidence_mode === "live_verified"
            ? node.metadata.evidence_mode
            : "mixed";
          const dagTerminal = ["completed", "cancelled"].includes(projectedDag.status);
          const taskTerminal = !task || ["completed", "cancelled", "skipped"].includes(task.status);
          const isControlNode = !["agent_task", "reviewer", "repeat_until", "review_loop"].includes(String(node.kind || "agent_task"));
          const hasPendingNodeGate = (gatesByDagId.get(projectedDag.dag_id) || []).some(
            (gate) => gate.node_id === node.node_id && gate.status === "pending",
          );
          const pausedByControl = task?.status === "blocked" && node.metadata.subagent_control === "pause";
          const steeringState = projectTaskSteeringState(task);
          const steeringBlockedReason = isControlNode
            ? "control_node"
            : dagTerminal || taskTerminal
              ? "terminal"
              : hasPendingNodeGate
                ? "pending_gate"
                : null;
          const canSteer = steeringBlockedReason === null;
          const canInterrupt = canSteer && Boolean(task && ["running", "accepted"].includes(task.status));
          const canPause = canSteer && Boolean(task && ["queued", "accepted", "running"].includes(task.status));
          const canResume = canSteer && Boolean(task && (task.status === "failed" || pausedByControl));
          return {
            dag_id: projectedDag.dag_id,
            parent_dag_id: projectedDag.parent_dag_id,
            delegation_depth: projectedDag.delegation_depth,
            node_id: node.node_id,
            task_id: node.task_id,
            node_name: node.name,
            role: binding.agent_role,
            role_label: roleLabel,
            status: node.status === "completed" && partialAccepted ? node.status : run?.status || node.status,
            objective: task?.objective || "",
            agent_id: binding.agent_id,
            agent_name: binding.agent_name,
            agent_version: binding.agent_version,
            model: binding.model,
            usage,
            skills: binding.skill_policy.locked_skills.map((skill) => skill.skill_id),
            agent_run_id: run?.agent_run_id || null,
            child_session_id: childSessionId,
            child_session_status: childSession?.status || null,
            child_session_title: childSession?.title || null,
            parent_session_id: sessionId,
            latest_summary: latestResult?.summary || null,
            latest_result_id: latestResult?.result_id || null,
            result_status: latestResult?.status || null,
            partial_accepted: partialAccepted,
            result_created_at: latestResult?.created_at || null,
            result_output: latestResult?.output || null,
            output_contract: task?.expected_output || {},
            acceptance_criteria: task?.acceptance_criteria || [],
            verification_steps: task?.verification_steps || [],
            evidence_mode: evidenceMode,
            requires_live_verification: node.metadata.requires_live_verification === true,
            acceptance_result: {
              status: acceptanceStatus,
              evidence: includeConversation ? latestResult?.verification.evidence || {} : {},
              error_code: latestResult?.error_code || null,
            },
            changed_files: changedFiles,
            inspection_loaded: includeConversation,
            messages,
            actions: includeConversation && childSession
              ? listConversationActions(childSession.session_id).map(publicConversationAction)
              : [],
            artifacts: latestResult?.artifact_refs || [],
            events,
            latest_event_sequence: events.at(-1)?.sequence || 0,
            run_started_at: run?.started_at || null,
            run_finished_at: run?.finished_at || null,
            run_error_code: run?.error_code || null,
            runtime_budget_seconds: Number.isFinite(Number(task?.budget?.max_runtime_seconds)) && Number(task?.budget?.max_runtime_seconds) > 0
              ? Number(task?.budget?.max_runtime_seconds)
              : null,
            depends_on: [...node.depends_on],
            steering: {
              can_steer: canSteer,
              can_interrupt: canInterrupt,
              can_pause: canPause,
              can_resume: canResume,
              blocked_reason: steeringBlockedReason,
              ...steeringState,
            },
          };
          });
        });
      })()
    : [];
  recordTiming?.("delegations", performance.now() - phaseStartedAt);
  phaseStartedAt = performance.now();
  const activeDelegationDagIds = new Set(delegationAgentDags.filter((dag) => !["completed", "failed", "cancelled"].includes(dag.status)).map((dag) => dag.dag_id));
  const approvalSessionIds = new Set(agentDelegations.filter((delegation) => activeDelegationDagIds.has(delegation.dag_id))
    .map((delegation) => delegation.child_session_id).filter((childId): childId is string => Boolean(childId) && childId !== sessionId));
  for (const childId of approvalSessionIds) pendingApprovals.push(...pendingConversationApprovals(childId, workspaceId));
  const agentDagArtifacts = projectedAgentDags.length
    ? [...new Map(projectedAgentDags.flatMap((projectedDag) => projectedDag.nodes.flatMap((node) => {
        const upstreamNames = node.depends_on.map((dependency) => projectedDag.nodes.find((candidate) => candidate.node_id === dependency)?.name).filter((name): name is string => Boolean(name));
        return getTaskResults(node.task_id).flatMap((result) => result.artifact_refs.map((artifact) => [artifact.artifact_id, {
          ...artifact,
          source_dag_id: projectedDag.dag_id,
          source_node_id: node.node_id,
          source_node_name: node.name,
          source_agent_id: node.binding_snapshot.agent_id,
          source_agent_name: node.binding_snapshot.agent_name,
          verification_status: result.verification.status,
          produced_at: result.created_at,
          upstream_node_names: upstreamNames,
        }] as const));
      })).map((entry) => entry)).values()]
    : [];
  recordTiming?.("dag_artifacts", performance.now() - phaseStartedAt);
  phaseStartedAt = performance.now();
  const alerts = listSupervisionAlerts({ sessionId, status: "open" });
  const autopilot = getAutopilotController(sessionId);
  const scorecard = run ? listScorecards(run.run_id)[0] || null : null;
  const evaluation = run ? listEvaluations(run.run_id)[0] || null : null;
  const failedQuality = [
    scorecard?.pipeline_verdict,
    scorecard?.contract_verdict,
    evaluation?.quality_verdict,
    evaluation?.evidence_verdict,
  ].some((value) => ["fail", "failed", "reject", "error", "incomplete"].includes(String(value || "").toLowerCase()));
  const qualityState = failedQuality
    ? "review"
    : scorecard && evaluation
      ? "trusted"
      : scorecard || evaluation
        ? "partial"
        : "unchecked";
  const runtimeArtifactNameCounts = artifacts.reduce((counts, artifact) => {
    const name = normalizeGeneratedArtifactName(artifact.name);
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
    return counts;
  }, new Map<string, number>());
  let duplicatedArtifactWorkspaceFiles = 0;
  for (const file of workspaceFiles) {
    if (file.origin !== "artifact") continue;
    const name = normalizeGeneratedArtifactName(file.relative_path);
    const remaining = runtimeArtifactNameCounts.get(name) || 0;
    if (!remaining) continue;
    duplicatedArtifactWorkspaceFiles += 1;
    runtimeArtifactNameCounts.set(name, remaining - 1);
  }
  const dagWorkspacePaths = new Set(agentDagArtifacts.filter((artifact) => artifact.kind === "workspace_file").map((artifact) => artifact.name));
  const resultCount = artifacts.length + agentDagArtifacts.length + effectiveWorkspaceChanges.size - duplicatedArtifactWorkspaceFiles
    + sandboxFiles.filter((file) => !effectiveWorkspaceChanges.has(file.relative_path) && !dagWorkspacePaths.has(file.relative_path)).length;
  const latestCheckpoint = getLatestTaskCheckpoint(sessionId);
  const cleanupFailures = !includeConversation && latestCheckpoint?.provider_state?.completion_contract.status === "blocked"
    ? latestCheckpoint.provider_state.completion_contract.failed_action_ids.flatMap((actionId) => {
        const action = getConversationAction(sessionId, actionId);
        return action?.tool_name === "desktop_cleanup_execute" && action.status === "failed" ? [action] : [];
      })
    : [];
  const cleanupPlans = new Set(cleanupFailures.map((action) => action.arguments.plan_id));
  const cleanupScans = cleanupPlans.size ? listConversationActions(sessionId).filter((action) =>
    action.tool_name === "desktop_cleanup_scan" && action.status === "succeeded" && cleanupPlans.has(action.result?.plan_id),
  ).map((action) => ({ ...action, result: { plan_id: action.result?.plan_id, desktop_attested: action.result?.desktop_attested } })) : [];
  const cleanupPending = !includeConversation && latestCheckpoint?.status === "in_progress"
    ? listRecentConversationActions(sessionId, 12).filter((action) => action.tool_name === "desktop_cleanup_execute" && action.status === "pending_approval")
    : [];
  const conversationActions = (includeConversation ? listConversationActions(sessionId) : [...cleanupScans, ...cleanupFailures, ...cleanupPending]).map(publicConversationAction);
  const browserSessions = listBrowserPreviews(sessionId).map(publicBrowserPreview);
  const taskGuide = projectTaskGuide({
    dag: agentDag,
    dags: projectedAgentDags,
    delegations: agentDelegations,
    missionSpec: mission.mission_spec,
    session: mission.session,
    checkpoint: latestCheckpoint,
    actions: conversationActions,
  });
  const sessionArtifactWorkerError = mission.session.metadata?.requested_artifact_worker_status === "failed" &&
    (metadataStringList(mission.session, "missing_artifact_names").length > 0 ||
      mission.session.metadata?.latest_orchestrator_intent === "artifact_worker_preflight_failed")
    ? String(mission.session.metadata.latest_artifact_worker_error_code || "")
    : null;
  const dagArtifactWorkerError = artifactWorkerErrorCodeForDag(agentDag);
  const waitState = projectTaskAttention({
    sessionStatus: mission.session.status,
    artifactWorkerErrorCode: dagArtifactWorkerError || sessionArtifactWorkerError,
    dagStatus: agentDag?.status || run?.status,
    dagBlockingReason: agentDag?.blocking_reason,
    executionContractStatus: mission.mission_spec_contract?.executionContract?.status || null,
    checkpoint: latestCheckpoint,
    gates: agentDagGates,
    pendingApprovals,
    pendingHumanInputs,
    pendingWorkspaceChange: workspaceChangeSet,
    fallbackNextAction: mission.next_actions?.[0] || null,
  });
  const uiPlan = buildMissionUiPlan({
    session: mission.session,
    run,
    executionStatus: agentDag?.status || run?.status || null,
    pendingApprovals: pendingApprovals.length,
    pendingHumanInputs: pendingHumanInputs.length,
    pendingWorkspaceChanges: workspaceChangeSet?.status === "pending" ? 1 : 0,
    resultCount,
    qualityState,
    alerts,
    autopilot,
  });
  recordTiming?.("finalize", performance.now() - phaseStartedAt);
  const projectedSession = includeConversation
    ? mission.session
    : (() => {
        const metadata = { ...(mission.session.metadata || {}) };
        delete metadata.mission_spec_contract;
        delete metadata.context_working_set_query;
        delete metadata.workspace_state;
        delete metadata.working_goal;
        return {
          ...mission.session,
          metadata,
          mission_spec: null,
          mission_spec_contract: null,
          mission_snapshot: null,
        };
      })();
  const projectedMission = includeConversation
    ? mission.mission
    : {
        ...mission.mission,
        mission_spec: null,
        mission_spec_contract: null,
        mission_snapshot: null,
      };

  const compactAgentDag = !includeConversation && agentDag
    ? {
        ...agentDag,
        // Runtime state and its schema are available from the dedicated DAG
        // surfaces. The Task first paint only needs graph topology, status,
        // bindings, and budget facts.
        state: {},
        state_schema: {},
      }
    : agentDag;
  const compactAgentDags = includeConversation
    ? projectedAgentDags
    : projectedAgentDags.length > 1
      ? projectedAgentDags.map((dag) => ({ ...dag, state: {}, state_schema: {} }))
      : [];
  const compactAgentDelegations = includeConversation
    ? agentDelegations
    : agentDelegations.map((delegation) => ({
        ...delegation,
        result_output: null,
        output_contract: {},
        acceptance_criteria: [],
        verification_steps: [],
        artifacts: [],
      }));
  const workflowRunPage = paginateWorkflowRunRoots({ roots: selectedRoots, limit: 20 });
  // The first-paint projection is deliberately bounded. Change Set contents
  // and historical attempts remain on the dedicated Workflow Run routes.
  const workflowRuns = workflowRunListSummaries(workflowRunPage.items, projectedAgentDags, [], {
    resultsByTaskId,
    gatesByDagId,
  });

  return {
    mission: projectedMission,
    session: projectedSession,
    messages: mission.messages.map(stripMessageReasoningContent),
    conversation_summary: {
      message_count: includeConversation ? mission.messages.length : null,
      endpoint: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    } satisfies SessionConversationSummary,
    latest_run: mission.latest_run,
    selected_run_id: mission.latest_run?.run_id || null,
    attachments: mission.attachments,
    workspace_state: mission.workspace_state || {},
    next_actions: mission.next_actions || [],
    wait_state: waitState,
    workspace_contract_version: mission.workspace_contract_version || MISSION_WORKSPACE_CONTRACT_VERSION,
    mission_projection: mission.mission_projection,
    mission_spec: includeConversation ? mission.mission_spec || null : null,
    mission_spec_contract: includeConversation ? mission.mission_spec_contract || null : null,
    mission_snapshot: includeConversation ? mission.mission_snapshot || null : null,
    mission_view: mission.mission.mission_view,
    runtime_projection: mission.runtime_projection || null,
    artifacts,
    agent_dag: compactAgentDag,
    agent_dags: compactAgentDags,
    workflow_runs: workflowRuns,
    workflow_runs_summary: {
      endpoint: `/api/sessions/${encodeURIComponent(sessionId)}/workflow-runs`,
      returned: workflowRuns.length,
      has_more: workflowRunPage.has_more,
      next_before: workflowRunPage.next_before,
    },
    agent_dag_retry: agentDag ? getAgentDagRetryPlan(workspaceId, agentDag.dag_id) : null,
    agent_dag_partial_repair: agentDag && projectedSession.metadata.latest_agent_dag_id === agentDag.dag_id &&
      isPlainObject(projectedSession.metadata.agent_dag_delivery) && projectedSession.metadata.agent_dag_delivery.status === "partial" &&
      projectedSession.metadata.agent_dag_delivery.dag_id === agentDag.dag_id ? planPartialDeliveryRepair(agentDag) : null,
    agent_dag_gates: agentDagGates,
    agent_dag_artifacts: agentDagArtifacts,
    agent_delegations: compactAgentDelegations,
    conversation_actions: conversationActions,
    task_guide: taskGuide,
    browser_sessions: browserSessions,
    browser_debug_summary: projectBrowserDebugSummary(browserSessions, conversationActions),
    workspace_change_set: workspaceChangeSet,
    workspace_change_sets: workspaceChangeSets,
    workspace_files: workspaceFiles,
    workspace_sandbox_files: sandboxFiles,
    pending_approvals: pendingApprovals,
    pending_human_inputs: pendingHumanInputs,
    supervision_alerts: alerts,
    autopilot,
    ui_plan: uiPlan,
    workspace_binding: publicWorkspaceBinding(getActiveSessionWorkspaceBinding(sessionId)),
    task_workspace: publicTaskWorkspace(getTaskWorkspace(sessionId)),
  };
}

export function sessionWorkspaceProjectionIsQuiescent(workspace: Pick<
  SessionWorkspaceDetailResponse,
  | "session"
  | "agent_dag"
  | "agent_dags"
  | "agent_delegations"
  | "agent_dag_gates"
  | "pending_approvals"
  | "pending_human_inputs"
>): boolean {
  const dags = workspace.agent_dags?.length
    ? workspace.agent_dags
    : workspace.agent_dag
      ? [workspace.agent_dag]
      : [];
  const delegations = workspace.agent_delegations || [];
  if (dags.some((dag) => !isTerminalStatus(AGENT_DAG_LIFECYCLE, dag.status))) {
    return false;
  }
  const terminalDelegationStatuses = new Set<string>([
    ...AGENT_RUN_LIFECYCLE.terminal,
    ...AGENT_TASK_LIFECYCLE.terminal,
  ]);
  if (delegations.some((delegation) => !terminalDelegationStatuses.has(delegation.status))) {
    return false;
  }
  if ((workspace.agent_dag_gates || []).length || (workspace.pending_approvals || []).length || (workspace.pending_human_inputs || []).length) {
    return false;
  }
  const metadata = workspace.session.metadata as unknown as Record<string, unknown>;
  const aggregationStatus = metadata.latest_agent_dag_aggregation_status;
  if (aggregationStatus === "completed" || aggregationStatus === "failed") {
    return true;
  }
  // Older Sessions predate DAG aggregation metadata, and some terminal
  // Sessions never owned a DAG at all. Their durable terminal status plus
  // the absence of live DAG/delegation/gate work is sufficient proof that a
  // periodic stream backstop cannot discover execution progress.
  return isTerminalStatus(SESSION_LIFECYCLE, workspace.session.status);
}
