import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DATA_DIR, MEMORIES_DIR, MEMORY_CANDIDATES_DIR, MEMORY_FEEDBACK_DIR, MEMORY_TURN_CONTEXTS_DIR, overrideDataDir } from "../src/config.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { createMemory, createMemoryCandidate, getMemory, getMemoryCandidate, listMemories, rejectMemoryCandidate, updateMemory } from "../src/memory-store.js";
import { createEncryptedMemoryBackup, hardPurgeMemory, restoreEncryptedMemoryBackup, rotateMemoryEncryptionKey, runMemoryRetention } from "../src/memory-operations.js";
import { createMemoryOverlay, createRecommendationFeedback, freezeTurnMemoryContext, listMemoryOverlays, listRecommendationFeedback, listTurnMemoryContexts } from "../src/memory-activation-store.js";
import { runMemoryMaintenance } from "../src/memory-lifecycle.js";
import { deserializeMemoryRecord, getMemoryKeyStatus } from "../src/memory-encryption.js";
import { isMemoryRelationalPrimaryAdapterActive, writePrimaryCoreMemorySnapshot } from "../src/relational/memory/primary-store.js";
import { ensureCoreMemorySnapshot, getCoreMemorySnapshot } from "../src/memory-snapshot-store.js";
import { getMemoryOnboarding, previewMemoryOnboarding, startMemoryOnboarding } from "../src/memory-onboarding-store.js";
import type { SessionRecord } from "../src/types.js";

async function withPrimary(operation: (databasePath: string) => void | Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-primary-operations-"));
  const previousDataDir = DATA_DIR;
  const previousBackend = getJsonStorageBackend();
  const envKeys = ["MY_MATE_DATA_DIR", "MY_MATE_SQLITE_PATH", "MY_MATE_STORAGE_BACKEND", "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME"];
  const previousEnv = envKeys.map((key) => process.env[key]);
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root;
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    getJsonStorageBackend().writeJson(path.join(root, "test-initialized.json"), {});
    runRelationalCutover({ databasePath, dataDir: root, domains: ["memory"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: { memory: { reader: true, writer: true, isActive: ({ database }) => isMemoryRelationalPrimaryAdapterActive({ database }), evidence: "memory operations regression" } } });
    await runWithSystemWorkspaceContext("default", () => operation(databasePath));
  } finally {
    setJsonStorageBackend(previousBackend);
    overrideDataDir(previousDataDir);
    envKeys.forEach((key, index) => { if (previousEnv[index] === undefined) delete process.env[key]; else process.env[key] = previousEnv[index]; });
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("relational private search and purge preserve unrelated ciphertext and historical versions without mirrors", () => withPrimary((databasePath) => {
  const target = createMemory({ kind: "fact", scope_kind: "workspace", content: "private purge target", sensitivity: "private" });
  const survivor = createMemory({ kind: "fact", scope_kind: "workspace", content: "Survivor PERSEUS", sensitivity: "private", tags: ["perseus-tag"] });
  const candidate = createMemoryCandidate({ operation: "create", proposed_memory: { kind: "fact", content: "Private candidate survives", sensitivity: "private" }, rationale: "test" });
  startMemoryOnboarding();
  previewMemoryOnboarding({ entries: [{ kind: "fact", scope_kind: "user", content: "Private draft survives", sensitivity: "private" }] });
  updateMemory(survivor.memory_id, { content: "Survivor PERSEUS revised" });
  assert.equal(listMemories({ query: "PERSEUS" }).some((item) => item.memory_id === survivor.memory_id), true);
  assert.equal(listMemories({ query: "perseus-tag" }).some((item) => item.memory_id === survivor.memory_id), true);
  const targetSession = { session_id: "purge-target", workspace_id: "default", created_by: "development-user" } as SessionRecord;
  const survivorSession = { ...targetSession, session_id: "purge-survivor" };
  for (const [session, memory] of [[targetSession, target], [survivorSession, survivor]] as const) {
    const snapshot = ensureCoreMemorySnapshot(session);
    writePrimaryCoreMemorySnapshot({ ...snapshot, entries: [{ memory_id: memory.memory_id, memory_version: memory.version, scope_kind: memory.scope_kind, scope_id: memory.scope_id, kind: memory.kind, content: memory.content, confidence: memory.confidence, importance: memory.importance, sensitivity: "private", tags: memory.tags, source: memory.source, updated_at: memory.updated_at }], project_entries: [] });
    createMemoryOverlay({ session, memoryId: memory.memory_id, mode: "session" });
    freezeTurnMemoryContext({ session, sourceUserMessageId: "source", providerConnectionId: null, model: null, coreEntries: [], automaticEntries: [], prompt: "test" });
  }
  getJsonStorageBackend().removeJson(path.join(MEMORIES_DIR, "default", `${survivor.memory_id}.json`));
  const result = hardPurgeMemory(target.memory_id);
  assert.equal(result.cryptographic_erasure, true);
  assert.equal(getMemory(target.memory_id), null);
  assert.equal(listMemoryOverlays(targetSession.session_id).length, 0);
  assert.equal(listTurnMemoryContexts(targetSession.session_id).length, 0);
  assert.equal(getCoreMemorySnapshot(targetSession.session_id), null);
  assert.equal(getMemory(survivor.memory_id)?.content, "Survivor PERSEUS revised");
  assert.equal(listMemoryOverlays(survivorSession.session_id).length, 1);
  assert.equal(listTurnMemoryContexts(survivorSession.session_id).length, 1);
  assert.equal(getCoreMemorySnapshot(survivorSession.session_id)?.entries[0]?.content, survivor.content);
  assert.equal(getMemoryCandidate(candidate.candidate_id)?.proposed_memory?.content, "Private candidate survives");
  assert.equal(getMemoryOnboarding().draft_entries[0]?.content, "Private draft survives");
  const database = openRelationalDatabase(databasePath);
  try {
    const versions = database.prepare("SELECT * FROM memory_versions WHERE memory_id=? ORDER BY version").all(survivor.memory_id) as Array<Record<string, unknown>>;
    assert.equal(versions.length, 2);
    assert.deepEqual(versions.map((value) => deserializeMemoryRecord({ ...survivor, private_payload: JSON.parse(String(value.encrypted_payload_json)) }).record.content), ["Survivor PERSEUS", "Survivor PERSEUS revised"]);
    assert.equal(versions.every((value) => JSON.parse(String(value.encrypted_payload_json)).key_id === getMemoryKeyStatus("default").active_key_id), true);
  } finally { database.close(); }
}));

test("failed relational rotation retains old keys and succeeds when retried", () => withPrimary((databasePath) => {
  const memory = createMemory({ kind: "fact", content: "Still readable after a failed rotation", sensitivity: "private" });
  const originalKey = getMemoryKeyStatus("default").active_key_id;
  const database = openRelationalDatabase(databasePath);
  try { database.exec("CREATE TRIGGER reject_rekey BEFORE UPDATE OF encrypted_payload_json ON memories BEGIN SELECT RAISE(ABORT, 'rotation test failure'); END;"); } finally { database.close(); }
  assert.throws(() => rotateMemoryEncryptionKey(), /rotation test failure/);
  assert.notEqual(getMemoryKeyStatus("default").active_key_id, originalKey);
  assert.equal(getMemoryKeyStatus("default").retained_key_count, 2);
  assert.equal(getMemory(memory.memory_id)?.content, memory.content);
  const retryDatabase = openRelationalDatabase(databasePath);
  try { retryDatabase.exec("DROP TRIGGER reject_rekey"); } finally { retryDatabase.close(); }
  rotateMemoryEncryptionKey();
  assert.equal(getMemoryKeyStatus("default").retained_key_count, 1);
  assert.equal(getMemory(memory.memory_id)?.content, memory.content);
}));

test("relational backup restores authoritative records and rolls back a failed restore", () => withPrimary((databasePath) => {
  const memory = createMemory({ kind: "fact", content: "Private backup without a mirror", sensitivity: "private" });
  const candidate = createMemoryCandidate({ operation: "update", target_memory_id: memory.memory_id, proposed_memory: { kind: "fact", content: "Backup candidate" }, rationale: "test" });
  const session = { session_id: "backup", workspace_id: "default", created_by: "development-user" } as SessionRecord;
  createMemoryOverlay({ session, memoryId: memory.memory_id, mode: "session" });
  freezeTurnMemoryContext({ session, sourceUserMessageId: "backup-source", providerConnectionId: null, model: null, coreEntries: [], automaticEntries: [], prompt: "test" });
  getJsonStorageBackend().removeJson(path.join(MEMORIES_DIR, "default", `${memory.memory_id}.json`));
  const backup = createEncryptedMemoryBackup({ passphrase: "synthetic test passphrase" });
  hardPurgeMemory(memory.memory_id);
  const database = openRelationalDatabase(databasePath);
  try { database.exec("CREATE TRIGGER reject_restore_candidate BEFORE INSERT ON memory_candidates BEGIN SELECT RAISE(ABORT, 'restore test failure'); END;"); } finally { database.close(); }
  assert.throws(() => restoreEncryptedMemoryBackup({ backupId: backup.backup_id, passphrase: "synthetic test passphrase" }));
  assert.equal(getMemory(memory.memory_id), null);
  assert.equal(getJsonStorageBackend().exists(path.join(MEMORIES_DIR, "default", `${memory.memory_id}.json`)), false);
  const retryDatabase = openRelationalDatabase(databasePath);
  try { retryDatabase.exec("DROP TRIGGER reject_restore_candidate"); } finally { retryDatabase.close(); }
  const restored = restoreEncryptedMemoryBackup({ backupId: backup.backup_id, passphrase: "synthetic test passphrase" });
  assert.ok(restored.restored_records >= 2);
  assert.equal(getMemory(memory.memory_id)?.content, memory.content);
  assert.equal(listMemoryOverlays(session.session_id)[0]?.entry.content, memory.content);
  assert.equal(listTurnMemoryContexts(session.session_id)[0]?.entries[0]?.content, memory.content);
  const restoredDatabase = openRelationalDatabase(databasePath);
  try { assert.ok(restoredDatabase.prepare("SELECT candidate_id FROM memory_candidates WHERE candidate_id=?").get(candidate.candidate_id)); } finally { restoredDatabase.close(); }
}));

test("relational retention and maintenance delete authoritative context, feedback and candidate rows without mirrors", () => withPrimary(async (databasePath) => {
  const session = { session_id: "retention", workspace_id: "default", created_by: "development-user" } as SessionRecord;
  const memory = createMemory({ kind: "fact", content: "Retention parent" });
  const feedback = createRecommendationFeedback({ session, recommendationId: "old-feedback", memoryId: memory.memory_id, memoryVersion: memory.version, action: "use_next_turn" });
  const candidate = createMemoryCandidate({ operation: "create", proposed_memory: { kind: "fact", content: "Old candidate" }, rationale: "test" });
  rejectMemoryCandidate(candidate.candidate_id);
  const context = freezeTurnMemoryContext({ session, sourceUserMessageId: "old", providerConnectionId: null, model: null, coreEntries: [], automaticEntries: [], prompt: "test" }).snapshot;
  const database = openRelationalDatabase(databasePath);
  try {
    database.prepare("UPDATE memory_turn_contexts SET created_at=? WHERE context_id=?").run("2000-01-01T00:00:00.000Z", context.context_id);
    database.prepare("UPDATE memory_feedback SET created_at=? WHERE feedback_id=?").run("2000-01-01T00:00:00.000Z", feedback.feedback_id);
    database.prepare("UPDATE memory_candidates SET resolved_at=? WHERE candidate_id=?").run("2000-01-01T00:00:00.000Z", candidate.candidate_id);
  } finally { database.close(); }
  getJsonStorageBackend().removeJson(path.join(MEMORY_TURN_CONTEXTS_DIR, "default", session.session_id, `${context.context_id}.json`));
  getJsonStorageBackend().removeJson(path.join(MEMORY_FEEDBACK_DIR, "default", session.session_id, `${feedback.feedback_id}.json`));
  getJsonStorageBackend().removeJson(path.join(MEMORY_CANDIDATES_DIR, "default", `${candidate.candidate_id}.json`));
  const retention = runMemoryRetention();
  assert.equal(retention.pruned_contexts, 1);
  assert.equal(retention.pruned_feedback, 1);
  assert.equal(listTurnMemoryContexts(session.session_id).length, 0);
  assert.equal(listRecommendationFeedback(session.session_id).length, 0);
  assert.equal((await runMemoryMaintenance()).pruned_candidates, 1);
  assert.equal(getMemoryCandidate(candidate.candidate_id), null);
}));
