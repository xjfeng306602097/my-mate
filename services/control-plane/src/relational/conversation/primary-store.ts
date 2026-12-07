import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../../config.js";
import { openRelationalDatabase, type RelationalDatabase } from "../../db/sqlite-database.js";
import { getJsonStorageBackendKind } from "../../storage-backend.js";
import type {
  ConversationActionRecord, SessionAttachmentRecord, SessionInterventionRecord, SessionMessageRecord,
  SessionRecord, TaskCheckpointRecord, TaskWorkspaceRecord, WorkspaceServiceRecord,
} from "../../types.js";
import type { ConversationEventRecord } from "../../conversation-event-store.js";
import type { ConversationTurnLease } from "../../conversation-turn-lease-store.js";
import type { ConversationRequestReceipt } from "../../conversation-request-receipt-store.js";
import type { ConversationCodingTransaction, CodingOperationLedgerEntry } from "../../conversation-coding-workspace.js";
import type { SessionBulkArchiveOperation, SessionBulkArchiveResult } from "../../session-bulk-operation-store.js";
import { activeWorkflowRuntimeTransactionDatabase } from "../workflow/transaction-scope.js";

type SqlRow = Record<string, unknown>;

const PRIMARY_PHASES = new Set(["relational_primary", "relational_only", "compatibility_removed"]);
const primaryProbeCache = new Map<string, { readonly mtimeMs: number; readonly active: boolean }>();

function databasePath(): string {
  return path.resolve(process.env.MY_MATE_SQLITE_PATH || path.join(DATA_DIR, "_storage", "control-plane.sqlite3"));
}

function row(value: unknown): SqlRow | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as SqlRow : null;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value) throw new Error(`Conversation relational row is missing ${name}.`);
  return value;
}

function parseEnvelope<T extends object>(value: unknown, entity: string): T {
  const source = requiredString(value, `${entity}.metadata_json`);
  try {
    const parsed = JSON.parse(source) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as T;
  } catch (error) {
    throw new Error(`Conversation relational ${entity} envelope is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function executionPreference(session: SessionRecord): string {
  const metadata = session.metadata && typeof session.metadata === "object" && !Array.isArray(session.metadata)
    ? session.metadata as Record<string, unknown>
    : {};
  const route = metadata.task_execution_route;
  if (route && typeof route === "object" && !Array.isArray(route)) {
    const mode = (route as Record<string, unknown>).mode;
    if (mode === "direct" || mode === "workflow" || mode === "template") return mode;
  }
  return "auto";
}

function assertSchemaAndCutover(database: RelationalDatabase): boolean {
  const cutoverTable = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'domain_cutovers'").get();
  if (!cutoverTable) return false;
  const state = row(database.prepare("SELECT phase, primary_source, watermark FROM domain_cutovers WHERE domain = 'conversation'").get());
  if (!state || !PRIMARY_PHASES.has(String(state.phase))) return false;

  if (state.primary_source !== "relational" || typeof state.watermark !== "string" || !state.watermark) {
    throw new Error("CONVERSATION_RELATIONAL_CUTOVER_INCOMPLETE: relational-primary conversation cutover lacks a relational source watermark.");
  }
  const requiredTables = [
    "sessions", "session_messages", "conversation_actions", "conversation_action_records",
    "conversation_events", "conversation_event_records", "conversation_turn_leases", "conversation_request_receipts",
    "conversation_turn_lease_records", "session_attachments", "session_interventions", "task_checkpoints",
    "task_workspaces", "session_bulk_archive_operations", "session_bulk_archive_results",
    "conversation_coding_transactions", "conversation_coding_operation_ledger", "workspace_services",
    "schema_migrations", "data_migration_runs",
  ];
  for (const table of requiredTables) {
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
      throw new Error(`CONVERSATION_RELATIONAL_CUTOVER_INCOMPLETE: required table ${table} is missing.`);
    }
  }
  const migration = row(database.prepare("SELECT migration_id FROM schema_migrations WHERE migration_id = 'conversation:0002'").get());
  if (!migration) throw new Error("CONVERSATION_RELATIONAL_CUTOVER_INCOMPLETE: conversation schema migration is not recorded.");
  const primaryMigration = row(database.prepare("SELECT migration_id FROM schema_migrations WHERE migration_id = 'conversation:0010'").get());
  if (!primaryMigration) throw new Error("CONVERSATION_RELATIONAL_CUTOVER_INCOMPLETE: conversation primary extension migration is not recorded.");
  const receiptMigration = row(database.prepare("SELECT migration_id FROM schema_migrations WHERE migration_id = 'conversation:0023'").get());
  if (!receiptMigration) throw new Error("CONVERSATION_RELATIONAL_CUTOVER_INCOMPLETE: conversation request receipt migration is not recorded.");
  const backfill = row(database.prepare("SELECT migration_run_id FROM data_migration_runs WHERE domain = 'conversation' AND operation = 'backfill' AND status = 'completed' ORDER BY completed_at DESC LIMIT 1").get());
  if (!backfill) throw new Error("CONVERSATION_RELATIONAL_CUTOVER_INCOMPLETE: no completed conversation backfill evidence exists.");
  return true;
}

/**
 * Calls the relational primary only when this process is using the same SQLite
 * KV database and the durable conversation cutover says it is authoritative.
 * JSON/KV remains the normal path before cutover; once a primary cutover row is
 * present, malformed schema/evidence is an explicit error, never a fallback.
 */
export function withConversationRelationalPrimary<T>(operation: (database: RelationalDatabase) => T, options: { readonly write?: boolean } = {}): T | undefined {
  const scoped = activeWorkflowRuntimeTransactionDatabase(databasePath());
  if (scoped) return assertSchemaAndCutover(scoped) ? operation(scoped) : undefined;
  if (getJsonStorageBackendKind() !== "sqlite") return undefined;
  const target = databasePath();
  if (!fs.existsSync(target)) return undefined;
  const mtimeMs = fs.statSync(target).mtimeMs;
  const cached = primaryProbeCache.get(target);
  // A negative result is safe to reuse only while the database is unchanged.
  // A cutover is a database write, so it invalidates this probe without a
  // process restart and without falling back after relational-primary begins.
  if (cached && cached.mtimeMs === mtimeMs && !cached.active) return undefined;
  const database = openRelationalDatabase(target, { readonlyPath: options.write !== true });
  let active = false;
  try {
    if (!assertSchemaAndCutover(database)) {
      primaryProbeCache.set(target, { mtimeMs, active: false });
      return undefined;
    }
    active = true;
    const result = operation(database);
    return result;
  } finally {
    database.close();
    if (active && fs.existsSync(target)) primaryProbeCache.set(target, { mtimeMs: fs.statSync(target).mtimeMs, active: true });
  }
}

/** Runtime capability consumed by the cutover coordinator before it records
 * `relational_primary`; schema presence alone is insufficient if this store
 * is not part of the running build. */
export function isConversationRelationalPrimaryAdapterActive(input: { readonly database: RelationalDatabase }): boolean {
  if (getJsonStorageBackendKind() !== "sqlite") return false;
  const tablesPresent = [
    "sessions", "session_messages", "conversation_actions", "conversation_action_records",
    "conversation_events", "conversation_event_records", "conversation_turn_leases", "conversation_request_receipts",
    "conversation_turn_lease_records", "session_attachments", "session_interventions", "task_checkpoints",
    "task_workspaces", "session_bulk_archive_operations", "session_bulk_archive_results",
    "conversation_coding_transactions", "conversation_coding_operation_ledger", "workspace_services",
  ].every((table) => Boolean(
    input.database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  ));
  if (!tablesPresent) return false;
  for (const value of input.database.prepare("SELECT session_id, workspace_id, metadata_json FROM sessions").all()) {
    const source = row(value);
    if (!source) throw new Error("Conversation relational session query returned an invalid row.");
    const session = parseEnvelope<SessionRecord>(source.metadata_json, "session");
    if (session.session_id !== source.session_id || session.workspace_id !== source.workspace_id) {
      throw new Error("Conversation relational session envelope does not match relational identity columns.");
    }
  }
  return true;
}

function readSessionRow(database: RelationalDatabase, sessionId: string): SessionRecord | null {
  const source = row(database.prepare("SELECT session_id, workspace_id, metadata_json FROM sessions WHERE session_id = ?").get(sessionId));
  if (!source) return null;
  const session = parseEnvelope<SessionRecord>(source.metadata_json, "session");
  if (session.session_id !== source.session_id || session.workspace_id !== source.workspace_id) {
    throw new Error("Conversation relational session envelope does not match relational identity columns.");
  }
  return session;
}

function readMessageRow(value: unknown): SessionMessageRecord {
  const source = row(value);
  if (!source) throw new Error("Conversation relational message query returned an invalid row.");
  const message = parseEnvelope<SessionMessageRecord>(source.metadata_json, "message");
  if (message.message_id !== source.message_id || message.session_id !== source.session_id) {
    throw new Error("Conversation relational message envelope does not match relational identity columns.");
  }
  return message;
}

export function readPrimarySession(sessionId: string): SessionRecord | null | undefined {
  return withConversationRelationalPrimary((database) => readSessionRow(database, sessionId));
}

export function listPrimarySessions(): SessionRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare("SELECT session_id, workspace_id, metadata_json FROM sessions ORDER BY updated_at DESC, session_id DESC")
    .all().map((value) => {
      const source = row(value);
      if (!source) throw new Error("Conversation relational session query returned an invalid row.");
      const session = parseEnvelope<SessionRecord>(source.metadata_json, "session");
      if (session.session_id !== source.session_id || session.workspace_id !== source.workspace_id) throw new Error("Conversation relational session envelope does not match relational identity columns.");
      return session;
    }));
}

export function writePrimarySession(session: SessionRecord): boolean {
  const result = withConversationRelationalPrimary((database) => {
    const parentSessionId = (session as SessionRecord & { parent_session_id?: unknown }).parent_session_id;
    const rootSessionId = (session as SessionRecord & { root_session_id?: unknown }).root_session_id;
    database.prepare(`INSERT INTO sessions(
      session_id, workspace_id, parent_session_id, root_session_id, status, execution_preference,
      metadata_schema_version, metadata_json, created_at, updated_at, row_version
    ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 1)
    ON CONFLICT(session_id) DO UPDATE SET
      workspace_id = excluded.workspace_id, parent_session_id = excluded.parent_session_id,
      root_session_id = excluded.root_session_id, status = excluded.status,
      execution_preference = excluded.execution_preference, metadata_json = excluded.metadata_json,
      updated_at = excluded.updated_at, row_version = sessions.row_version + 1`
    ).run(
      session.session_id, session.workspace_id,
      typeof parentSessionId === "string" && parentSessionId ? parentSessionId : null,
      typeof rootSessionId === "string" && rootSessionId ? rootSessionId : null,
      session.status, executionPreference(session), JSON.stringify(session), session.created_at, session.updated_at,
    );
    return true;
  }, { write: true });
  return result === true;
}

export function deletePrimaryConversationSession(sessionId: string): boolean {
  const result = withConversationRelationalPrimary((database) => database.transaction(() => {
    const dependents = row(database.prepare(`SELECT
      (SELECT count(*) FROM conversation_actions WHERE session_id = ?) +
      (SELECT count(*) FROM conversation_events WHERE session_id = ?) +
      (SELECT count(*) FROM conversation_turn_leases WHERE session_id = ?) +
      (SELECT count(*) FROM session_interventions WHERE session_id = ?) +
      (SELECT count(*) FROM task_checkpoints WHERE session_id = ?) +
      (SELECT count(*) FROM task_workspaces WHERE session_id = ?) +
      (SELECT count(*) FROM conversation_coding_transactions WHERE session_id = ?) +
      (SELECT count(*) FROM workspace_services WHERE session_id = ?) +
      (SELECT count(*) FROM session_bulk_archive_results WHERE session_id = ?) AS count`).get(sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId));
    if (Number(dependents?.count || 0) > 0) {
      throw new Error("SESSION_RELATIONAL_DELETE_BLOCKED: audit, recovery, workspace, service, or bulk-operation records retain this session.");
    }
    database.prepare("DELETE FROM session_attachments WHERE session_id = ?").run(sessionId);
    database.prepare("DELETE FROM session_messages WHERE session_id = ?").run(sessionId);
    return Number((database.prepare("DELETE FROM sessions WHERE session_id = ?").run(sessionId) as { changes?: number }).changes || 0) === 1;
  }), { write: true });
  return result === true;
}

export function writePrimarySessionMessage(message: SessionMessageRecord): boolean {
  const result = withConversationRelationalPrimary((database) => database.transaction(() => {
    const existing = row(database.prepare("SELECT session_id, sequence FROM session_messages WHERE message_id = ?").get(message.message_id));
    if (existing && existing.session_id !== message.session_id) {
      throw new Error("Conversation relational message ID is already owned by a different session.");
    }
    const sequence = existing
      ? Number(existing.sequence)
      : Number(row(database.prepare("SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM session_messages WHERE session_id = ?").get(message.session_id))?.sequence || 1);
    if (!Number.isInteger(sequence) || sequence < 1) throw new Error("Conversation relational message sequence is invalid.");
    database.prepare(`INSERT INTO session_messages(
      message_id, session_id, sequence, role, content, provider_connection_id, provider_model,
      input_tokens, output_tokens, idempotency_key, metadata_schema_version, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, 1, ?, ?)
    ON CONFLICT(message_id) DO UPDATE SET
      role = excluded.role, content = excluded.content, metadata_json = excluded.metadata_json,
      created_at = excluded.created_at`
    ).run(message.message_id, message.session_id, sequence, message.role, JSON.stringify(message.content), JSON.stringify(message), message.created_at);
    return true;
  }), { write: true });
  return result === true;
}

export function listPrimarySessionMessages(sessionId: string): SessionMessageRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare("SELECT message_id, session_id, metadata_json FROM session_messages WHERE session_id = ? ORDER BY created_at ASC, message_id ASC")
    .all(sessionId).map(readMessageRow));
}

export function listPrimarySessionUserMessageSources(sessionId: string): Pick<SessionMessageRecord, "message_id" | "created_at">[] | undefined {
  return withConversationRelationalPrimary(database => database.prepare("SELECT message_id, created_at FROM session_messages WHERE session_id = ? AND role = 'user' ORDER BY created_at ASC, message_id ASC")
    .all(sessionId).map(value => {
      const source = value as SqlRow;
      return { message_id: String(source.message_id), created_at: String(source.created_at) };
    }));
}

export function listRecentPrimarySessionMessages(sessionId: string, limit: number): SessionMessageRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare("SELECT message_id, session_id, metadata_json FROM session_messages WHERE session_id = ? ORDER BY created_at DESC, message_id DESC LIMIT ?")
    .all(sessionId, limit).map(readMessageRow));
}

export function listPrimarySessionMessagesDescending(sessionId: string): SessionMessageRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare("SELECT message_id, session_id, metadata_json FROM session_messages WHERE session_id = ? ORDER BY created_at DESC, message_id DESC")
    .all(sessionId).map(readMessageRow));
}

export function listPrimarySessionMessagePage(sessionId: string, beforeMessageId: string, limit: number): SessionMessageRecord[] | undefined {
  return withConversationRelationalPrimary((database) => {
    const cursor = beforeMessageId
      ? row(database.prepare("SELECT created_at FROM session_messages WHERE session_id = ? AND message_id = ?").get(sessionId, beforeMessageId))
      : null;
    if (beforeMessageId && !cursor) return [];
    const statement = beforeMessageId
      ? database.prepare("SELECT message_id, session_id, metadata_json FROM session_messages WHERE session_id = ? AND (created_at, message_id) < (?, ?) ORDER BY created_at DESC, message_id DESC LIMIT ?")
      : database.prepare("SELECT message_id, session_id, metadata_json FROM session_messages WHERE session_id = ? ORDER BY created_at DESC, message_id DESC LIMIT ?");
    const values = beforeMessageId ? statement.all(sessionId, cursor!.created_at, beforeMessageId, limit) : statement.all(sessionId, limit);
    return values.map(readMessageRow);
  });
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function readActionRow(value: unknown): ConversationActionRecord {
  const source = row(value);
  if (!source) throw new Error("Conversation relational action query returned an invalid row.");
  const action = parseEnvelope<ConversationActionRecord>(source.record_json, "action");
  if (action.action_id !== source.action_id || action.session_id !== source.session_id || action.tool_name !== source.action_kind) {
    throw new Error("Conversation relational action envelope does not match relational identity columns.");
  }
  return action;
}

export function readPrimaryConversationAction(sessionId: string, actionId: string): ConversationActionRecord | null | undefined {
  return withConversationRelationalPrimary((database) => {
    const value = database.prepare(`SELECT a.action_id, a.session_id, a.action_kind, r.record_json
      FROM conversation_actions a JOIN conversation_action_records r ON r.action_id = a.action_id
      WHERE a.session_id = ? AND a.action_id = ?`).get(sessionId, actionId);
    return value ? readActionRow(value) : null;
  });
}

export function writePrimaryConversationAction(action: ConversationActionRecord): boolean {
  const result = withConversationRelationalPrimary((database) => database.transaction(() => {
    database.prepare(`INSERT INTO conversation_actions(
      action_id, session_id, action_kind, status, arguments_digest, arguments_schema_version,
      arguments_json, result_digest, result_schema_version, result_json, idempotency_key, created_at, terminal_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(action_id) DO UPDATE SET status=excluded.status, result_digest=excluded.result_digest,
      result_schema_version=excluded.result_schema_version, result_json=excluded.result_json,
      terminal_at=excluded.terminal_at`).run(
      action.action_id, action.session_id, action.tool_name, action.status, action.arguments_digest,
      JSON.stringify(action.arguments), action.result === null ? null : digest(action.result),
      action.result === null ? null : 1, action.result === null ? null : JSON.stringify(action.result),
      action.idempotency_key, action.created_at, action.completed_at,
    );
    database.prepare(`INSERT INTO conversation_action_records(action_id, record_schema_version, record_json, updated_at)
      VALUES (?, 1, ?, ?) ON CONFLICT(action_id) DO UPDATE SET record_json=excluded.record_json,
      updated_at=excluded.updated_at`).run(action.action_id, JSON.stringify(action), action.updated_at);
    return true;
  }), { write: true });
  return result === true;
}

export function listPrimaryConversationActions(sessionId: string, limit?: number): ConversationActionRecord[] | undefined {
  return withConversationRelationalPrimary((database) => {
    const bounded = limit === undefined ? null : Math.max(1, Math.min(500, Math.floor(limit)));
    const statement = bounded === null
      ? database.prepare(`SELECT a.action_id, a.session_id, a.action_kind, r.record_json
          FROM conversation_actions a JOIN conversation_action_records r ON r.action_id = a.action_id
          WHERE a.session_id = ? ORDER BY a.created_at ASC, a.action_id ASC`)
      : database.prepare(`SELECT a.action_id, a.session_id, a.action_kind, r.record_json FROM (
          SELECT * FROM conversation_actions WHERE session_id = ? ORDER BY created_at DESC, action_id DESC LIMIT ?
        ) a JOIN conversation_action_records r ON r.action_id = a.action_id ORDER BY a.created_at ASC, a.action_id ASC`);
    const values = bounded === null ? statement.all(sessionId) : statement.all(sessionId, bounded);
    return values.map(readActionRow);
  });
}

export function listPrimaryConversationActionsByStatuses(statuses: readonly string[]): ConversationActionRecord[] | undefined {
  if (!statuses.length) return [];
  return withConversationRelationalPrimary((database) => {
    const placeholders = statuses.map(() => "?").join(", ");
    const values = database.prepare(`SELECT a.action_id, a.session_id, a.action_kind, r.record_json
      FROM conversation_actions a JOIN conversation_action_records r ON r.action_id = a.action_id
      WHERE a.status IN (${placeholders}) ORDER BY a.created_at ASC, a.action_id ASC`).all(...statuses);
    return values.map(readActionRow);
  });
}

function readEventRow(value: unknown): ConversationEventRecord {
  const source = row(value);
  if (!source) throw new Error("Conversation relational event query returned an invalid row.");
  const event = parseEnvelope<ConversationEventRecord>(source.record_json, "event");
  if (event.event_id !== source.event_id || event.session_id !== source.session_id || event.sequence !== Number(source.sequence)) {
    throw new Error("Conversation relational event envelope does not match relational identity columns.");
  }
  return event;
}

export function appendPrimaryConversationEvent(
  input: Omit<ConversationEventRecord, "sequence">,
): ConversationEventRecord | undefined {
  return withConversationRelationalPrimary((database) => database.transaction(() => {
    if (input.idempotency_key) {
      const existing = database.prepare(`SELECT e.event_id, e.session_id, e.sequence, r.record_json
        FROM conversation_events e JOIN conversation_event_records r ON r.event_id=e.event_id
        WHERE e.session_id=? AND e.idempotency_key=?`).get(input.session_id, input.idempotency_key);
      if (existing) return readEventRow(existing);
    }
    const sequence = Number(row(database.prepare("SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM conversation_events WHERE session_id=?").get(input.session_id))?.sequence || 1);
    const event: ConversationEventRecord = { ...input, sequence };
    const candidateActionId = typeof event.payload.action_id === "string" ? event.payload.action_id : null;
    const actionId = candidateActionId && database.prepare("SELECT 1 FROM conversation_actions WHERE action_id=? AND session_id=?").get(candidateActionId, input.session_id)
      ? candidateActionId
      : null;
    database.prepare(`INSERT INTO conversation_events(event_id, session_id, sequence, event_type,
      payload_schema_version, payload_json, action_id, idempotency_key, created_at)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`).run(event.event_id, event.session_id, event.sequence,
      event.type, JSON.stringify(event.payload), actionId, event.idempotency_key, event.created_at);
    database.prepare(`INSERT INTO conversation_event_records(event_id, record_schema_version, record_json)
      VALUES (?, 1, ?)`).run(event.event_id, JSON.stringify(event));
    return event;
  }), { write: true });
}

export function listPrimaryConversationEvents(sessionId: string, afterSequence: number, limit: number): ConversationEventRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare(`SELECT e.event_id, e.session_id, e.sequence, r.record_json
    FROM conversation_events e JOIN conversation_event_records r ON r.event_id=e.event_id
    WHERE e.session_id=? AND e.sequence>? ORDER BY e.sequence ASC LIMIT ?`).all(sessionId, afterSequence, limit).map(readEventRow));
}

export function readPrimaryConversationEventByIdempotencyKey(sessionId: string, idempotencyKey: string): ConversationEventRecord | null | undefined {
  return withConversationRelationalPrimary((database) => {
    const value = database.prepare(`SELECT e.event_id, e.session_id, e.sequence, r.record_json
      FROM conversation_events e JOIN conversation_event_records r ON r.event_id=e.event_id
      WHERE e.session_id=? AND e.idempotency_key=?`).get(sessionId, idempotencyKey);
    return value ? readEventRow(value) : null;
  });
}

export function latestPrimaryConversationEventSequence(sessionId: string): number | undefined {
  return withConversationRelationalPrimary((database) => Number(row(database.prepare(
    "SELECT COALESCE(MAX(sequence), 0) AS sequence FROM conversation_events WHERE session_id=?",
  ).get(sessionId))?.sequence || 0));
}

export function deletePrimaryConversationEventsThrough(sessionId: string, throughSequence: number): number | undefined {
  return withConversationRelationalPrimary((database) => database.transaction(() => Number((database.prepare(
    "DELETE FROM conversation_events WHERE session_id=? AND sequence<=?",
  ).run(sessionId, throughSequence) as { changes?: number }).changes || 0)), { write: true });
}

function readRequestReceiptRow(value: unknown): ConversationRequestReceipt {
  const source = row(value);
  if (!source) throw new Error("Conversation relational request receipt query returned an invalid row.");
  let terminalPayload: Record<string, unknown> | null = null;
  if (source.terminal_payload_json !== null) {
    try {
      const parsed = JSON.parse(String(source.terminal_payload_json)) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      terminalPayload = parsed as Record<string, unknown>;
    } catch {
      throw new Error("Conversation relational request receipt terminal payload is invalid.");
    }
  }
  const receipt: ConversationRequestReceipt = {
    schema_version: 1,
    workspace_id: String(source.workspace_id || ""),
    session_id: String(source.session_id || ""),
    request_id: String(source.request_id || ""),
    request_digest: String(source.request_digest || ""),
    status: source.status === "terminal" ? "terminal" : "accepted",
    lease_id: typeof source.lease_id === "string" ? source.lease_id : null,
    checkpoint_id: typeof source.checkpoint_id === "string" ? source.checkpoint_id : null,
    terminal_type: typeof source.terminal_type === "string" ? source.terminal_type : null,
    terminal_payload: terminalPayload,
    terminal_sequence: Number.isInteger(source.terminal_sequence) && Number(source.terminal_sequence) > 0 ? Number(source.terminal_sequence) : null,
    accepted_at: String(source.accepted_at || ""),
    updated_at: String(source.updated_at || ""),
    terminal_at: typeof source.terminal_at === "string" ? source.terminal_at : null,
  };
  if (!receipt.workspace_id || !receipt.session_id || !receipt.request_id || !/^[a-f0-9]{64}$/u.test(receipt.request_digest) ||
      !receipt.accepted_at || !receipt.updated_at ||
      (receipt.status === "terminal" && (!receipt.terminal_type || !receipt.terminal_payload || !receipt.terminal_at))) {
    throw new Error("Conversation relational request receipt is invalid.");
  }
  return receipt;
}

export function readPrimaryConversationRequestReceipt(sessionId: string, requestId: string): ConversationRequestReceipt | null | undefined {
  return withConversationRelationalPrimary((database) => {
    const value = database.prepare(`SELECT session_id, request_id, workspace_id, request_digest, status, lease_id, checkpoint_id,
      terminal_type, terminal_payload_json, terminal_sequence, accepted_at, updated_at, terminal_at
      FROM conversation_request_receipts WHERE session_id=? AND request_id=?`).get(sessionId, requestId);
    return value ? readRequestReceiptRow(value) : null;
  });
}

export function claimPrimaryConversationRequestReceipt(receipt: ConversationRequestReceipt):
  | { receipt: ConversationRequestReceipt; claimed: boolean }
  | undefined {
  return withConversationRelationalPrimary((database) => database.transaction(() => {
    const inserted = database.prepare(`INSERT INTO conversation_request_receipts(
      session_id, request_id, workspace_id, request_digest, status, lease_id, checkpoint_id,
      terminal_type, terminal_payload_json, terminal_sequence, accepted_at, updated_at, terminal_at
    ) VALUES (?, ?, ?, ?, 'accepted', ?, NULL, NULL, NULL, NULL, ?, ?, NULL)
    ON CONFLICT(session_id, request_id) DO NOTHING`).run(
      receipt.session_id, receipt.request_id, receipt.workspace_id, receipt.request_digest, receipt.lease_id,
      receipt.accepted_at, receipt.updated_at,
    ) as { changes?: number };
    const value = database.prepare(`SELECT session_id, request_id, workspace_id, request_digest, status, lease_id, checkpoint_id,
      terminal_type, terminal_payload_json, terminal_sequence, accepted_at, updated_at, terminal_at
      FROM conversation_request_receipts WHERE session_id=? AND request_id=?`).get(receipt.session_id, receipt.request_id);
    if (!value) throw new Error("Conversation request receipt claim was not persisted.");
    return { receipt: readRequestReceiptRow(value), claimed: Number(inserted.changes || 0) === 1 };
  }), { write: true });
}

export function completePrimaryConversationRequestReceipt(receipt: ConversationRequestReceipt, leaseId: string): ConversationRequestReceipt | undefined {
  return withConversationRelationalPrimary((database) => database.transaction(() => {
    const updated = database.prepare(`UPDATE conversation_request_receipts
      SET status='terminal', checkpoint_id=?, terminal_type=?, terminal_payload_json=?, terminal_sequence=?, updated_at=?, terminal_at=?
      WHERE session_id=? AND request_id=? AND request_digest=? AND lease_id=? AND status='accepted'`).run(
      receipt.checkpoint_id, receipt.terminal_type, JSON.stringify(receipt.terminal_payload), receipt.terminal_sequence,
      receipt.updated_at, receipt.terminal_at, receipt.session_id, receipt.request_id, receipt.request_digest, leaseId,
    ) as { changes?: number };
    const value = database.prepare(`SELECT session_id, request_id, workspace_id, request_digest, status, lease_id, checkpoint_id,
      terminal_type, terminal_payload_json, terminal_sequence, accepted_at, updated_at, terminal_at
      FROM conversation_request_receipts WHERE session_id=? AND request_id=?`).get(receipt.session_id, receipt.request_id);
    if (!value) throw new Error("Conversation request receipt disappeared before terminal persistence.");
    const current = readRequestReceiptRow(value);
    if (Number(updated.changes || 0) === 0 && current.status !== "terminal") {
      throw new Error("Conversation request receipt terminal update was fenced.");
    }
    return current;
  }), { write: true });
}

export function updatePrimaryConversationRequestReceiptCheckpoint(receipt: ConversationRequestReceipt, leaseId: string): ConversationRequestReceipt | undefined {
  return withConversationRelationalPrimary((database) => database.transaction(() => {
    const updated = database.prepare(`UPDATE conversation_request_receipts SET checkpoint_id=?, updated_at=?
      WHERE session_id=? AND request_id=? AND request_digest=? AND lease_id=? AND status='accepted'`).run(
      receipt.checkpoint_id, receipt.updated_at, receipt.session_id, receipt.request_id, receipt.request_digest, leaseId,
    ) as { changes?: number };
    const value = database.prepare(`SELECT session_id, request_id, workspace_id, request_digest, status, lease_id, checkpoint_id,
      terminal_type, terminal_payload_json, terminal_sequence, accepted_at, updated_at, terminal_at
      FROM conversation_request_receipts WHERE session_id=? AND request_id=?`).get(receipt.session_id, receipt.request_id);
    if (!value) throw new Error("Conversation request receipt disappeared before checkpoint persistence.");
    const current = readRequestReceiptRow(value);
    if (Number(updated.changes || 0) === 0 && current.checkpoint_id !== receipt.checkpoint_id) {
      throw new Error("Conversation request receipt checkpoint update was fenced.");
    }
    return current;
  }), { write: true });
}

function readLeaseRow(value: unknown): ConversationTurnLease {
  const source = row(value);
  if (!source) throw new Error("Conversation relational lease query returned an invalid row.");
  const lease = parseEnvelope<ConversationTurnLease>(source.record_json, "turn lease");
  if (lease.lease_id !== source.lease_id || lease.session_id !== source.session_id || lease.fencing_token !== Number(source.fencing_token)) {
    throw new Error("Conversation relational turn lease envelope does not match relational identity columns.");
  }
  return lease;
}

export function readPrimaryConversationTurnLease(sessionId: string): ConversationTurnLease | null | undefined {
  return withConversationRelationalPrimary((database) => {
    const value = database.prepare(`SELECT l.lease_id, l.session_id, l.fencing_token, r.record_json
      FROM conversation_turn_leases l JOIN conversation_turn_lease_records r ON r.lease_id=l.lease_id
      WHERE l.session_id=? ORDER BY l.lease_generation DESC LIMIT 1`).get(sessionId);
    return value ? readLeaseRow(value) : null;
  });
}

export function acquirePrimaryConversationTurnLease(input: {
  lease: Omit<ConversationTurnLease, "lease_id" | "fencing_token">;
  replace?: Pick<ConversationTurnLease, "lease_id" | "fencing_token" | "heartbeat_sequence"> | null;
}): ConversationTurnLease | null | undefined {
  return withConversationRelationalPrimary((database) => database.transaction(() => {
    const activeValue = database.prepare(`SELECT l.lease_id, l.session_id, l.fencing_token, r.record_json
      FROM conversation_turn_leases l JOIN conversation_turn_lease_records r ON r.lease_id=l.lease_id
      WHERE l.session_id=? AND l.status='active'`).get(input.lease.session_id);
    if (activeValue) {
      const current = readLeaseRow(activeValue);
      if (!input.replace || current.lease_id !== input.replace.lease_id || current.fencing_token !== input.replace.fencing_token ||
          current.heartbeat_sequence !== input.replace.heartbeat_sequence) return null;
      database.prepare("UPDATE conversation_turn_leases SET status='expired', released_at=? WHERE lease_id=? AND status='active'")
        .run(input.lease.acquired_at, current.lease_id);
    }
    const previous = row(database.prepare(`SELECT COALESCE(MAX(lease_generation),0) AS generation,
      COALESCE(MAX(fencing_token),0) AS fencing_token FROM conversation_turn_leases WHERE session_id=?`).get(input.lease.session_id));
    const generation = Number(previous?.generation || 0) + 1;
    const fencingToken = Number(previous?.fencing_token || 0) + 1;
    const lease: ConversationTurnLease = { ...input.lease, lease_id: randomUUID(), fencing_token: fencingToken };
    database.prepare(`INSERT INTO conversation_turn_leases(lease_id, session_id, lease_generation, fencing_token,
      owner_id, request_id, status, acquired_at, expires_at, released_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`)
      .run(lease.lease_id, lease.session_id, generation, lease.fencing_token, lease.owner_id, lease.request_id, lease.acquired_at, lease.expires_at);
    database.prepare(`INSERT INTO conversation_turn_lease_records(lease_id, record_schema_version, record_json, updated_at)
      VALUES (?, 1, ?, ?)`).run(lease.lease_id, JSON.stringify(lease), lease.heartbeat_at);
    database.prepare(`INSERT INTO conversation_turn_lease_events(lease_event_id, lease_id, event_type, occurred_at, payload_json)
      VALUES (?, ?, 'acquired', ?, ?)`).run(`${lease.lease_id}:acquired`, lease.lease_id, lease.acquired_at,
      JSON.stringify({ fencing_token: lease.fencing_token, owner_id: lease.owner_id }));
    return lease;
  }), { write: true });
}

export function updatePrimaryConversationTurnLease(lease: ConversationTurnLease): boolean {
  const result = withConversationRelationalPrimary((database) => database.transaction(() => {
    const current = row(database.prepare("SELECT fencing_token, status FROM conversation_turn_leases WHERE lease_id=? AND session_id=?").get(lease.lease_id, lease.session_id));
    if (!current || Number(current.fencing_token) !== lease.fencing_token) return false;
    database.prepare("UPDATE conversation_turn_leases SET status=?, expires_at=?, released_at=? WHERE lease_id=?")
      .run(lease.status, lease.expires_at, lease.status === "released" ? lease.heartbeat_at : null, lease.lease_id);
    database.prepare("UPDATE conversation_turn_lease_records SET record_json=?, updated_at=? WHERE lease_id=?")
      .run(JSON.stringify(lease), lease.heartbeat_at, lease.lease_id);
    if (lease.status === "released" && current.status === "active") {
      database.prepare(`INSERT OR IGNORE INTO conversation_turn_lease_events(lease_event_id, lease_id, event_type, occurred_at, payload_json)
        VALUES (?, ?, 'released', ?, ?)`).run(`${lease.lease_id}:released`, lease.lease_id, lease.heartbeat_at,
        JSON.stringify({ fencing_token: lease.fencing_token }));
    }
    return true;
  }), { write: true });
  return result === true;
}

function extensionRecord<T extends { session_id: string }>(value: unknown, table: string, idColumn: string, id: string): T {
  const source = row(value);
  if (!source) throw new Error(`Conversation relational ${table} query returned an invalid row.`);
  const record = parseEnvelope<T>(source.record_json, table);
  if (record.session_id !== source.session_id || String((record as Record<string, unknown>)[idColumn]) !== id) {
    throw new Error(`Conversation relational ${table} envelope does not match relational identity columns.`);
  }
  return record;
}

export function writePrimarySessionAttachment(record: SessionAttachmentRecord): boolean {
  return withConversationRelationalPrimary((database) => {
    database.prepare(`INSERT INTO session_attachments(attachment_id, session_id, name, storage_uri, mime_type, size_bytes, kind, summary, created_by, created_at, metadata_json, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(attachment_id) DO UPDATE SET name=excluded.name, storage_uri=excluded.storage_uri, mime_type=excluded.mime_type, size_bytes=excluded.size_bytes, kind=excluded.kind, summary=excluded.summary, created_by=excluded.created_by, created_at=excluded.created_at, metadata_json=excluded.metadata_json, record_json=excluded.record_json`)
      .run(record.attachment_id, record.session_id, record.name, record.storage_uri, record.mime_type, record.size_bytes, record.kind, record.summary, record.created_by, record.created_at, JSON.stringify(record.metadata), JSON.stringify(record));
    return true;
  }, { write: true }) === true;
}

export function listPrimarySessionAttachments(sessionId: string): SessionAttachmentRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare("SELECT attachment_id, session_id, record_json FROM session_attachments WHERE session_id=? ORDER BY created_at, attachment_id")
    .all(sessionId).map((item) => extensionRecord<SessionAttachmentRecord>(item, "session attachment", "attachment_id", String(row(item)?.attachment_id || ""))));
}

export function deletePrimarySessionAttachment(sessionId: string, attachmentId: string): SessionAttachmentRecord | null | undefined {
  return withConversationRelationalPrimary((database) => database.transaction(() => {
    const value = database.prepare("SELECT attachment_id, session_id, record_json FROM session_attachments WHERE session_id=? AND attachment_id=?").get(sessionId, attachmentId);
    if (!value) return null;
    const record = extensionRecord<SessionAttachmentRecord>(value, "session attachment", "attachment_id", attachmentId);
    database.prepare("DELETE FROM session_attachments WHERE attachment_id=?").run(attachmentId);
    return record;
  }), { write: true });
}

export function writePrimarySessionIntervention(record: SessionInterventionRecord): boolean {
  return withConversationRelationalPrimary((database) => {
    database.prepare(`INSERT INTO session_interventions(intervention_id, session_id, run_id, node_run_id, requested_by, kind, status, content, summary, interpreted_intent, patch_preview_json, metadata_json, record_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(intervention_id) DO UPDATE SET run_id=excluded.run_id, node_run_id=excluded.node_run_id, requested_by=excluded.requested_by, kind=excluded.kind, status=excluded.status, content=excluded.content, summary=excluded.summary, interpreted_intent=excluded.interpreted_intent, patch_preview_json=excluded.patch_preview_json, metadata_json=excluded.metadata_json, record_json=excluded.record_json, updated_at=excluded.updated_at`)
      .run(record.intervention_id, record.session_id, record.run_id, record.node_run_id, record.requested_by, record.kind, record.status, record.content, record.summary, record.interpreted_intent, JSON.stringify(record.patch_preview), JSON.stringify(record.metadata), JSON.stringify(record), record.created_at, record.updated_at);
    return true;
  }, { write: true }) === true;
}

function mapIntervention(value: unknown): SessionInterventionRecord {
  const source = row(value);
  return extensionRecord<SessionInterventionRecord>(value, "session intervention", "intervention_id", String(source?.intervention_id || ""));
}
export function listPrimarySessionInterventions(sessionId: string): SessionInterventionRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare("SELECT intervention_id, session_id, record_json FROM session_interventions WHERE session_id=? ORDER BY created_at, intervention_id").all(sessionId).map(mapIntervention));
}
export function listPrimaryRunInterventions(runId: string): SessionInterventionRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare("SELECT intervention_id, session_id, record_json FROM session_interventions WHERE run_id=? ORDER BY created_at, intervention_id").all(runId).map(mapIntervention));
}

export function writePrimaryTaskCheckpoint(record: TaskCheckpointRecord): boolean {
  return withConversationRelationalPrimary((database) => {
    database.prepare(`INSERT INTO task_checkpoints(checkpoint_id, workspace_id, session_id, resume_from_checkpoint_id, autonomy_mode, status, reason, version, source_user_message_id, source_assistant_message_id, resume_attempts, max_resume_attempts, auto_resume_eligible, created_at, updated_at, completed_at, payload_json, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(checkpoint_id) DO UPDATE SET status=excluded.status, reason=excluded.reason, version=excluded.version, source_assistant_message_id=excluded.source_assistant_message_id, resume_attempts=excluded.resume_attempts, max_resume_attempts=excluded.max_resume_attempts, auto_resume_eligible=excluded.auto_resume_eligible, updated_at=excluded.updated_at, completed_at=excluded.completed_at, payload_json=excluded.payload_json, record_json=excluded.record_json`)
      .run(record.checkpoint_id, record.workspace_id, record.session_id, record.resume_from_checkpoint_id, record.autonomy_mode, record.status, record.reason, record.version, record.source_user_message_id, record.source_assistant_message_id, record.resume_attempts, record.max_resume_attempts, record.auto_resume_eligible ? 1 : 0, record.created_at, record.updated_at, record.completed_at, JSON.stringify({ goal: record.goal, progress_summary: record.progress_summary, context_summary: record.context_summary, context_snapshot: record.context_snapshot, next_action: record.next_action, provider_state: record.provider_state, route_profile: record.route_profile, continuation_mode: record.continuation_mode, reused_action_ids: record.reused_action_ids, continuation_source_checkpoint_id: record.continuation_source_checkpoint_id, provider_message_format_version: record.provider_message_format_version, long_task_runtime: record.long_task_runtime, transitions: record.transitions, last_error_code: record.last_error_code, last_error_message: record.last_error_message }), JSON.stringify(record));
    return true;
  }, { write: true }) === true;
}
function mapCheckpoint(value: unknown): TaskCheckpointRecord {
  const source = row(value);
  return extensionRecord<TaskCheckpointRecord>(value, "task checkpoint", "checkpoint_id", String(source?.checkpoint_id || ""));
}
export function listPrimaryTaskCheckpoints(workspaceId: string, sessionId: string): TaskCheckpointRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare("SELECT checkpoint_id, session_id, record_json FROM task_checkpoints WHERE workspace_id=? AND session_id=? ORDER BY version DESC, updated_at DESC, checkpoint_id DESC").all(workspaceId, sessionId).map(mapCheckpoint));
}
export function readPrimaryTaskCheckpoint(workspaceId: string, sessionId: string, checkpointId: string): TaskCheckpointRecord | null | undefined {
  return withConversationRelationalPrimary((database) => {
    const value = database.prepare("SELECT checkpoint_id, session_id, record_json FROM task_checkpoints WHERE workspace_id=? AND session_id=? AND checkpoint_id=?").get(workspaceId, sessionId, checkpointId);
    return value ? mapCheckpoint(value) : null;
  });
}
export function listAllPrimaryTaskCheckpoints(): TaskCheckpointRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare("SELECT checkpoint_id, session_id, record_json FROM task_checkpoints ORDER BY workspace_id, session_id, version DESC, updated_at DESC").all().map(mapCheckpoint));
}

/**
 * Return only checkpoint lineages whose latest checkpoint is non-terminal.
 * Startup recovery should not deserialize the complete historical checkpoint
 * table just to discover that most sessions are already finished.
 */
export function listPrimaryTaskCheckpointsForRecovery(): TaskCheckpointRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare(`
    WITH ranked AS (
      SELECT checkpoint_id, workspace_id, session_id, status, version, updated_at,
        ROW_NUMBER() OVER (
          PARTITION BY workspace_id, session_id
          ORDER BY version DESC, updated_at DESC, checkpoint_id DESC
        ) AS checkpoint_rank
      FROM task_checkpoints
    ), active_lineages AS (
      SELECT workspace_id, session_id
      FROM ranked
      WHERE checkpoint_rank = 1
        AND status IN ('in_progress', 'resumable', 'waiting_human')
    )
    SELECT checkpoints.checkpoint_id, checkpoints.session_id, checkpoints.record_json
    FROM task_checkpoints AS checkpoints
    INNER JOIN active_lineages
      ON active_lineages.workspace_id = checkpoints.workspace_id
      AND active_lineages.session_id = checkpoints.session_id
    ORDER BY checkpoints.workspace_id, checkpoints.session_id, checkpoints.version DESC, checkpoints.updated_at DESC
  `).all().map(mapCheckpoint));
}

export function writePrimaryTaskWorkspace(record: TaskWorkspaceRecord): boolean {
  return withConversationRelationalPrimary((database) => {
    database.prepare(`INSERT INTO task_workspaces(task_workspace_id, workspace_id, session_id, project_id, binding_id, output_relative_path, status, created_at, updated_at, archived_at, metadata_json, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET task_workspace_id=excluded.task_workspace_id, workspace_id=excluded.workspace_id, project_id=excluded.project_id, binding_id=excluded.binding_id, output_relative_path=excluded.output_relative_path, status=excluded.status, updated_at=excluded.updated_at, archived_at=excluded.archived_at, metadata_json=excluded.metadata_json, record_json=excluded.record_json`)
      .run(record.task_workspace_id, record.workspace_id, record.session_id, record.project_id, record.binding_id, record.output_relative_path, record.status, record.created_at, record.updated_at, record.archived_at, JSON.stringify(record.metadata), JSON.stringify(record));
    return true;
  }, { write: true }) === true;
}
export function readPrimaryTaskWorkspace(sessionId: string): TaskWorkspaceRecord | null | undefined {
  return withConversationRelationalPrimary((database) => {
    const value = database.prepare("SELECT task_workspace_id, session_id, record_json FROM task_workspaces WHERE session_id=?").get(sessionId);
    return value ? extensionRecord<TaskWorkspaceRecord>(value, "task workspace", "task_workspace_id", String(row(value)?.task_workspace_id || "")) : null;
  });
}

export function writePrimarySessionBulkArchiveOperation(record: SessionBulkArchiveOperation): boolean {
  return withConversationRelationalPrimary((database) => database.transaction(() => {
    database.prepare(`INSERT INTO session_bulk_archive_operations(workspace_id, idempotency_key, request_digest, status, response_json, created_at, updated_at, completed_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, idempotency_key) DO UPDATE SET request_digest=excluded.request_digest, status=excluded.status, response_json=excluded.response_json, updated_at=excluded.updated_at, completed_at=excluded.completed_at, record_json=excluded.record_json`)
      .run(record.workspace_id, record.idempotency_key, record.request_digest, record.status, record.response === null ? null : JSON.stringify(record.response), record.created_at, record.updated_at, record.completed_at, JSON.stringify(record));
    database.prepare("DELETE FROM session_bulk_archive_results WHERE workspace_id=? AND idempotency_key=?").run(record.workspace_id, record.idempotency_key);
    const insert = database.prepare("INSERT INTO session_bulk_archive_results(workspace_id, idempotency_key, session_id, status, title, archived_at, archived_by, updated_at, code, message, result_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const result of record.results) insert.run(record.workspace_id, record.idempotency_key, result.session_id, result.status, result.title || null, result.archived_at || null, result.archived_by || null, result.updated_at || null, result.code || null, result.message || null, JSON.stringify(result));
    return true;
  }), { write: true }) === true;
}
export function readPrimarySessionBulkArchiveOperation(workspaceId: string, idempotencyKey: string): SessionBulkArchiveOperation | null | undefined {
  return withConversationRelationalPrimary((database) => {
    const value = row(database.prepare("SELECT record_json FROM session_bulk_archive_operations WHERE workspace_id=? AND idempotency_key=?").get(workspaceId, idempotencyKey));
    if (!value) return null;
    const record = parseEnvelope<SessionBulkArchiveOperation>(value.record_json, "session bulk archive operation");
    if (record.workspace_id !== workspaceId || record.idempotency_key !== idempotencyKey) throw new Error("Conversation relational session bulk archive envelope does not match identity columns.");
    return record;
  });
}

export function writePrimaryConversationCodingTransaction(record: ConversationCodingTransaction): boolean {
  return withConversationRelationalPrimary((database) => database.transaction(() => {
    database.prepare(`INSERT INTO conversation_coding_transactions(transaction_id, workspace_id, session_id, workspace_binding_id, source_root, sandbox_root, status, change_set_id, operation_ledger_overflow_json, idempotency_index_json, path_claims_json, created_at, updated_at, closed_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET transaction_id=excluded.transaction_id, workspace_id=excluded.workspace_id, workspace_binding_id=excluded.workspace_binding_id, source_root=excluded.source_root, sandbox_root=excluded.sandbox_root, status=excluded.status, change_set_id=excluded.change_set_id, operation_ledger_overflow_json=excluded.operation_ledger_overflow_json, idempotency_index_json=excluded.idempotency_index_json, path_claims_json=excluded.path_claims_json, updated_at=excluded.updated_at, closed_at=excluded.closed_at, record_json=excluded.record_json`)
      .run(record.transaction_id, record.workspace_id, record.session_id, record.workspace_binding_id, record.source_root, record.sandbox_root, record.status, record.change_set_id, JSON.stringify(record.operation_ledger_overflow), JSON.stringify(record.idempotency_index), JSON.stringify(record.path_claims), record.created_at, record.updated_at, record.closed_at, JSON.stringify(record));
    database.prepare("DELETE FROM conversation_coding_operation_ledger WHERE transaction_id=?").run(record.transaction_id);
    const insert = database.prepare("INSERT INTO conversation_coding_operation_ledger(transaction_id, idempotency_key, kind, status, summary, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const entry of record.operation_ledger) insert.run(record.transaction_id, entry.idempotency_key, entry.kind, entry.status, entry.summary, JSON.stringify(entry.result), entry.created_at);
    return true;
  }), { write: true }) === true;
}
export function readPrimaryConversationCodingTransaction(sessionId: string): ConversationCodingTransaction | null | undefined {
  return withConversationRelationalPrimary((database) => {
    const value = row(database.prepare("SELECT session_id, record_json FROM conversation_coding_transactions WHERE session_id=?").get(sessionId));
    if (!value) return null;
    const record = parseEnvelope<ConversationCodingTransaction>(value.record_json, "conversation coding transaction");
    if (record.session_id !== sessionId) throw new Error("Conversation relational coding transaction envelope does not match identity columns.");
    return record;
  });
}

export function listPrimaryConversationCodingTransactionsWithUnknownOperations(
  workspaceId: string,
): ConversationCodingTransaction[] | undefined {
  return withConversationRelationalPrimary((database) => {
    const values = database.prepare(`SELECT DISTINCT t.session_id, t.record_json
      FROM conversation_coding_transactions t
      INNER JOIN conversation_coding_operation_ledger l ON l.transaction_id = t.transaction_id
      WHERE t.workspace_id = ? AND l.status = 'unknown'`).all(workspaceId);
    return values.map((entry) => {
      const source = row(entry);
      if (!source) throw new Error("Conversation relational coding transaction query returned an invalid row.");
      return parseEnvelope<ConversationCodingTransaction>(source.record_json, "conversation coding transaction");
    });
  });
}

export function writePrimaryWorkspaceService(record: WorkspaceServiceRecord): boolean {
  return withConversationRelationalPrimary((database) => {
    database.prepare(`INSERT INTO workspace_services(service_id, session_id, workspace_id, workspace_binding_id, container_name, command, args_json, cwd, env_json, host_port, container_port, allowed_origin, preview_session_id, status, last_heartbeat_at, created_at, updated_at, stopped_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(service_id) DO UPDATE SET session_id=excluded.session_id, workspace_id=excluded.workspace_id, workspace_binding_id=excluded.workspace_binding_id, container_name=excluded.container_name, command=excluded.command, args_json=excluded.args_json, cwd=excluded.cwd, env_json=excluded.env_json, host_port=excluded.host_port, container_port=excluded.container_port, allowed_origin=excluded.allowed_origin, preview_session_id=excluded.preview_session_id, status=excluded.status, last_heartbeat_at=excluded.last_heartbeat_at, updated_at=excluded.updated_at, stopped_at=excluded.stopped_at, record_json=excluded.record_json`)
      .run(record.service_id, record.session_id, record.workspace_id, record.workspace_binding_id, record.container_name, record.command, JSON.stringify(record.args), record.cwd, JSON.stringify(record.env), record.host_port, record.container_port, record.allowed_origin, record.preview_session_id, record.status, record.last_heartbeat_at, record.created_at, record.updated_at, record.stopped_at, JSON.stringify(record));
    return true;
  }, { write: true }) === true;
}
function mapWorkspaceService(value: unknown): WorkspaceServiceRecord {
  const source = row(value);
  return extensionRecord<WorkspaceServiceRecord>(value, "workspace service", "service_id", String(source?.service_id || ""));
}
export function readPrimaryWorkspaceService(serviceId: string): WorkspaceServiceRecord | null | undefined {
  return withConversationRelationalPrimary((database) => { const value = database.prepare("SELECT service_id, session_id, record_json FROM workspace_services WHERE service_id=?").get(serviceId); return value ? mapWorkspaceService(value) : null; });
}
export function listPrimaryWorkspaceServices(sessionId: string): WorkspaceServiceRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare("SELECT service_id, session_id, record_json FROM workspace_services WHERE session_id=? ORDER BY updated_at DESC, service_id").all(sessionId).map(mapWorkspaceService));
}
export function listAllPrimaryWorkspaceServices(): WorkspaceServiceRecord[] | undefined {
  return withConversationRelationalPrimary((database) => database.prepare("SELECT service_id, session_id, record_json FROM workspace_services").all().map(mapWorkspaceService));
}
export function deletePrimaryWorkspaceService(serviceId: string): boolean | undefined {
  return withConversationRelationalPrimary((database) => Number((database.prepare("DELETE FROM workspace_services WHERE service_id=?").run(serviceId) as { changes?: number }).changes || 0) > 0, { write: true });
}
