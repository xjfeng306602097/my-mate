import { reencryptMemoryPayload } from "../../memory-encryption.js";
import type {
  CoreMemorySnapshot, MemoryCandidateRecord, MemoryCollection, MemoryConflictRecord,
  MemoryExternalSource, MemoryOnboardingRecord, MemoryOverlayRecord, MemoryRecord,
  MemoryRecommendationFeedback, MemorySettings, MemoryShareGrant, MemorySyncRun, TurnMemoryContextSnapshot,
} from "../../types.js";
import {
  listAllPrimaryCoreMemorySnapshots, listAllPrimaryMemoryOverlays, listAllPrimaryTurnMemoryContexts,
  listPrimaryMemories, listPrimaryMemoryCandidates, listPrimaryMemoryCollections,
  listPrimaryMemoryConflicts, listPrimaryMemoryExternalSources, listPrimaryMemoryFeedback,
  listPrimaryMemoryShares, listPrimaryMemorySyncRuns, readPrimaryMemory, readPrimaryMemoryOnboarding,
  readPrimaryMemorySettings, withMemoryRelationalPrimary, writePrimaryCoreMemorySnapshot,
  writePrimaryExternalBinding, writePrimaryMemory, writePrimaryMemoryCandidate,
  writePrimaryMemoryCollection, writePrimaryMemoryConflict, writePrimaryMemoryExternalSource,
  writePrimaryMemoryFeedback, writePrimaryMemoryOnboarding, writePrimaryMemoryOverlay,
  writePrimaryMemorySettings, writePrimaryMemoryShare, writePrimaryMemorySyncRun, writePrimaryTurnMemoryContext,
} from "./primary-store.js";

export interface MemoryBackupRecord {
  type: "memory" | "candidate" | "snapshot" | "context" | "overlay" | "feedback" | "onboarding" | "settings" | "collection" | "share" | "conflict" | "external_source" | "external_binding" | "sync_run";
  value: unknown;
}

export function reencryptPrimaryMemoryRecords(workspaceId: string): number {
  return withMemoryRelationalPrimary((database) => database.transaction(() => {
    let rewritten = 0;
    for (const [table, id, kind] of [
      ["memories", "memory_id", "memory"], ["memory_versions", "memory_id", "memory"],
      ["memory_candidates", "candidate_id", "candidate"], ["memory_snapshots", "snapshot_id", "snapshot"],
      ["memory_turn_contexts", "context_id", "turn-context"], ["memory_overlays", "overlay_id", "overlay"],
      ["memory_onboardings", "principal_id", "onboarding"],
    ] as const) {
      const records = database.prepare(`SELECT rowid AS row_id, ${id} AS record_id, encrypted_payload_json FROM ${table} WHERE workspace_id=? AND encrypted_payload_json IS NOT NULL`).all(workspaceId) as Array<{ row_id: number; record_id: string; encrypted_payload_json: string }>;
      for (const record of records) {
        const recordId = kind === "onboarding" ? `${record.record_id}:${workspaceId}` : record.record_id;
        const payload = reencryptMemoryPayload(kind, workspaceId, recordId, JSON.parse(record.encrypted_payload_json));
        database.prepare(`UPDATE ${table} SET encrypted_payload_json=? WHERE rowid=?`).run(JSON.stringify(payload), record.row_id);
        rewritten += 1;
      }
    }
    return rewritten;
  })) ?? 0;
}

export function primaryMemoryBackupRecords(workspaceId: string): MemoryBackupRecord[] | undefined {
  return withMemoryRelationalPrimary((database) => database.transaction(() => {
    const records: MemoryBackupRecord[] = [];
    const append = (type: MemoryBackupRecord["type"], values: readonly unknown[]) => {
      for (const value of values) if (value) records.push({ type, value });
    };
    const memories = listPrimaryMemories(workspaceId, { status: "all" })!;
    const count = database.prepare("SELECT count(*) AS count FROM memories WHERE workspace_id=?").get(workspaceId) as { count: number };
    if (memories.length !== count.count) throw new Error("MEMORY_BACKUP_UNREADABLE_RECORD");
    append("memory", memories);
    append("candidate", listPrimaryMemoryCandidates(workspaceId, "all")!);
    append("snapshot", listAllPrimaryCoreMemorySnapshots(workspaceId)!);
    append("context", listAllPrimaryTurnMemoryContexts(workspaceId)!);
    append("overlay", listAllPrimaryMemoryOverlays(workspaceId)!);
    append("feedback", listPrimaryMemoryFeedback(workspaceId)!);
    append("onboarding", database.prepare("SELECT principal_id FROM memory_onboardings WHERE workspace_id=?").all(workspaceId).map((row) => readPrimaryMemoryOnboarding(workspaceId, String((row as { principal_id: string }).principal_id))));
    append("settings", [readPrimaryMemorySettings(workspaceId)]);
    append("collection", listPrimaryMemoryCollections(workspaceId)!.filter((value) => value.owner_workspace_id === workspaceId));
    append("share", listPrimaryMemoryShares(workspaceId)!.filter((value) => value.source_workspace_id === workspaceId));
    append("conflict", listPrimaryMemoryConflicts(workspaceId)!);
    append("external_source", listPrimaryMemoryExternalSources(workspaceId)!);
    append("external_binding", database.prepare("SELECT * FROM memory_external_bindings WHERE workspace_id=?").all(workspaceId));
    append("sync_run", listPrimaryMemorySyncRuns(workspaceId)!);
    return records;
  }));
}

export function restorePrimaryMemoryBackup(records: readonly MemoryBackupRecord[], workspaceId: string): boolean {
  return withMemoryRelationalPrimary((database) => database.transaction(() => {
    // Backups may reference another record later in the same archive.
    database.exec("PRAGMA defer_foreign_keys = ON");
    for (const record of records) {
      const value = record.value as Record<string, unknown>;
      const owner = record.type === "collection" ? value.owner_workspace_id : record.type === "share" ? value.source_workspace_id : value.workspace_id;
      if (owner !== workspaceId) throw new Error("MEMORY_BACKUP_WORKSPACE_MISMATCH");
      switch (record.type) {
        case "memory": writePrimaryMemory(record.value as MemoryRecord); break;
        case "candidate": writePrimaryMemoryCandidate(record.value as MemoryCandidateRecord); break;
        case "snapshot": writePrimaryCoreMemorySnapshot(record.value as CoreMemorySnapshot); break;
        case "context": writePrimaryTurnMemoryContext(record.value as TurnMemoryContextSnapshot); break;
        case "overlay": writePrimaryMemoryOverlay(record.value as MemoryOverlayRecord); break;
        case "feedback": writePrimaryMemoryFeedback(record.value as MemoryRecommendationFeedback); break;
        case "onboarding": writePrimaryMemoryOnboarding(record.value as MemoryOnboardingRecord); break;
        case "settings": writePrimaryMemorySettings(record.value as MemorySettings); break;
        case "collection": writePrimaryMemoryCollection(record.value as MemoryCollection); break;
        case "share": writePrimaryMemoryShare(record.value as MemoryShareGrant); break;
        case "conflict": writePrimaryMemoryConflict(record.value as MemoryConflictRecord); break;
        case "external_source": writePrimaryMemoryExternalSource(record.value as MemoryExternalSource); break;
        case "external_binding": writePrimaryExternalBinding(value); break;
        case "sync_run": writePrimaryMemorySyncRun(record.value as MemorySyncRun); break;
        default: throw new Error("MEMORY_BACKUP_RECORD_TYPE_INVALID");
      }
    }
    for (const record of records) {
      if (record.type !== "memory") continue;
      const expected = record.value as MemoryRecord;
      const restored = readPrimaryMemory(expected.memory_id, workspaceId);
      if (!restored || restored.version !== expected.version || restored.content !== expected.content) throw new Error("MEMORY_BACKUP_RESTORE_VERIFICATION_FAILED");
    }
    return true;
  })) === true;
}

export function prunePrimaryMemoryRetention(workspaceId: string, contextCutoff: string, feedbackCutoff: string): { contexts: number; feedback: number } | undefined {
  return withMemoryRelationalPrimary((database) => database.transaction(() => {
    const contexts = database.prepare("SELECT context_id FROM memory_turn_contexts WHERE workspace_id=? AND created_at<=?").all(workspaceId, contextCutoff) as Array<{ context_id: string }>;
    for (const { context_id: id } of contexts) {
      database.prepare("DELETE FROM memory_turn_context_items WHERE context_id=?").run(id);
      database.prepare("DELETE FROM memory_turn_contexts WHERE context_id=?").run(id);
    }
    database.prepare("DELETE FROM memory_feedback WHERE workspace_id=? AND created_at<=?").run(workspaceId, feedbackCutoff);
    const { count } = database.prepare("SELECT changes() AS count").get() as { count: number };
    return { contexts: contexts.length, feedback: count };
  }));
}

export function prunePrimaryResolvedMemoryCandidates(workspaceId: string, cutoff: string): number | undefined {
  return withMemoryRelationalPrimary((database) => database.transaction(() => {
    const candidates = database.prepare("SELECT candidate_id FROM memory_candidates WHERE workspace_id=? AND status<>'pending' AND resolved_at<=?").all(workspaceId, cutoff) as Array<{ candidate_id: string }>;
    for (const { candidate_id: id } of candidates) {
      database.prepare("DELETE FROM memory_review_candidates WHERE candidate_id=?").run(id);
      database.prepare("DELETE FROM memory_candidates WHERE candidate_id=?").run(id);
    }
    return candidates.length;
  }));
}
