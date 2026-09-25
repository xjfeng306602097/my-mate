/**
 * Phase-2 conversation schema prototype.
 *
 * This module deliberately has no dependency on the current JSON stores.  It is
 * safe to apply to an otherwise empty SQLite database for shadow/backfill tests,
 * but it is not registered with the production migration runner yet.
 */

export interface SqliteStatement {
  run(...parameters: readonly unknown[]): unknown;
  get(...parameters: readonly unknown[]): unknown;
  all(...parameters: readonly unknown[]): readonly unknown[];
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

export const CONVERSATION_RELATIONAL_SCHEMA_VERSION = 1;

/**
 * DDL is exported as individual statements so the future migration runner can
 * checksum and apply it statement-by-statement.  All user supplied structured
 * values are stored in the *_json extension columns; the relation and ordering
 * keys remain first-class columns.
 */
export const CONVERSATION_RELATIONAL_SCHEMA_DDL: readonly string[] = [
  `
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      parent_session_id TEXT REFERENCES sessions(session_id) ON DELETE RESTRICT,
      root_session_id TEXT REFERENCES sessions(session_id) ON DELETE RESTRICT,
      status TEXT NOT NULL,
      execution_preference TEXT NOT NULL,
      metadata_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(metadata_schema_version > 0),
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      row_version INTEGER NOT NULL DEFAULT 1 CHECK(row_version > 0),
      CHECK(length(session_id) > 0),
      CHECK(length(workspace_id) > 0),
      CHECK(length(created_at) >= 20),
      CHECK(length(updated_at) >= 20)
    ) STRICT
  `,
  `CREATE INDEX IF NOT EXISTS sessions_workspace_updated_idx ON sessions(workspace_id, updated_at DESC, session_id DESC)`,
  `CREATE INDEX IF NOT EXISTS sessions_parent_idx ON sessions(parent_session_id)`,
  `CREATE INDEX IF NOT EXISTS sessions_root_idx ON sessions(root_session_id)`,
  `
    CREATE TABLE IF NOT EXISTS session_messages (
      message_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
      sequence INTEGER NOT NULL CHECK(sequence > 0),
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      provider_connection_id TEXT,
      provider_model TEXT,
      input_tokens INTEGER CHECK(input_tokens IS NULL OR input_tokens >= 0),
      output_tokens INTEGER CHECK(output_tokens IS NULL OR output_tokens >= 0),
      idempotency_key TEXT,
      metadata_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(metadata_schema_version > 0),
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      CHECK(length(message_id) > 0),
      CHECK(length(created_at) >= 20),
      UNIQUE(session_id, sequence),
      UNIQUE(session_id, idempotency_key)
    ) STRICT
  `,
  `CREATE INDEX IF NOT EXISTS session_messages_session_created_idx ON session_messages(session_id, created_at DESC, message_id DESC)`,
  `
    CREATE TABLE IF NOT EXISTS conversation_actions (
      action_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
      action_kind TEXT NOT NULL,
      status TEXT NOT NULL,
      arguments_digest TEXT NOT NULL CHECK(length(arguments_digest) = 64 AND arguments_digest NOT GLOB '*[^0-9a-f]*'),
      arguments_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(arguments_schema_version > 0),
      arguments_json TEXT NOT NULL DEFAULT '{}',
      result_digest TEXT CHECK(result_digest IS NULL OR (length(result_digest) = 64 AND result_digest NOT GLOB '*[^0-9a-f]*')),
      result_schema_version INTEGER CHECK(result_schema_version IS NULL OR result_schema_version > 0),
      result_json TEXT,
      idempotency_key TEXT,
      created_at TEXT NOT NULL,
      terminal_at TEXT,
      CHECK(length(action_id) > 0),
      CHECK(length(created_at) >= 20),
      CHECK(terminal_at IS NULL OR length(terminal_at) >= 20),
      -- JSON action replay is scoped by (session_id, tool_name,
      -- idempotency_key). Keep that established behavior rather than making
      -- distinct tool calls collide during the relational cutover.
      UNIQUE(session_id, action_kind, idempotency_key)
    ) STRICT
  `,
  `CREATE INDEX IF NOT EXISTS conversation_actions_session_status_created_idx ON conversation_actions(session_id, status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS conversation_actions_session_arguments_digest_idx ON conversation_actions(session_id, arguments_digest)`,
  `
    CREATE TABLE IF NOT EXISTS conversation_events (
      event_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
      sequence INTEGER NOT NULL CHECK(sequence > 0),
      event_type TEXT NOT NULL,
      payload_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(payload_schema_version > 0),
      payload_json TEXT NOT NULL DEFAULT '{}',
      action_id TEXT REFERENCES conversation_actions(action_id) ON DELETE RESTRICT,
      idempotency_key TEXT,
      created_at TEXT NOT NULL,
      CHECK(length(event_id) > 0),
      CHECK(length(created_at) >= 20),
      UNIQUE(session_id, sequence),
      UNIQUE(session_id, idempotency_key)
    ) STRICT
  `,
  `CREATE INDEX IF NOT EXISTS conversation_events_session_sequence_idx ON conversation_events(session_id, sequence)`,
  `
    CREATE TABLE IF NOT EXISTS conversation_turn_leases (
      lease_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
      lease_generation INTEGER NOT NULL CHECK(lease_generation > 0),
      fencing_token INTEGER NOT NULL CHECK(fencing_token > 0),
      owner_id TEXT NOT NULL,
      request_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('active', 'released', 'expired')),
      acquired_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      released_at TEXT,
      CHECK(length(lease_id) > 0),
      CHECK(length(acquired_at) >= 20),
      CHECK(length(expires_at) >= 20),
      CHECK(released_at IS NULL OR length(released_at) >= 20),
      UNIQUE(session_id, lease_generation),
      UNIQUE(session_id, fencing_token)
    ) STRICT
  `,
  `CREATE UNIQUE INDEX IF NOT EXISTS conversation_turn_leases_one_active_idx ON conversation_turn_leases(session_id) WHERE status = 'active'`,
  `CREATE INDEX IF NOT EXISTS conversation_turn_leases_session_status_idx ON conversation_turn_leases(session_id, status, lease_generation DESC)`,
  `
    CREATE TABLE IF NOT EXISTS conversation_turn_lease_events (
      lease_event_id TEXT PRIMARY KEY,
      lease_id TEXT NOT NULL REFERENCES conversation_turn_leases(lease_id) ON DELETE RESTRICT,
      event_type TEXT NOT NULL CHECK(event_type IN ('acquired', 'released', 'expired')),
      occurred_at TEXT NOT NULL,
      payload_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(payload_schema_version > 0),
      payload_json TEXT NOT NULL DEFAULT '{}',
      CHECK(length(lease_event_id) > 0),
      CHECK(length(occurred_at) >= 20)
    ) STRICT
  `,
  `CREATE INDEX IF NOT EXISTS conversation_turn_lease_events_lease_idx ON conversation_turn_lease_events(lease_id, occurred_at, lease_event_id)`,
];

export function applyConversationRelationalSchema(database: SqliteDatabase): void {
  database.exec("PRAGMA foreign_keys = ON");
  for (const statement of CONVERSATION_RELATIONAL_SCHEMA_DDL) database.exec(statement);
}
