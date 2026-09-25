import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DATA_DIR, MEMORIES_DIR, MEMORY_CANDIDATES_DIR, MEMORY_COLLECTIONS_DIR, MEMORY_CONFLICTS_DIR, MEMORY_EXTERNAL_SOURCES_DIR, MEMORY_FEEDBACK_DIR, MEMORY_ONBOARDING_DIR, MEMORY_OVERLAYS_DIR, MEMORY_SETTINGS_DIR, MEMORY_SNAPSHOTS_DIR, MEMORY_TIER_STATE_DIR, MEMORY_TURN_CONTEXTS_DIR, overrideDataDir } from "../src/config.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { createMemory, createMemoryCandidate, getMemory, getMemoryCandidate, listMemories, listMemoryCandidates, updateMemory } from "../src/memory-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isMemoryRelationalPrimaryAdapterActive } from "../src/relational/memory/primary-store.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { ensureCoreMemorySnapshot, getCoreMemorySnapshot } from "../src/memory-snapshot-store.js";
import { createMemoryOverlay, createRecommendationFeedback, freezeTurnMemoryContext, getTurnMemoryContext, listMemoryOverlays, listRecommendationFeedback } from "../src/memory-activation-store.js";
import { createMemoryCollection, createMemoryConflict, getMemoryCollection, getMemoryConflict } from "../src/memory-sharing-store.js";
import { createMemoryExternalSource, getMemoryExternalSource } from "../src/memory-external-sync.js";
import type { SessionRecord } from "../src/types.js";
import { getMemorySettings, updateMemorySettings } from "../src/memory-settings-store.js";
import { getMemoryOnboarding, previewMemoryOnboarding, startMemoryOnboarding } from "../src/memory-onboarding-store.js";
import { getMemoryObservability, recordMemoryBackgroundReview } from "../src/memory-observability.js";
import { getMemoryTierState, recordMemoryAccesses } from "../src/memory-tier-store.js";
import { hardPurgeMemory } from "../src/memory-operations.js";
import { listSessionMemoryReviewFunnels } from "../src/memory-background-review.js";
import { writePrimaryMemoryReview } from "../src/relational/memory/primary-store.js";

function restore(value: string | undefined, key: string): void { if (value === undefined) delete process.env[key]; else process.env[key] = value; }

test("memory relational-primary preserves canonical/version/candidate data without JSON mirrors", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-memory-primary-"));
  const previousBackend = getJsonStorageBackend(); const previousDataDir = DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH; const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND; const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root; process.env.MY_MATE_SQLITE_PATH = databasePath; process.env.MY_MATE_STORAGE_BACKEND = "sqlite"; process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root); setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    const records = runWithSystemWorkspaceContext("default", () => ({
      memory: createMemory({ content: "Prefer concise engineering summaries", kind: "preference", scope_kind: "workspace", tags: ["style"] }),
      privateMemory: createMemory({ content: "Private product strategy", kind: "fact", scope_kind: "workspace", sensitivity: "private", tags: ["private"] }),
      candidate: createMemoryCandidate({ operation: "create", proposed_memory: { content: "Use deterministic migrations", kind: "convention", scope_kind: "workspace" }, rationale: "Project convention" }),
    }));
    const cutover = runRelationalCutover({ databasePath, dataDir: root, domains: ["memory"], targetPhase: "relational_primary", updatedBy: "memory-primary-e2e", runtimeCapabilities: { memory: { reader: true, writer: true, isActive: ({ database }) => isMemoryRelationalPrimaryAdapterActive({ database }), evidence: "memory canonical and candidate production stores" } } });
    assert.equal(cutover.domains[0]?.phase, "relational_primary");
    const database = openRelationalDatabase(databasePath);
    try {
      const privateRow = database.prepare("SELECT content,tags_json,encrypted_payload_json FROM memories WHERE memory_id=?").get(records.privateMemory.memory_id) as Record<string, unknown>;
      assert.equal(privateRow.content, "[encrypted]");
      assert.equal(privateRow.tags_json, "[]");
      assert.equal(String(privateRow.encrypted_payload_json).includes(records.privateMemory.content), false);
    } finally { database.close(); }
    const storage = getJsonStorageBackend();
    storage.removeJson(path.join(MEMORIES_DIR, "default", `${encodeURIComponent(records.memory.memory_id)}.json`));
    storage.removeJson(path.join(MEMORIES_DIR, "default", `${encodeURIComponent(records.privateMemory.memory_id)}.json`));
    storage.removeJson(path.join(MEMORY_CANDIDATES_DIR, "default", `${encodeURIComponent(records.candidate.candidate_id)}.json`));
    runWithSystemWorkspaceContext("default", () => {
      assert.equal(getMemory(records.memory.memory_id)?.content, records.memory.content);
      assert.equal(getMemory(records.privateMemory.memory_id)?.content, records.privateMemory.content);
      assert.equal(listMemories().some((item) => item.memory_id === records.memory.memory_id), true);
      assert.equal(getMemoryCandidate(records.candidate.candidate_id)?.rationale, records.candidate.rationale);
      assert.equal(listMemoryCandidates().some((item) => item.candidate_id === records.candidate.candidate_id), true);
      const updated = updateMemory(records.memory.memory_id, { content: "Prefer concise, evidence-backed engineering summaries" });
      assert.equal(updated?.version, 2);
      assert.equal(getMemory(records.memory.memory_id)?.content, updated?.content);
      assert.equal(storage.exists(path.join(MEMORIES_DIR, "default", `${encodeURIComponent(records.memory.memory_id)}.json`)), true);
    });
    const legacyKeyDatabase = openRelationalDatabase(databasePath);
    try {
      const row = legacyKeyDatabase.prepare("SELECT encrypted_payload_json FROM memories WHERE memory_id=?").get(records.privateMemory.memory_id) as { encrypted_payload_json: string };
      const payload = JSON.parse(row.encrypted_payload_json) as Record<string, unknown>;
      payload.key_id = "memkey_retired_historical_fixture";
      legacyKeyDatabase.prepare("UPDATE memories SET encrypted_payload_json=? WHERE memory_id=?")
        .run(JSON.stringify(payload), records.privateMemory.memory_id);
    } finally { legacyKeyDatabase.close(); }
    runWithSystemWorkspaceContext("default", () => {
      assert.equal(getMemory(records.privateMemory.memory_id), null);
      assert.equal(listMemories().some((item) => item.memory_id === records.privateMemory.memory_id), false);
      assert.equal(listMemories().some((item) => item.memory_id === records.memory.memory_id), true);
      const currentPrivate = createMemory({ content: "Current private memory remains readable", kind: "fact", scope_kind: "workspace", sensitivity: "private" });
      assert.equal(getMemory(currentPrivate.memory_id)?.content, currentPrivate.content);
      const tamperedDatabase = openRelationalDatabase(databasePath);
      try {
        const row = tamperedDatabase.prepare("SELECT encrypted_payload_json FROM memories WHERE memory_id=?").get(currentPrivate.memory_id) as { encrypted_payload_json: string };
        const payload = JSON.parse(row.encrypted_payload_json) as Record<string, unknown>;
        payload.auth_tag = Buffer.alloc(16).toString("base64");
        tamperedDatabase.prepare("UPDATE memories SET encrypted_payload_json=? WHERE memory_id=?")
          .run(JSON.stringify(payload), currentPrivate.memory_id);
      } finally { tamperedDatabase.close(); }
      assert.throws(() => getMemory(currentPrivate.memory_id));
      assert.throws(() => listMemories());
    });
  } finally {
    setJsonStorageBackend(previousBackend); restore(previousSqlitePath, "MY_MATE_SQLITE_PATH"); restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND"); restore(previousHelperRuntime, "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME"); overrideDataDir(previousDataDir); fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory relational-primary serves activation, sharing, conflict, and external source records without JSON mirrors", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-memory-primary-aux-"));
  const previousBackend = getJsonStorageBackend(); const previousDataDir = DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH; const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND; const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root; process.env.MY_MATE_SQLITE_PATH = databasePath; process.env.MY_MATE_STORAGE_BACKEND = "sqlite"; process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root); setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    const session = { session_id: "sess-memory-primary", workspace_id: "default", created_by: "user-primary" } as SessionRecord;
    const records = runWithSystemWorkspaceContext("default", () => {
      const memory = createMemory({ content: "Remember the primary database test", kind: "fact", scope_kind: "workspace" });
      const snapshot = ensureCoreMemorySnapshot(session);
      const overlay = createMemoryOverlay({ session, memoryId: memory.memory_id, mode: "next_turn" });
      const context = freezeTurnMemoryContext({ session, sourceUserMessageId: "msg-primary", providerConnectionId: null, model: null, coreEntries: [], automaticEntries: [], prompt: "test" }).snapshot;
      const feedback = createRecommendationFeedback({ session, recommendationId: "rec-primary", memoryId: memory.memory_id, memoryVersion: memory.version, action: "use_next_turn" });
      const collection = createMemoryCollection({ name: "Primary collection", kind: "team", member_workspace_ids: [] });
      const conflict = createMemoryConflict({ workspaceId: "default", kind: "external_update", targetMemoryId: memory.memory_id, baseMemoryVersion: memory.version, currentContent: memory.content, proposedContent: "Changed externally", proposedKind: memory.kind });
      const source = createMemoryExternalSource({ name: "Push source", provider: "push" });
      return { memory, snapshot, overlay, context, feedback, collection, conflict, source };
    });
    const cutover = runRelationalCutover({ databasePath, dataDir: root, domains: ["memory"], targetPhase: "relational_primary", updatedBy: "memory-aux-e2e", runtimeCapabilities: { memory: { reader: true, writer: true, isActive: ({ database }) => isMemoryRelationalPrimaryAdapterActive({ database }), evidence: "memory auxiliary production stores" } } });
    assert.equal(cutover.domains[0]?.phase, "relational_primary");
    runWithSystemWorkspaceContext("default", () => {
      updateMemorySettings({ automatic_recall: { max_results: 7 } });
      writePrimaryMemoryReview({
        schema_version: 1,
        workspace_id: "default",
        session_id: session.session_id,
        message_digest: "primary-review-without-mirror",
        status: "completed",
        reviewed_message_ids: ["msg-primary"],
        candidate_ids: [],
        committed_memory_ids: [records.memory.memory_id],
        extractor: "deterministic",
        provider_connection_id: null,
        proposed_operations: { create: 1, update: 0, supersede: 0, delete: 0 },
        reason: null,
        reviewed_at: "2026-09-15T00:00:00.000Z",
        trigger: "conversation_turn",
        trigger_id: "msg-primary",
      });
      assert.equal(listSessionMemoryReviewFunnels(session.session_id, "default")[0]?.review.message_digest, "primary-review-without-mirror");
      startMemoryOnboarding();
      previewMemoryOnboarding({ entries: [{ content: "Private onboarding fact", kind: "fact", scope_kind: "user", sensitivity: "private" }] });
      recordMemoryBackgroundReview(2, 1);
      recordMemoryAccesses([records.memory]);
    });
    const stateDatabase = openRelationalDatabase(databasePath);
    try {
      const onboarding = stateDatabase.prepare("SELECT draft_entries_json,encrypted_payload_json FROM memory_onboardings WHERE workspace_id='default'").get() as Record<string, unknown>;
      assert.equal(onboarding.draft_entries_json, null);
      assert.equal(String(onboarding.encrypted_payload_json).includes("Private onboarding fact"), false);
    } finally { stateDatabase.close(); }
    const storage = getJsonStorageBackend();
    for (const file of [
      path.join(MEMORIES_DIR, "default", `${records.memory.memory_id}.json`), path.join(MEMORY_SNAPSHOTS_DIR, "default", `${session.session_id}.json`),
      path.join(MEMORY_OVERLAYS_DIR, "default", session.session_id, `${records.overlay.overlay_id}.json`), path.join(MEMORY_TURN_CONTEXTS_DIR, "default", session.session_id, `${records.context.context_id}.json`),
      path.join(MEMORY_FEEDBACK_DIR, "default", session.session_id, `${records.feedback.feedback_id}.json`), path.join(MEMORY_COLLECTIONS_DIR, `${records.collection.collection_id}.json`),
      path.join(MEMORY_CONFLICTS_DIR, "default", `${records.conflict.conflict_id}.json`), path.join(MEMORY_EXTERNAL_SOURCES_DIR, "default", `${records.source.source_id}.json`),
      path.join(MEMORY_SETTINGS_DIR, "default.json"), path.join(MEMORY_ONBOARDING_DIR, "default", "development-user.json"), path.join(MEMORY_TIER_STATE_DIR, "default", `${records.memory.memory_id}.json`),
    ]) storage.removeJson(file);
    runWithSystemWorkspaceContext("default", () => {
      assert.equal(getCoreMemorySnapshot(session.session_id)?.snapshot_id, records.snapshot.snapshot_id);
      assert.equal(listMemoryOverlays(session.session_id).some((item) => item.overlay_id === records.overlay.overlay_id), true);
      assert.equal(getTurnMemoryContext(session.session_id, records.context.context_id)?.context_id, records.context.context_id);
      assert.equal(listRecommendationFeedback(session.session_id).some((item) => item.feedback_id === records.feedback.feedback_id), true);
      assert.equal(getMemoryCollection(records.collection.collection_id)?.name, records.collection.name);
      assert.equal(getMemoryConflict(records.conflict.conflict_id)?.conflict_id, records.conflict.conflict_id);
      assert.equal(getMemoryExternalSource(records.source.source_id)?.source_id, records.source.source_id);
      assert.equal(getMemorySettings().automatic_recall.max_results, 7);
      assert.equal(getMemoryOnboarding().draft_entries[0]?.content, "Private onboarding fact");
      assert.equal(getMemoryObservability().background_reviews, 1);
      assert.equal(getMemoryTierState(records.memory).access_count, 1);
      const purged = hardPurgeMemory(records.memory.memory_id);
      assert.equal(purged.removed_by_type.memory, 1);
      assert.equal(getMemory(records.memory.memory_id), null);
    });
    const purgedDatabase = openRelationalDatabase(databasePath);
    try {
      assert.equal((purgedDatabase.prepare("SELECT count(*) AS count FROM memories WHERE memory_id=?").get(records.memory.memory_id) as { count: number }).count, 0);
      assert.equal((purgedDatabase.prepare("SELECT count(*) AS count FROM memory_tier_states WHERE memory_id=?").get(records.memory.memory_id) as { count: number }).count, 0);
      assert.equal((purgedDatabase.prepare("SELECT count(*) AS count FROM memory_lifecycle_events WHERE memory_id=? AND event_type='memory_purged'").get(records.memory.memory_id) as { count: number }).count, 1);
    } finally { purgedDatabase.close(); }
  } finally {
    setJsonStorageBackend(previousBackend); restore(previousSqlitePath, "MY_MATE_SQLITE_PATH"); restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND"); restore(previousHelperRuntime, "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME"); overrideDataDir(previousDataDir); fs.rmSync(root, { recursive: true, force: true });
  }
});
