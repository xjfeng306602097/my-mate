/** Isolated Phase-3 Memory schema. It is not registered with the core migration runner yet. */
export interface MemorySqliteStatement {
  run(...parameters: readonly unknown[]): unknown;
  get(...parameters: readonly unknown[]): unknown;
  all(...parameters: readonly unknown[]): readonly unknown[];
}

export interface MemorySqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): MemorySqliteStatement;
}

export const MEMORY_RELATIONAL_SCHEMA_VERSION = 1;

export const MEMORY_RELATIONAL_SCHEMA_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS memories (
    memory_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, scope_kind TEXT NOT NULL,
    scope_id TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
    confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
    importance REAL NOT NULL CHECK(importance >= 0 AND importance <= 1),
    sensitivity TEXT NOT NULL CHECK(sensitivity IN ('normal','private','restricted')),
    status TEXT NOT NULL CHECK(status IN ('active','superseded','expired','deleted')),
    tags_json TEXT NOT NULL, current_version INTEGER NOT NULL CHECK(current_version > 0),
    created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL,
    valid_from TEXT, valid_until TEXT, expires_at TEXT, supersedes_memory_id TEXT REFERENCES memories(memory_id),
    encrypted_payload_json TEXT, source_json TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}'
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memories_scope_status_idx ON memories(workspace_id, scope_kind, scope_id, status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS memories_expiry_idx ON memories(status, expires_at)`,
  `CREATE TABLE IF NOT EXISTS memory_versions (
    memory_id TEXT NOT NULL REFERENCES memories(memory_id) ON DELETE RESTRICT,
    version INTEGER NOT NULL CHECK(version > 0), workspace_id TEXT NOT NULL, content TEXT NOT NULL,
    confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1), importance REAL NOT NULL CHECK(importance >= 0 AND importance <= 1),
    sensitivity TEXT NOT NULL CHECK(sensitivity IN ('normal','private','restricted')), status TEXT NOT NULL,
    tags_json TEXT NOT NULL, valid_from TEXT, valid_until TEXT, expires_at TEXT,
    supersedes_memory_id TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
    encrypted_payload_json TEXT, source_json TEXT NOT NULL, PRIMARY KEY(memory_id, version)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_versions_workspace_updated_idx ON memory_versions(workspace_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS memory_sources (
    memory_id TEXT NOT NULL, memory_version INTEGER NOT NULL, source_ordinal INTEGER NOT NULL CHECK(source_ordinal >= 0),
    origin TEXT NOT NULL, session_id TEXT, action_id TEXT, provider_id TEXT, note TEXT, message_ids_json TEXT NOT NULL,
    PRIMARY KEY(memory_id, memory_version, source_ordinal), FOREIGN KEY(memory_id, memory_version) REFERENCES memory_versions(memory_id, version) ON DELETE RESTRICT
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_candidates (
    candidate_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, operation TEXT NOT NULL CHECK(operation IN ('create','update','delete')),
    target_memory_id TEXT REFERENCES memories(memory_id) ON DELETE RESTRICT, proposed_memory_json TEXT,
    proposed_scope_kind TEXT, proposed_scope_id TEXT, proposed_kind TEXT, proposed_content TEXT,
    proposed_sensitivity TEXT, proposed_version INTEGER, source_json TEXT NOT NULL, rationale TEXT NOT NULL,
    risk TEXT NOT NULL CHECK(risk IN ('low','medium','high')), autonomy_mode TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')), proposed_by TEXT NOT NULL, proposed_at TEXT NOT NULL,
    resolved_by TEXT, resolved_at TEXT, resolution_note TEXT, committed_memory_id TEXT REFERENCES memories(memory_id) ON DELETE RESTRICT,
    encrypted_payload_json TEXT
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_candidates_workspace_status_idx ON memory_candidates(workspace_id, status, proposed_at DESC)`,
  `CREATE TABLE IF NOT EXISTS memory_reviews (
    workspace_id TEXT NOT NULL, review_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, message_digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('completed','skipped','failed')), reviewed_message_ids_json TEXT NOT NULL,
    extractor TEXT NOT NULL, provider_connection_id TEXT, proposed_operations_json TEXT NOT NULL, reason TEXT,
    reviewed_at TEXT NOT NULL, trigger TEXT, trigger_id TEXT
  ) STRICT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS memory_reviews_session_digest_idx ON memory_reviews(workspace_id, session_id, message_digest)`,
  `CREATE TABLE IF NOT EXISTS memory_review_candidates (
    review_id TEXT NOT NULL REFERENCES memory_reviews(review_id) ON DELETE RESTRICT, candidate_id TEXT NOT NULL REFERENCES memory_candidates(candidate_id) ON DELETE RESTRICT,
    PRIMARY KEY(review_id, candidate_id)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_review_commits (
    review_id TEXT NOT NULL REFERENCES memory_reviews(review_id) ON DELETE RESTRICT, memory_id TEXT NOT NULL REFERENCES memories(memory_id) ON DELETE RESTRICT,
    PRIMARY KEY(review_id, memory_id)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_access_events (
    access_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT, memory_id TEXT NOT NULL REFERENCES memories(memory_id) ON DELETE RESTRICT,
    memory_version INTEGER NOT NULL, query TEXT, rank INTEGER, retrieval_mode TEXT, purpose TEXT, accessed_at TEXT NOT NULL, evidence_json TEXT NOT NULL DEFAULT '{}'
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_access_memory_time_idx ON memory_access_events(memory_id, accessed_at DESC)`,
  `CREATE TABLE IF NOT EXISTS memory_snapshots (
    snapshot_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, owner_principal_id TEXT NOT NULL,
    character_budget INTEGER NOT NULL, estimated_token_budget INTEGER NOT NULL, digest TEXT NOT NULL, created_at TEXT NOT NULL,
    project_binding_json TEXT, source_json TEXT NOT NULL DEFAULT '{}', encrypted_payload_json TEXT
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_snapshot_items (
    snapshot_id TEXT NOT NULL REFERENCES memory_snapshots(snapshot_id) ON DELETE RESTRICT, ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
    memory_id TEXT NOT NULL REFERENCES memories(memory_id) ON DELETE RESTRICT, memory_version INTEGER NOT NULL,
    scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL, sensitivity TEXT NOT NULL,
    tags_json TEXT NOT NULL, source_json TEXT NOT NULL, updated_at TEXT NOT NULL, is_project_entry INTEGER NOT NULL CHECK(is_project_entry IN (0,1)),
    PRIMARY KEY(snapshot_id, ordinal)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_turn_contexts (
    context_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, source_user_message_id TEXT NOT NULL,
    provider_connection_id TEXT, model TEXT, character_count INTEGER NOT NULL, prompt_digest TEXT NOT NULL, created_at TEXT NOT NULL, encrypted_payload_json TEXT
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_turn_context_items (
    context_id TEXT NOT NULL REFERENCES memory_turn_contexts(context_id) ON DELETE RESTRICT, ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
    memory_id TEXT NOT NULL REFERENCES memories(memory_id) ON DELETE RESTRICT, memory_version INTEGER NOT NULL, source TEXT NOT NULL,
    scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL, sensitivity TEXT NOT NULL, content TEXT NOT NULL,
    content_digest TEXT NOT NULL, PRIMARY KEY(context_id, ordinal)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_feedback (
    feedback_id TEXT PRIMARY KEY, recommendation_id TEXT NOT NULL, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
    memory_id TEXT NOT NULL REFERENCES memories(memory_id) ON DELETE RESTRICT, memory_version INTEGER NOT NULL,
    action TEXT NOT NULL, reason_code TEXT, actor_id TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_feedback_memory_time_idx ON memory_feedback(memory_id, created_at DESC)`,
];

export function applyMemoryRelationalSchema(database: MemorySqliteDatabase): void {
  database.exec("PRAGMA foreign_keys = ON");
  for (const statement of MEMORY_RELATIONAL_SCHEMA_DDL) database.exec(statement);
}
