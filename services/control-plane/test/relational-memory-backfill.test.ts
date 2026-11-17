import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { backfillMemoryDomain, backfillMemoryPrimaryExtension, checkMemoryDomainParity } from "../src/data-migrations/domain-backfills/memory-backfill.js";
import { applyMemoryPrimaryExtensionSchema } from "../src/relational/memory/primary-extension-schema.js";
import { applyMemoryStateExtensionSchema } from "../src/relational/memory/state-extension-schema.js";

const ISO = "2026-08-18T08:00:00.000Z";
const digest = "b".repeat(64);

function db(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE json_records(path TEXT PRIMARY KEY, parent_path TEXT NOT NULL, name TEXT NOT NULL, json_text TEXT NOT NULL) STRICT");
  return database;
}
function put(database: DatabaseSync, path: string, value: unknown): void {
  const slash = path.lastIndexOf("/"); database.prepare("INSERT INTO json_records(path,parent_path,name,json_text) VALUES(?,?,?,?)").run(path, path.slice(0, slash), path.slice(slash + 1), JSON.stringify(value));
}
function seed(database: DatabaseSync): void {
  put(database, "memories/workspace-1/mem-1.json", {
    schema_version: 1, memory_id: "mem-1", workspace_id: "workspace-1", scope_kind: "workspace", scope_id: "workspace-1", kind: "fact", content: "The project uses SQLite.", confidence: 0.9, importance: 0.8, sensitivity: "normal", status: "active", tags: ["db"],
    source: { origin: "explicit_user", session_id: "sess-1", message_ids: ["msg-1"], action_id: null, provider_id: null, note: null }, valid_from: null, valid_until: null, expires_at: null, supersedes_memory_id: null, version: 1,
    created_by: "user-1", created_at: ISO, updated_by: "user-1", updated_at: ISO,
  });
  put(database, "memory-candidates/workspace-1/cand-1.json", {
    schema_version: 1, candidate_id: "cand-1", workspace_id: "workspace-1", operation: "update", target_memory_id: "mem-1", proposed_memory: { scope_kind: "workspace", scope_id: "workspace-1", kind: "fact", content: "The project uses SQLite WAL.", confidence: 0.8, importance: 0.7, sensitivity: "normal", tags: ["db"], source: { origin: "background_review", session_id: "sess-1", message_ids: ["msg-1"] }, valid_from: null, valid_until: null, expires_at: null, supersedes_memory_id: null },
    source: { origin: "background_review", session_id: "sess-1", message_ids: ["msg-1"], action_id: null, provider_id: null, note: null }, rationale: "Observed decision", risk: "medium", autonomy_mode: "review_first", status: "pending", proposed_by: "agent", proposed_at: ISO, resolved_by: null, resolved_at: null, resolution_note: null, committed_memory_id: null,
  });
  put(database, "memory-reviews/workspace-1/sess-1/review-1.json", { schema_version: 1, workspace_id: "workspace-1", session_id: "sess-1", message_digest: digest, status: "completed", reviewed_message_ids: ["msg-1"], candidate_ids: ["cand-1"], committed_memory_ids: ["mem-1"], extractor: "deterministic", provider_connection_id: null, proposed_operations: { create: 0, update: 1, supersede: 0, delete: 0 }, reason: null, reviewed_at: ISO, trigger: "conversation_turn", trigger_id: "msg-1" });
  put(database, "memory-snapshots/workspace-1/sess-1.json", { schema_version: 1, snapshot_id: "snap-1", session_id: "sess-1", workspace_id: "workspace-1", owner_principal_id: "user-1", entries: [{ memory_id: "mem-1", memory_version: 1, scope_kind: "workspace", scope_id: "workspace-1", kind: "fact", content: "The project uses SQLite.", confidence: 0.9, importance: 0.8, sensitivity: "normal", tags: ["db"], source: { origin: "explicit_user", message_ids: ["msg-1"] }, updated_at: ISO }], memory_versions: { "mem-1": 1 }, character_budget: 12000, estimated_token_budget: 3000, digest, created_at: ISO, project_binding: null, project_entries: [] });
  put(database, "memory-turn-contexts/workspace-1/sess-1/ctx-1.json", { schema_version: 1, context_id: "ctx-1", workspace_id: "workspace-1", session_id: "sess-1", source_user_message_id: "msg-1", provider_connection_id: null, model: "test", entries: [{ memory_id: "mem-1", memory_version: 1, source: "automatic_recall", scope_kind: "workspace", scope_id: "workspace-1", kind: "fact", sensitivity: "normal", content: "The project uses SQLite.", content_digest: digest }], character_count: 25, prompt_digest: digest, created_at: ISO });
  put(database, "memory-feedback/workspace-1/sess-1/fb-1.json", { schema_version: 1, feedback_id: "fb-1", recommendation_id: "rec-1", workspace_id: "workspace-1", session_id: "sess-1", memory_id: "mem-1", memory_version: 1, action: "use_next_turn", reason_code: "useful", actor_id: "user-1", created_at: ISO });
  put(database, "memory-tier-state/workspace-1/mem-1.json", { schema_version: 1, memory_id: "mem-1", workspace_id: "workspace-1", tier: "core", access_count: 3, consecutive_hits: 2, activation_score: 0.9, last_accessed_at: ISO, last_promoted_at: ISO, last_demoted_at: null, updated_at: ISO });
}

test("Memory backfill preserves canonical lineage and activation relationships", () => {
  const database = db(); seed(database);
  const first = backfillMemoryDomain(database);
  assert.equal(first.counts.memory.imported, 1);
  assert.equal(first.counts.candidate.imported, 1);
  assert.equal(first.counts.review.imported, 1);
  assert.equal(first.counts.snapshot.imported, 1);
  assert.equal(first.counts.context.imported, 1);
  assert.equal(first.counts.feedback.imported, 1);
  assert.equal(first.versions.imported, 1);
  assert.equal(first.sources.imported, 1);
  assert.equal(first.access.imported, 1);
  assert.equal(first.parity.ok, true);
  assert.equal((database.prepare("SELECT count(*) AS c FROM memory_review_candidates").get() as { c: number }).c, 1);
  assert.equal((database.prepare("SELECT memory_id,content,encrypted_payload_json FROM memory_versions").get() as { memory_id: string; content: string; encrypted_payload_json: string | null }).content, "The project uses SQLite.");
  const second = backfillMemoryDomain(database);
  assert.equal(second.counts.memory.skipped_existing, 1);
  assert.equal(second.counts.candidate.skipped_existing, 1);
  assert.equal(second.counts.review.skipped_existing, 1);
  assert.equal(second.access.skipped_existing, 1);
  database.close();
});

test("private memory stays opaque and relationship failures are quarantined", () => {
  const database = db();
  put(database, "memories/workspace-1/private.json", { schema_version: 1, memory_id: "private", workspace_id: "workspace-1", scope_kind: "user", scope_id: "user-1", kind: "fact", content: "[encrypted]", confidence: 1, importance: 0.5, sensitivity: "private", status: "active", tags: [], private_payload: { algorithm: "aes-256-gcm", ciphertext: "opaque", iv: "iv", auth_tag: "tag", updated_at: ISO }, source: { origin: "explicit_user", message_ids: [] }, valid_from: null, valid_until: null, expires_at: null, supersedes_memory_id: null, version: 1, created_by: "user-1", created_at: ISO, updated_by: "user-1", updated_at: ISO });
  put(database, "memory-feedback/workspace-1/sess-1/orphan.json", { feedback_id: "orphan", recommendation_id: "rec", workspace_id: "workspace-1", session_id: "sess-1", memory_id: "does-not-exist", memory_version: 1, action: "forget_requested", actor_id: "user-1", created_at: ISO });
  const report = backfillMemoryDomain(database);
  assert.equal(report.counts.memory.imported, 1);
  assert.equal(report.counts.feedback.quarantined, 1);
  const privateRow = database.prepare("SELECT content, tags_json, encrypted_payload_json FROM memories WHERE memory_id='private'").get() as { content: string; tags_json: string; encrypted_payload_json: string };
  assert.equal(privateRow.content, "[encrypted]");
  assert.equal(privateRow.tags_json, "[]");
  assert.match(privateRow.encrypted_payload_json, /ciphertext/);
  assert.ok(report.quarantine.some((item) => item.reason === "invalid_relationship"));
  database.close();
});

test("dry-run creates only schema and leaves canonical rows empty", () => {
  const database = db(); seed(database);
  const report = backfillMemoryDomain(database, { dryRun: true });
  assert.equal(report.dry_run, true);
  assert.equal(report.parity.ok, false);
  assert.equal((database.prepare("SELECT count(*) AS c FROM memories").get() as { c: number }).c, 0);
  assert.equal(checkMemoryDomainParity(database).ok, false);
  database.close();
});

test("settings backfill preserves capture generations as KV metadata", () => {
  const database = db();
  try {
    applyMemoryPrimaryExtensionSchema(database);
    applyMemoryStateExtensionSchema(database);
    put(database, "memory-settings/workspace-1.json", { schema_version: 1, workspace_id: "workspace-1", enabled: false, updated_by: "user-1", updated_at: ISO });
    put(database, "memory-settings/capture-generations/workspace-1.json", 3);
    const report = backfillMemoryPrimaryExtension(database);
    assert.equal(report.quarantined, 0);
    assert.equal(report.source_records, 1);
    assert.equal(report.imported, 1);
    assert.equal(report.parity_ok, true);
    const settings = database.prepare("SELECT settings_json FROM memory_settings WHERE workspace_id=?").get("workspace-1") as { settings_json: string };
    assert.equal(JSON.parse(settings.settings_json).enabled, false);
    const generation = database.prepare("SELECT json_text FROM json_records WHERE path=?").get("memory-settings/capture-generations/workspace-1.json") as { json_text: string };
    assert.equal(JSON.parse(generation.json_text), 3);
  } finally { database.close(); }
});
