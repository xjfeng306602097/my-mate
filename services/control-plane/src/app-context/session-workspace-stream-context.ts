
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

import path from "node:path";

import { listArtifacts } from "../artifact-store.js";

import { listSessionDagPatches } from "../dag-patch-store.js";

import { listHumanInputs } from "../human-input-store.js";

import { stripMessageReasoningContent } from "../session-message-store.js";

import { listSessionInterventions } from "../session-intervention-store.js";

import { getJsonStorageBackend, getStorageRevision } from "../storage-backend.js";

import { DATA_DIR } from "../config.js";

import type { SessionWorkspaceDetailResponse } from "../types.js";

import { buildSessionSummary, buildSessionThreadMessages, type SessionSummaryProjection } from "../app-helpers/session-summary.js";
import { buildSessionWorkspaceDetailResponse, sessionWorkspaceProjectionIsQuiescent } from "../app-helpers/mission-detail.js";
import { type CreateAppOptions } from "../app-helpers/app-options.js";

export interface SessionWorkspaceStreamContextDeps {
  options: CreateAppOptions | undefined;
  sessionWorkspaceInvalidations: EventEmitter;
}

export function createSessionWorkspaceStreamContext(deps: SessionWorkspaceStreamContextDeps) {
  const { options, sessionWorkspaceInvalidations } = deps;

  const sessionWorkspaceProjectionCache = new Map<string, {
    expiresAt: number;
    quiescent: boolean;
    storageRevision: number;
    workspace: SessionWorkspaceDetailResponse;
  }>();

  const ACTIVE_SESSION_WORKSPACE_PROJECTION_TTL_MS = Math.max(
    1,
    options?.sessionWorkspaceProjectionTuning?.activeCacheTtlMs ?? 2_000,
  );

  const QUIESCENT_SESSION_WORKSPACE_PROJECTION_TTL_MS = Math.max(
    1,
    options?.sessionWorkspaceProjectionTuning?.quiescentCacheTtlMs ?? 30_000,
  );

  let sessionWorkspaceProjectionBackend = getJsonStorageBackend();

  let sessionWorkspaceProjectionDataRoot = path.resolve(DATA_DIR);

  const clearSessionWorkspaceProjectionCacheIfStorageChanged = (): void => {
    const backend = getJsonStorageBackend();
    const dataRoot = path.resolve(DATA_DIR);
    if (backend === sessionWorkspaceProjectionBackend && dataRoot === sessionWorkspaceProjectionDataRoot) return;
    sessionWorkspaceProjectionCache.clear();
    sessionWorkspaceProjectionBackend = backend;
    sessionWorkspaceProjectionDataRoot = dataRoot;
  };

  const deleteSessionWorkspaceProjectionCache = (sessionId: string): void => {
    const prefix = `${sessionId}\u0000`;
    for (const key of sessionWorkspaceProjectionCache.keys()) {
      if (key.startsWith(prefix)) sessionWorkspaceProjectionCache.delete(key);
    }
  };

  const invalidateSessionWorkspace = (sessionId: string): void => {
    deleteSessionWorkspaceProjectionCache(sessionId);
    sessionWorkspaceInvalidations.emit(sessionId);
  };

  function buildCachedSessionWorkspaceDetailResponse(
    sessionId: string,
    selectedRunId: string | null = null,
    sessionOverride?: SessionSummaryProjection,
    includeConversation = true,
    observedStorageRevision = getStorageRevision(),
  ): {
    workspace: SessionWorkspaceDetailResponse | null;
    cacheStatus: "hit" | "stored" | "bypass";
    timings: Array<{ name: string; duration_ms: number }>;
  } {
    clearSessionWorkspaceProjectionCacheIfStorageChanged();
    const session = sessionOverride || buildSessionSummary(sessionId);
    if (!session) return { workspace: null, cacheStatus: "bypass", timings: [] };
    const metadata = session.metadata as unknown as Record<string, unknown>;
    const cacheKey = [
      sessionId,
      selectedRunId || "",
      includeConversation ? "conversation" : "summary",
      session.updated_at,
      session.status,
      String(metadata.latest_agent_activity_at || ""),
      String(metadata.latest_agent_dag_aggregation_status || ""),
      String(metadata.latest_workspace_change_set_status || ""),
    ].join("\u0000");
    const cached = sessionWorkspaceProjectionCache.get(cacheKey);
    if (
      cached &&
      cached.expiresAt > Date.now() &&
      (cached.quiescent || cached.storageRevision === observedStorageRevision)
    ) {
      return { workspace: cached.workspace, cacheStatus: "hit", timings: [] };
    }
    if (cached) sessionWorkspaceProjectionCache.delete(cacheKey);

    const timings: Array<{ name: string; duration_ms: number }> = [];
    const workspace = buildSessionWorkspaceDetailResponse(
      sessionId,
      selectedRunId,
      session,
      includeConversation,
      (name, durationMs) => timings.push({ name, duration_ms: durationMs }),
    );
    if (!workspace) return { workspace, cacheStatus: "bypass", timings };
    const quiescent = sessionWorkspaceProjectionIsQuiescent(workspace);
    options?.onSessionWorkspaceProjectionBuild?.({ sessionId, quiescent });
    if (sessionWorkspaceProjectionCache.size >= 64) {
      const oldestKey = sessionWorkspaceProjectionCache.keys().next().value;
      if (typeof oldestKey === "string") sessionWorkspaceProjectionCache.delete(oldestKey);
    }
    const cacheEntry = {
      workspace,
      quiescent,
      // Active execution state can change in stores that do not rewrite the
      // parent Session record (for example a Gate resolution). A coarse
      // durable-write fence preserves correctness while still coalescing the
      // no-write SSE -> summary GET burst.
      storageRevision: getStorageRevision(),
      // Active projections use a small burst window so an SSE invalidation and
      // the Studio summary fetch share one synchronous build. Quiescent
      // projections retain the longer fail-safe TTL; scoped invalidations
      // still evict either entry immediately.
      expiresAt: Date.now() + (quiescent
        ? QUIESCENT_SESSION_WORKSPACE_PROJECTION_TTL_MS
        : ACTIVE_SESSION_WORKSPACE_PROJECTION_TTL_MS),
    };
    sessionWorkspaceProjectionCache.set(cacheKey, cacheEntry);
    if (!quiescent) {
      // A few legacy projection reads lazily materialize compatibility data
      // after the main build returns. Fence the cache after those synchronous
      // follow-up writes settle; any later execution write still advances the
      // revision and invalidates the entry before it can be served.
      queueMicrotask(() => {
        if (sessionWorkspaceProjectionCache.get(cacheKey) === cacheEntry) {
          cacheEntry.storageRevision = getStorageRevision();
        }
      });
    }
    return { workspace, cacheStatus: "stored", timings };
  }

  function buildSessionWorkspaceStreamSnapshot(sessionId: string, selectedRunId: string | null = null) {
    const workspace = buildCachedSessionWorkspaceDetailResponse(sessionId, selectedRunId, undefined, false).workspace;
    if (!workspace) {
      return null;
    }

    return {
      mission: workspace.mission,
      session: workspace.session,
      messages: buildSessionThreadMessages(sessionId, { persistedMessageLimit: 12 })
        .slice(-12)
        .map(stripMessageReasoningContent),
      latest_run: workspace.latest_run,
      selected_run_id: workspace.selected_run_id || null,
      workspace_state: workspace.workspace_state,
      next_actions: workspace.next_actions,
      wait_state: workspace.wait_state,
      mission_projection: workspace.mission_projection,
      mission_snapshot: workspace.mission_snapshot,
      mission_spec: workspace.mission_spec,
      mission_spec_contract: workspace.mission_spec_contract,
      workspace_contract_version: workspace.workspace_contract_version,
      mission_view: workspace.mission_view,
      attachments: workspace.attachments,
      artifacts: workspace.latest_run ? listArtifacts(workspace.latest_run.run_id) : [],
      agent_dag: workspace.agent_dag || null,
      agent_dag_partial_repair: workspace.agent_dag_partial_repair || null,
      agent_dags: workspace.agent_dags || [],
      agent_dag_gates: workspace.agent_dag_gates || [],
      agent_dag_artifacts: workspace.agent_dag_artifacts || [],
      agent_delegations: workspace.agent_delegations || [],
      conversation_actions: workspace.conversation_actions || [],
      task_guide: workspace.task_guide || [],
      workspace_change_set: workspace.workspace_change_set || null,
      workspace_change_sets: workspace.workspace_change_sets || [],
      workspace_files: workspace.workspace_files || [],
      workspace_sandbox_files: workspace.workspace_sandbox_files || [],
      pending_approvals: workspace.pending_approvals,
      pending_human_inputs: workspace.latest_run
        ? listHumanInputs("pending").filter((item) => item.run_id === workspace.latest_run?.run_id)
        : [],
      interventions: listSessionInterventions(sessionId),
      dag_patches: listSessionDagPatches(sessionId),
      supervision_alerts: workspace.supervision_alerts || [],
      autopilot: workspace.autopilot || null,
      ui_plan: workspace.ui_plan,
      workspace_binding: workspace.workspace_binding || null,
      task_workspace: workspace.task_workspace || null,
    };
  }

  function buildSessionWorkspaceStreamSignature(snapshot: ReturnType<typeof buildSessionWorkspaceStreamSnapshot>): string {
    if (!snapshot) return "missing";
    const recordStamp = (value: unknown): string => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return "-";
      const record = value as Record<string, unknown>;
      return [
        record.session_id, record.mission_id, record.run_id, record.dag_id, record.change_set_id, record.artifact_id,
        record.message_id, record.agent_run_id, record.child_session_id, record.latest_result_id,
        record.updated_at, record.created_at, record.status, record.revision, record.state_revision,
        record.version, record.sequence, record.latest_event_sequence,
      ].map((part) => String(part ?? "")).join("|");
    };
    const collectionStamp = (items: unknown): string => {
      if (!Array.isArray(items)) return "0";
      const digest = createHash("sha256");
      for (const item of items) digest.update(`${recordStamp(item)}\n`);
      return `${items.length}:${digest.digest("hex").slice(0, 16)}`;
    };
    const latestMessage = snapshot.messages.at(-1) || null;
    // Deliberately never stringify the Workspace snapshot. A stream poll can
    // include multi-megabyte files/change sets; only revisions that affect the
    // renderer participate in the invalidation version.
    return JSON.stringify({
      session: recordStamp(snapshot.session),
      mission: recordStamp(snapshot.mission),
      latest_run: recordStamp(snapshot.latest_run),
      selected_run_id: snapshot.selected_run_id || "",
      latest_message: recordStamp(latestMessage),
      messages: collectionStamp(snapshot.messages),
      workspace_state: recordStamp(snapshot.workspace_state),
      mission_projection: snapshot.mission_projection
        ? [
            snapshot.mission_projection.spec?.updatedAt || "",
            snapshot.mission_projection.spec?.activeRunId || "",
            snapshot.mission_projection.view.updatedLabel || "",
            snapshot.mission_projection.view.statusLabel || "",
          ].join("|")
        : "-",
      mission_snapshot: recordStamp(snapshot.mission_snapshot),
      mission_spec: recordStamp(snapshot.mission_spec),
      mission_view: recordStamp(snapshot.mission_view),
      workspace_change_set: recordStamp(snapshot.workspace_change_set),
      workspace_change_sets: collectionStamp(snapshot.workspace_change_sets),
      workspace_files: collectionStamp(snapshot.workspace_files),
      workspace_sandbox_files: collectionStamp(snapshot.workspace_sandbox_files),
      artifacts: collectionStamp(snapshot.artifacts),
      attachments: collectionStamp(snapshot.attachments),
      agent_dag: recordStamp(snapshot.agent_dag),
      agent_dag_partial_repair: snapshot.agent_dag_partial_repair,
      agent_dags: collectionStamp(snapshot.agent_dags),
      agent_dag_gates: collectionStamp(snapshot.agent_dag_gates),
      agent_delegations: collectionStamp(snapshot.agent_delegations),
      conversation_actions: collectionStamp(snapshot.conversation_actions),
      task_guide: collectionStamp(snapshot.task_guide),
      approvals: collectionStamp(snapshot.pending_approvals),
      human_inputs: collectionStamp(snapshot.pending_human_inputs),
      interventions: collectionStamp(snapshot.interventions),
      dag_patches: collectionStamp(snapshot.dag_patches),
      supervision: collectionStamp(snapshot.supervision_alerts),
      autopilot: recordStamp(snapshot.autopilot),
      ui_plan: recordStamp(snapshot.ui_plan),
      workspace_binding: recordStamp(snapshot.workspace_binding),
      task_workspace: recordStamp(snapshot.task_workspace),
    });
  }

  return { invalidateSessionWorkspace, buildCachedSessionWorkspaceDetailResponse, buildSessionWorkspaceStreamSnapshot, buildSessionWorkspaceStreamSignature };
}
