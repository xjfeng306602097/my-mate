import type { SqliteDatabase } from "./schema.js";
import type { SessionRecord } from "../../types.js";

/**
 * Append-only production-store extensions for the Conversation aggregate.
 *
 * The base tables keep queryable identity, ordering, status, idempotency, and
 * fencing columns. These one-to-one rows preserve the complete public DTO so
 * existing store signatures can move to relational primary without losing
 * fields that are not useful as independent SQL predicates.
 */
export const CONVERSATION_PRIMARY_SCHEMA_DDL: readonly string[] = [
  `
    CREATE TABLE IF NOT EXISTS conversation_action_records (
      action_id TEXT PRIMARY KEY REFERENCES conversation_actions(action_id) ON DELETE CASCADE,
      record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version > 0),
      record_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(length(updated_at) >= 20)
    ) STRICT
  `,
  `
    CREATE TABLE IF NOT EXISTS conversation_event_records (
      event_id TEXT PRIMARY KEY REFERENCES conversation_events(event_id) ON DELETE CASCADE,
      record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version > 0),
      record_json TEXT NOT NULL
    ) STRICT
  `,
  `
    CREATE TABLE IF NOT EXISTS conversation_turn_lease_records (
      lease_id TEXT PRIMARY KEY REFERENCES conversation_turn_leases(lease_id) ON DELETE CASCADE,
      record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version > 0),
      record_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(length(updated_at) >= 20)
    ) STRICT
  `,
];

/** New tables owned by the conversation primary extension migration. Keep the
 * original 0007 statement list immutable: applied migration checksums are a
 * durable compatibility contract. */
export const CONVERSATION_PRIMARY_EXTENSION_SCHEMA_DDL: readonly string[] = [
  `
    CREATE TABLE IF NOT EXISTS session_attachments (
      attachment_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
      name TEXT NOT NULL, storage_uri TEXT NOT NULL, mime_type TEXT, size_bytes INTEGER,
      kind TEXT NOT NULL, summary TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}', record_json TEXT NOT NULL,
      CHECK(length(attachment_id) > 0), CHECK(length(session_id) > 0), CHECK(length(created_at) >= 20),
      CHECK(size_bytes IS NULL OR size_bytes >= 0)
    ) STRICT
  `,
  `CREATE INDEX IF NOT EXISTS session_attachments_session_idx ON session_attachments(session_id, created_at, attachment_id)`,
  `
    CREATE TABLE IF NOT EXISTS session_interventions (
      intervention_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
      run_id TEXT, node_run_id TEXT, requested_by TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
      content TEXT NOT NULL, summary TEXT NOT NULL, interpreted_intent TEXT NOT NULL,
      patch_preview_json TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', record_json TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      CHECK(length(intervention_id) > 0), CHECK(length(created_at) >= 20), CHECK(length(updated_at) >= 20)
    ) STRICT
  `,
  `CREATE INDEX IF NOT EXISTS session_interventions_session_idx ON session_interventions(session_id, created_at, intervention_id)`,
  `CREATE INDEX IF NOT EXISTS session_interventions_run_idx ON session_interventions(run_id, created_at, intervention_id)`,
  `
    CREATE TABLE IF NOT EXISTS task_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
      resume_from_checkpoint_id TEXT REFERENCES task_checkpoints(checkpoint_id) ON DELETE RESTRICT,
      autonomy_mode TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, version INTEGER NOT NULL,
      source_user_message_id TEXT NOT NULL, source_assistant_message_id TEXT, resume_attempts INTEGER NOT NULL,
      max_resume_attempts INTEGER NOT NULL, auto_resume_eligible INTEGER NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT,
      payload_json TEXT NOT NULL, record_json TEXT NOT NULL,
      CHECK(length(checkpoint_id) > 0), CHECK(version > 0), CHECK(resume_attempts >= 0), CHECK(max_resume_attempts >= 0),
      CHECK(auto_resume_eligible IN (0, 1)), CHECK(length(created_at) >= 20), CHECK(length(updated_at) >= 20),
      UNIQUE(workspace_id, session_id, version)
    ) STRICT
  `,
  `CREATE INDEX IF NOT EXISTS task_checkpoints_session_idx ON task_checkpoints(workspace_id, session_id, version DESC, updated_at DESC)`,
  `
    CREATE TABLE IF NOT EXISTS task_workspaces (
      task_workspace_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE REFERENCES sessions(session_id) ON DELETE RESTRICT,
      project_id TEXT NOT NULL, binding_id TEXT NOT NULL, output_relative_path TEXT NOT NULL, status TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}', record_json TEXT NOT NULL,
      CHECK(length(task_workspace_id) > 0), CHECK(length(created_at) >= 20), CHECK(length(updated_at) >= 20)
    ) STRICT
  `,
  `
    CREATE TABLE IF NOT EXISTS session_bulk_archive_operations (
      workspace_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_digest TEXT NOT NULL,
      status TEXT NOT NULL, response_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT,
      record_json TEXT NOT NULL,
      PRIMARY KEY(workspace_id, idempotency_key),
      CHECK(length(workspace_id) > 0), CHECK(length(idempotency_key) > 0), CHECK(length(created_at) >= 20), CHECK(length(updated_at) >= 20)
    ) STRICT
  `,
  `
    CREATE TABLE IF NOT EXISTS session_bulk_archive_results (
      workspace_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
      status TEXT NOT NULL, title TEXT, archived_at TEXT, archived_by TEXT, updated_at TEXT, code TEXT, message TEXT,
      result_json TEXT NOT NULL,
      PRIMARY KEY(workspace_id, idempotency_key, session_id),
      FOREIGN KEY(workspace_id, idempotency_key) REFERENCES session_bulk_archive_operations(workspace_id, idempotency_key) ON DELETE CASCADE
    ) STRICT
  `,
  `
    CREATE TABLE IF NOT EXISTS conversation_coding_transactions (
      transaction_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE REFERENCES sessions(session_id) ON DELETE RESTRICT,
      workspace_binding_id TEXT NOT NULL, source_root TEXT NOT NULL, sandbox_root TEXT NOT NULL, status TEXT NOT NULL,
      change_set_id TEXT, operation_ledger_overflow_json TEXT NOT NULL, idempotency_index_json TEXT NOT NULL,
      path_claims_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT,
      record_json TEXT NOT NULL,
      CHECK(length(transaction_id) > 0), CHECK(length(created_at) >= 20), CHECK(length(updated_at) >= 20)
    ) STRICT
  `,
  `
    CREATE TABLE IF NOT EXISTS conversation_coding_operation_ledger (
      transaction_id TEXT NOT NULL REFERENCES conversation_coding_transactions(transaction_id) ON DELETE CASCADE,
      idempotency_key TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, summary TEXT NOT NULL,
      result_json TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(transaction_id, idempotency_key), CHECK(length(created_at) >= 20)
    ) STRICT
  `,
  `
    CREATE TABLE IF NOT EXISTS workspace_services (
      service_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
      workspace_id TEXT NOT NULL, workspace_binding_id TEXT NOT NULL, container_name TEXT NOT NULL,
      command TEXT NOT NULL, args_json TEXT NOT NULL, cwd TEXT NOT NULL, env_json TEXT NOT NULL,
      host_port INTEGER NOT NULL, container_port INTEGER NOT NULL, allowed_origin TEXT NOT NULL,
      preview_session_id TEXT, status TEXT NOT NULL, last_heartbeat_at TEXT, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, stopped_at TEXT, record_json TEXT NOT NULL,
      CHECK(length(service_id) > 0), CHECK(host_port >= 0), CHECK(container_port >= 0),
      CHECK(length(created_at) >= 20), CHECK(length(updated_at) >= 20)
    ) STRICT
  `,
  `CREATE INDEX IF NOT EXISTS workspace_services_session_idx ON workspace_services(session_id, updated_at DESC, service_id)`,
];

/**
 * Request receipts are intentionally separate from the replayable event log.
 * Event retention may remove old deltas and terminal events, while a reused
 * request id must remain bound to its original input and outcome.
 */
export const CONVERSATION_REQUEST_RECEIPT_SCHEMA_DDL: readonly string[] = [
  `
    CREATE TABLE IF NOT EXISTS conversation_request_receipts (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
      request_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('accepted', 'terminal')),
      lease_id TEXT,
      checkpoint_id TEXT,
      terminal_type TEXT,
      terminal_payload_json TEXT,
      terminal_sequence INTEGER,
      accepted_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      terminal_at TEXT,
      PRIMARY KEY(session_id, request_id),
      CHECK(length(request_id) > 0), CHECK(length(workspace_id) > 0),
      CHECK(length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
      CHECK(length(accepted_at) >= 20), CHECK(length(updated_at) >= 20),
      CHECK((status = 'accepted' AND terminal_type IS NULL AND terminal_payload_json IS NULL AND terminal_at IS NULL) OR
            (status = 'terminal' AND terminal_type IS NOT NULL AND terminal_payload_json IS NOT NULL AND terminal_at IS NOT NULL))
    ) STRICT
  `,
  `CREATE INDEX IF NOT EXISTS conversation_request_receipts_workspace_updated_idx ON conversation_request_receipts(workspace_id, updated_at DESC)`,
];

/**
 * Early production backfills materialized parents for retained orphan child
 * records, but stored only the placeholder metadata instead of the complete
 * SessionRecord envelope expected by the relational-primary reader. Keep this
 * descriptor immutable once conversation:0017 has been applied.
 */
export const CONVERSATION_LEGACY_ORPHAN_SESSION_REPAIR_DESCRIPTOR =
  "conversation legacy orphan session envelope repair v1";

export function createLegacyOrphanSessionEnvelope(input: {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly sourcePaths: readonly string[];
}): SessionRecord {
  return {
    session_id: input.sessionId,
    workspace_id: input.workspaceId,
    title: `Recovered legacy conversation ${input.sessionId}`,
    status: "completed",
    created_by: "relational-conversation-backfill",
    created_at: input.createdAt,
    updated_at: input.updatedAt,
    current_goal: null,
    current_plan_summary: null,
    latest_run_id: null,
    active_run_ids: [],
    last_orchestrator_message_id: null,
    confirmed_plan_revision: null,
    confirmed_plan_option: null,
    confirmed_proposal_id: null,
    archived: true,
    archived_at: input.updatedAt,
    archived_by: "relational-conversation-backfill",
    hidden: true,
    hidden_at: input.updatedAt,
    hidden_by: "relational-conversation-backfill",
    metadata: {
      legacy_orphan_session: true,
      source_paths: [...input.sourcePaths],
    },
  };
}

/** Repairs only the exact placeholder shape emitted by the original backfill.
 * Unrelated malformed or identity-mismatched envelopes remain untouched so the
 * runtime gate continues to fail closed on unexpected corruption. */
export function repairLegacyOrphanSessionEnvelopes(database: SqliteDatabase): number {
  const rows = database.prepare(`SELECT session_id, workspace_id, metadata_json, created_at, updated_at
    FROM sessions ORDER BY session_id`).all();
  const update = database.prepare(`UPDATE sessions
    SET status = ?, metadata_json = ?, row_version = row_version + 1
    WHERE session_id = ? AND metadata_json = ?`);
  let repaired = 0;
  for (const value of rows) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const source = value as Record<string, unknown>;
    if (typeof source.metadata_json !== "string") continue;
    let metadata: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(source.metadata_json) as unknown;
      metadata = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null;
    } catch {
      continue;
    }
    if (metadata?.legacy_orphan_session !== true || typeof metadata.session_id === "string") continue;
    const sessionId = String(source.session_id || "");
    const workspaceId = String(source.workspace_id || "");
    const createdAt = String(source.created_at || "");
    const updatedAt = String(source.updated_at || "");
    if (!sessionId || !workspaceId || !createdAt || !updatedAt) continue;
    const sourcePaths = Array.isArray(metadata.source_paths)
      ? metadata.source_paths.filter((item): item is string => typeof item === "string")
      : [];
    const envelope = createLegacyOrphanSessionEnvelope({ sessionId, workspaceId, createdAt, updatedAt, sourcePaths });
    const result = update.run(envelope.status, JSON.stringify(envelope), sessionId, source.metadata_json) as { changes?: number };
    repaired += Number(result.changes || 0);
  }
  return repaired;
}

export function applyConversationPrimarySchema(database: SqliteDatabase): void {
  database.exec("PRAGMA foreign_keys = ON");
  for (const statement of CONVERSATION_PRIMARY_SCHEMA_DDL) database.exec(statement);
}

export function applyConversationPrimaryExtensionSchema(database: SqliteDatabase): void {
  database.exec("PRAGMA foreign_keys = ON");
  for (const statement of CONVERSATION_PRIMARY_EXTENSION_SCHEMA_DDL) database.exec(statement);
}

export function applyConversationRequestReceiptSchema(database: SqliteDatabase): void {
  database.exec("PRAGMA foreign_keys = ON");
  for (const statement of CONVERSATION_REQUEST_RECEIPT_SCHEMA_DDL) database.exec(statement);
}

/** Durable follow-up acceptance is independent of compatibility JSON storage. */
export const CONVERSATION_INBOX_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS conversation_inbox (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, request_id TEXT NOT NULL,
      request_digest TEXT NOT NULL, command_json TEXT NOT NULL, context_json TEXT NOT NULL,
      status TEXT NOT NULL, lease_id TEXT, queued_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_error TEXT,
      predecessor_request_id TEXT,
      UNIQUE(workspace_id, session_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS conversation_inbox_pending ON conversation_inbox(status, sequence);
    CREATE INDEX IF NOT EXISTS conversation_inbox_session ON conversation_inbox(workspace_id, session_id, sequence);`;
