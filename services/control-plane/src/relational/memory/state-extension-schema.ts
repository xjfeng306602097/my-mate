/** Additional authoritative Memory state; append-only migration after 0008. */
import type { MemorySqliteDatabase } from "./schema.js";

export const MEMORY_STATE_EXTENSION_SCHEMA_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS memory_settings (
    workspace_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_onboardings (
    workspace_id TEXT NOT NULL, principal_id TEXT NOT NULL, status TEXT NOT NULL, step INTEGER NOT NULL,
    committed_memory_ids_json TEXT NOT NULL, candidate_ids_json TEXT NOT NULL, started_at TEXT, completed_at TEXT,
    dismissed_at TEXT, updated_at TEXT NOT NULL, draft_entries_json TEXT, encrypted_payload_json TEXT,
    PRIMARY KEY(workspace_id, principal_id), CHECK((draft_entries_json IS NULL) != (encrypted_payload_json IS NULL))
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_observability (
    workspace_id TEXT PRIMARY KEY, metrics_json TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_tier_states (
    workspace_id TEXT NOT NULL, memory_id TEXT NOT NULL, tier TEXT NOT NULL, access_count INTEGER NOT NULL,
    consecutive_hits INTEGER NOT NULL, activation_score REAL NOT NULL, last_accessed_at TEXT,
    last_promoted_at TEXT, last_demoted_at TEXT, updated_at TEXT NOT NULL,
    PRIMARY KEY(workspace_id, memory_id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_tier_states_workspace_idx ON memory_tier_states(workspace_id, tier, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS memory_operation_results (
    operation_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, operation_kind TEXT NOT NULL,
    result_json TEXT NOT NULL, completed_at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS memory_operation_results_latest_idx ON memory_operation_results(workspace_id, operation_kind, completed_at DESC)`,
];

export function applyMemoryStateExtensionSchema(database: MemorySqliteDatabase): void {
  for (const statement of MEMORY_STATE_EXTENSION_SCHEMA_DDL) database.exec(statement);
}
