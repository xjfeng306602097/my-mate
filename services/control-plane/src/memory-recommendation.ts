import { memoryPrincipalId, ownsUserMemory } from "./memory-identity.js";
import {
  listMemoryOverlays,
  listRecommendationFeedback,
  listTurnMemoryContexts,
  recommendationDigest,
} from "./memory-activation-store.js";
import { getMemorySettings } from "./memory-settings-store.js";
import { activeCoreMemoryEntries, getCoreMemorySnapshot } from "./memory-snapshot-store.js";
import { listMemories } from "./memory-store.js";
import { listSharedMemoryViews } from "./memory-sharing-store.js";
import { listSessionMessages } from "./session-message-store.js";
import { getTaskWorkspace } from "./task-workspace-store.js";
import type {
  MemoryRecommendation,
  MemoryRecord,
  SessionMessageRecord,
  SessionRecord,
} from "./types.js";
import { resolveBoundSessionAgentId } from "./session-agent-id.js";
import { memoryRecallQuery, memoryRelevanceScorer, usableMemory } from "./memory-content-policy.js";

const MAX_RECOMMENDATIONS = 8;
const MIN_RELEVANCE_SCORE = 0.12;

function messageText(message: SessionMessageRecord): string {
  for (const key of ["text", "narrative_reply", "turn_summary", "summary"]) {
    const value = message.content?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function visibleToSession(memory: MemoryRecord, session: SessionRecord, principalId: string): boolean {
  const workspaceId = session.workspace_id || "default";
  if (memory.workspace_id !== workspaceId || memory.sensitivity === "restricted") return false;
  if (memory.scope_kind === "workspace") return memory.scope_id === workspaceId;
  if (memory.scope_kind === "user") return ownsUserMemory(memory.scope_id, principalId);
  if (memory.scope_kind === "project") return memory.scope_id === getTaskWorkspace(session.session_id)?.project_id;
  return getMemorySettings(workspaceId).scope_policy.agent_memory_enabled && memory.scope_id === resolveBoundSessionAgentId(session);
}

function summary(memory: MemoryRecord): string {
  return memory.content.length > 180 ? `${memory.content.slice(0, 177).trimEnd()}...` : memory.content;
}

function reason(memory: MemoryRecord, score: number, alreadyInSnapshot: boolean): string {
  const location = `${memory.scope_kind} ${memory.kind}`;
  const state = alreadyInSnapshot
    ? "is already available in this Task's frozen Core Memory snapshot"
    : "was not included in this Task's frozen Core Memory snapshot";
  return `This ${location} matches the current goal or latest request (relevance ${score.toFixed(2)}) and ${state}.`;
}

export function listSessionMemoryRecommendations(
  session: SessionRecord,
  options: { limit?: number; now?: string } = {},
): MemoryRecommendation[] {
  const workspaceId = session.workspace_id || "default";
  if (!getMemorySettings(workspaceId).enabled) return [];
  const principalId = memoryPrincipalId(session)!;
  const messages = listSessionMessages(session.session_id);
  const queryText = memoryRecallQuery(messages, session.current_goal || session.title, messageText);
  if (!queryText) return [];
  const scoreContent = memoryRelevanceScorer(queryText);

  const timestamp = options.now || new Date().toISOString();
  const snapshot = getCoreMemorySnapshot(session.session_id, workspaceId);
  const snapshotVersions = Object.fromEntries((snapshot ? activeCoreMemoryEntries(snapshot) : []).map((entry) => [entry.memory_id, entry.memory_version]));
  const limit = Math.min(MAX_RECOMMENDATIONS, Math.max(1, Math.floor(options.limit || 5)));
  const feedback = listRecommendationFeedback(session.session_id, workspaceId);
  const overlays = listMemoryOverlays(session.session_id, workspaceId);
  const contexts = listTurnMemoryContexts(session.session_id, workspaceId);

  return [
    ...listMemories({ status: "active", limit: 500 }),
    ...listSharedMemoryViews(workspaceId).map((item) => item.projected_memory),
  ]
    .filter((memory) => usableMemory(memory, timestamp))
    .filter((memory) => visibleToSession(memory, session, principalId))
    .filter((memory) => !feedback.some((item) =>
      item.memory_id === memory.memory_id &&
      item.memory_version === memory.version &&
      (item.action === "dismiss_for_session" || item.action === "not_relevant"),
    ))
    .map((memory) => {
      const overlap = scoreContent(memory.content);
      const base = overlap ? Number(Math.min(1, overlap * 0.72 + memory.importance * 0.18 + memory.confidence * 0.1).toFixed(4)) : 0;
      const matching = feedback.filter((item) => item.memory_id === memory.memory_id && item.memory_version === memory.version);
      const boost = Math.min(0.08, matching.filter((item) => item.action === "use_next_turn" || item.action === "keep_for_session").length * 0.02);
      return { memory, score: Number(Math.max(0, Math.min(1, base + boost)).toFixed(4)) };
    })
    .filter(({ score }) => score >= MIN_RELEVANCE_SCORE)
    .sort((left, right) => right.score - left.score || right.memory.updated_at.localeCompare(left.memory.updated_at))
    .slice(0, limit)
    .map(({ memory, score }) => {
      const snapshotVersion = snapshotVersions[memory.memory_id] || null;
      const alreadyInSnapshot = snapshotVersion === memory.version;
      const recommendationId = recommendationDigest(session.session_id, memory.memory_id, memory.version, queryText);
      const overlay = overlays.find((item) =>
        item.memory_id === memory.memory_id && item.memory_version === memory.version &&
        (item.status === "queued" || item.status === "active"),
      );
      const appliedContext = contexts.find((context) => context.entries.some((entry) =>
        entry.memory_id === memory.memory_id && entry.memory_version === memory.version,
      ));
      const applicationState: MemoryRecommendation["application_state"] = overlay
        ? overlay.mode === "next_turn" ? "queued" : "kept"
        : appliedContext || alreadyInSnapshot ? "applied" : "available";
      return {
        schema_version: 1,
        session_id: session.session_id,
        memory_id: memory.memory_id,
        memory_version: memory.version,
        scope_kind: memory.scope_kind,
        scope_id: memory.scope_id,
        kind: memory.kind,
        sensitivity: memory.sensitivity as MemoryRecommendation["sensitivity"],
        title: `${memory.kind[0].toUpperCase()}${memory.kind.slice(1)} memory`,
        summary: summary(memory),
        reason: reason(memory, score, alreadyInSnapshot),
        score,
        already_in_snapshot: alreadyInSnapshot,
        applied_automatically: Boolean(appliedContext) || alreadyInSnapshot,
        snapshot_version: snapshotVersion,
        updated_at: memory.updated_at,
        recommendation_id: recommendationId,
        application_state: applicationState,
        last_applied_context_id: appliedContext?.context_id || null,
        available_actions: [
          "use_next_turn",
          "keep_for_session",
          "dismiss_for_session",
          "not_relevant",
          ...(memory.source.provider_id === "memory-sharing" ? [] : ["edit_requested", "forget_requested"] as const),
        ],
      };
    });
}

export function isRecommendationNewerThanSnapshot(
  recommendation: MemoryRecommendation,
  snapshotCreatedAt: string | null,
): boolean {
  if (recommendation.snapshot_version !== null) {
    return recommendation.memory_version > recommendation.snapshot_version;
  }
  // Not frozen into the snapshot at all. A memory written in the same
  // millisecond the snapshot was taken is still not part of it, so the
  // comparison is inclusive (timestamps are millisecond ISO strings).
  return Boolean(snapshotCreatedAt && recommendation.updated_at >= snapshotCreatedAt);
}
