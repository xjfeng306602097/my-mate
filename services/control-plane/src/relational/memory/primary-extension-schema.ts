/**
 * Post-cutover Memory aggregates.  This is deliberately separate from the
 * immutable memory:0005 descriptor: existing installations verify that
 * descriptor's checksum before applying later domain migrations.
 */
import type { MemorySqliteDatabase } from "./schema.js";

export const MEMORY_PRIMARY_EXTENSION_SCHEMA_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS memory_overlays (
    overlay_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
    memory_id TEXT NOT NULL, memory_version INTEGER NOT NULL, mode TEXT NOT NULL,
    status TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL,
    sensitivity TEXT NOT NULL, content TEXT NOT NULL, content_digest TEXT NOT NULL,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL, consumed_context_id TEXT,
    consumed_at TEXT, revoked_at TEXT, encrypted_payload_json TEXT
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_overlays_session_idx ON memory_overlays(workspace_id, session_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS memory_collections (
    collection_id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
    owner_workspace_id TEXT NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_collection_items (
    collection_id TEXT NOT NULL REFERENCES memory_collections(collection_id) ON DELETE RESTRICT,
    workspace_id TEXT NOT NULL, PRIMARY KEY(collection_id, workspace_id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_collection_items_workspace_idx ON memory_collection_items(workspace_id, collection_id)`,
  `CREATE TABLE IF NOT EXISTS memory_shares (
    share_id TEXT PRIMARY KEY, collection_id TEXT NOT NULL REFERENCES memory_collections(collection_id) ON DELETE RESTRICT,
    source_workspace_id TEXT NOT NULL, source_memory_id TEXT NOT NULL, source_memory_version INTEGER NOT NULL,
    mode TEXT NOT NULL, version_policy TEXT NOT NULL, status TEXT NOT NULL,
    published_content TEXT NOT NULL, published_digest TEXT NOT NULL, created_by TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, revoked_at TEXT
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_share_targets (
    share_id TEXT NOT NULL REFERENCES memory_shares(share_id) ON DELETE RESTRICT,
    workspace_id TEXT NOT NULL, PRIMARY KEY(share_id, workspace_id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_share_targets_workspace_idx ON memory_share_targets(workspace_id, share_id)`,
  `CREATE TABLE IF NOT EXISTS memory_conflicts (
    conflict_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
    target_memory_id TEXT NOT NULL, share_id TEXT, source_id TEXT, external_id TEXT, external_version TEXT,
    base_memory_version INTEGER NOT NULL, current_content TEXT NOT NULL, proposed_content TEXT NOT NULL,
    proposed_deleted INTEGER NOT NULL CHECK(proposed_deleted IN (0,1)), proposed_kind TEXT NOT NULL,
    proposed_tags_json TEXT NOT NULL, proposed_by TEXT NOT NULL, resolution TEXT,
    resolved_memory_version INTEGER, resolved_by TEXT, resolved_at TEXT, created_at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_conflicts_workspace_idx ON memory_conflicts(workspace_id, status, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS memory_external_sources (
    source_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, provider TEXT NOT NULL,
    server_id TEXT, tool_name TEXT, tool_arguments_json TEXT NOT NULL, collection_id TEXT,
    status TEXT NOT NULL, last_cursor TEXT, last_sync_at TEXT, last_error TEXT,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_external_bindings (
    workspace_id TEXT NOT NULL, source_id TEXT NOT NULL REFERENCES memory_external_sources(source_id) ON DELETE RESTRICT,
    external_id TEXT NOT NULL, external_version TEXT NOT NULL, memory_id TEXT NOT NULL,
    last_synced_memory_version INTEGER NOT NULL, last_synced_digest TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(source_id, external_id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_external_bindings_memory_idx ON memory_external_bindings(memory_id)`,
  `CREATE TABLE IF NOT EXISTS memory_sync_runs (
    sync_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, source_id TEXT NOT NULL REFERENCES memory_external_sources(source_id) ON DELETE RESTRICT,
    status TEXT NOT NULL, received INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
    deleted INTEGER NOT NULL, conflicts INTEGER NOT NULL, skipped INTEGER NOT NULL, cursor TEXT, error TEXT,
    completed_at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_sync_runs_source_idx ON memory_sync_runs(workspace_id, source_id, completed_at DESC)`,
  `CREATE TABLE IF NOT EXISTS memory_sync_items (
    sync_id TEXT NOT NULL REFERENCES memory_sync_runs(sync_id) ON DELETE RESTRICT,
    ordinal INTEGER NOT NULL CHECK(ordinal >= 0), external_id TEXT NOT NULL,
    external_version TEXT NOT NULL, kind TEXT NOT NULL, content_digest TEXT NOT NULL,
    deleted INTEGER NOT NULL CHECK(deleted IN (0,1)), outcome TEXT NOT NULL,
    PRIMARY KEY(sync_id, ordinal), UNIQUE(sync_id, external_id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_sync_items_external_idx ON memory_sync_items(external_id, external_version)`,
  `CREATE TABLE IF NOT EXISTS memory_lifecycle_events (
    event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL, workspace_id TEXT NOT NULL, at TEXT NOT NULL,
    actor TEXT NOT NULL, memory_id TEXT, candidate_id TEXT, memory_version INTEGER, data_json TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_lifecycle_events_workspace_idx ON memory_lifecycle_events(workspace_id, at, event_id)`,
];

export function applyMemoryPrimaryExtensionSchema(database: MemorySqliteDatabase): void {
  database.exec("PRAGMA foreign_keys = ON");
  for (const statement of MEMORY_PRIMARY_EXTENSION_SCHEMA_DDL) database.exec(statement);
}
