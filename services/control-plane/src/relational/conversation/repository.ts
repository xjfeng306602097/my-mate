import {
  applyConversationRelationalSchema,
  type SqliteDatabase,
} from "./schema.js";

type SqlRow = Record<string, unknown>;

export interface RelationalSession {
  readonly session_id: string;
  readonly workspace_id: string;
  readonly parent_session_id: string | null;
  readonly root_session_id: string | null;
  readonly status: string;
  readonly execution_preference: string;
  readonly metadata_schema_version: number;
  readonly metadata_json: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly row_version: number;
}

export interface RelationalSessionMessage {
  readonly message_id: string;
  readonly session_id: string;
  readonly sequence: number;
  readonly role: string;
  readonly content: string;
  readonly provider_connection_id: string | null;
  readonly provider_model: string | null;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly idempotency_key: string | null;
  readonly metadata_schema_version: number;
  readonly metadata_json: string;
  readonly created_at: string;
}

export interface RelationalConversationAction {
  readonly action_id: string;
  readonly session_id: string;
  readonly action_kind: string;
  readonly status: string;
  readonly arguments_digest: string;
  readonly arguments_schema_version: number;
  readonly arguments_json: string;
  readonly result_digest: string | null;
  readonly result_schema_version: number | null;
  readonly result_json: string | null;
  readonly idempotency_key: string | null;
  readonly created_at: string;
  readonly terminal_at: string | null;
}

export interface RelationalConversationEvent {
  readonly event_id: string;
  readonly session_id: string;
  readonly sequence: number;
  readonly event_type: string;
  readonly payload_schema_version: number;
  readonly payload_json: string;
  readonly action_id: string | null;
  readonly idempotency_key: string | null;
  readonly created_at: string;
}

export interface RelationalConversationTurnLease {
  readonly lease_id: string;
  readonly session_id: string;
  readonly lease_generation: number;
  readonly fencing_token: number;
  readonly owner_id: string;
  readonly request_id: string | null;
  readonly status: "active" | "released" | "expired";
  readonly acquired_at: string;
  readonly expires_at: string;
  readonly released_at: string | null;
}

export interface CreateSessionInput {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly parentSessionId?: string | null;
  readonly rootSessionId?: string | null;
  readonly status: string;
  readonly executionPreference: string;
  readonly metadataJson?: string;
  readonly metadataSchemaVersion?: number;
  readonly createdAt: string;
  readonly updatedAt?: string;
}

export interface AppendMessageInput {
  readonly messageId: string;
  readonly sessionId: string;
  readonly sequence: number;
  readonly role: string;
  readonly content: string;
  readonly providerConnectionId?: string | null;
  readonly providerModel?: string | null;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly idempotencyKey?: string | null;
  readonly metadataJson?: string;
  readonly metadataSchemaVersion?: number;
  readonly createdAt: string;
}

export interface AppendActionInput {
  readonly actionId: string;
  readonly sessionId: string;
  readonly actionKind: string;
  readonly status: string;
  readonly argumentsDigest: string;
  readonly argumentsJson?: string;
  readonly argumentsSchemaVersion?: number;
  readonly resultDigest?: string | null;
  readonly resultJson?: string | null;
  readonly resultSchemaVersion?: number | null;
  readonly idempotencyKey?: string | null;
  readonly createdAt: string;
  readonly terminalAt?: string | null;
}

export interface AppendEventInput {
  readonly eventId: string;
  readonly sessionId: string;
  readonly sequence: number;
  readonly eventType: string;
  readonly payloadJson?: string;
  readonly payloadSchemaVersion?: number;
  readonly actionId?: string | null;
  readonly idempotencyKey?: string | null;
  readonly createdAt: string;
}

export interface AcquireTurnLeaseInput {
  readonly leaseId: string;
  readonly sessionId: string;
  readonly leaseGeneration: number;
  readonly fencingToken: number;
  readonly ownerId: string;
  readonly requestId?: string | null;
  readonly acquiredAt: string;
  readonly expiresAt: string;
}

function asRow(value: unknown): SqlRow | undefined {
  return value && typeof value === "object" ? value as SqlRow : undefined;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function requiredString(row: SqlRow, key: string): string {
  const value = asString(row[key]);
  if (value === null) throw new Error(`SQLite conversation row is missing ${key}.`);
  return value;
}

function requiredNumber(row: SqlRow, key: string): number {
  const value = asNumber(row[key]);
  if (value === null) throw new Error(`SQLite conversation row is missing ${key}.`);
  return value;
}

function mapSession(value: unknown): RelationalSession | undefined {
  const row = asRow(value);
  if (!row) return undefined;
  return {
    session_id: requiredString(row, "session_id"), workspace_id: requiredString(row, "workspace_id"),
    parent_session_id: asString(row.parent_session_id), root_session_id: asString(row.root_session_id),
    status: requiredString(row, "status"), execution_preference: requiredString(row, "execution_preference"),
    metadata_schema_version: requiredNumber(row, "metadata_schema_version"), metadata_json: requiredString(row, "metadata_json"),
    created_at: requiredString(row, "created_at"), updated_at: requiredString(row, "updated_at"), row_version: requiredNumber(row, "row_version"),
  };
}

function mapMessage(value: unknown): RelationalSessionMessage | undefined {
  const row = asRow(value);
  if (!row) return undefined;
  return {
    message_id: requiredString(row, "message_id"), session_id: requiredString(row, "session_id"), sequence: requiredNumber(row, "sequence"),
    role: requiredString(row, "role"), content: requiredString(row, "content"), provider_connection_id: asString(row.provider_connection_id),
    provider_model: asString(row.provider_model), input_tokens: asNumber(row.input_tokens), output_tokens: asNumber(row.output_tokens),
    idempotency_key: asString(row.idempotency_key), metadata_schema_version: requiredNumber(row, "metadata_schema_version"),
    metadata_json: requiredString(row, "metadata_json"), created_at: requiredString(row, "created_at"),
  };
}

function mapAction(value: unknown): RelationalConversationAction | undefined {
  const row = asRow(value);
  if (!row) return undefined;
  return {
    action_id: requiredString(row, "action_id"), session_id: requiredString(row, "session_id"), action_kind: requiredString(row, "action_kind"),
    status: requiredString(row, "status"), arguments_digest: requiredString(row, "arguments_digest"),
    arguments_schema_version: requiredNumber(row, "arguments_schema_version"), arguments_json: requiredString(row, "arguments_json"),
    result_digest: asString(row.result_digest), result_schema_version: asNumber(row.result_schema_version), result_json: asString(row.result_json),
    idempotency_key: asString(row.idempotency_key), created_at: requiredString(row, "created_at"), terminal_at: asString(row.terminal_at),
  };
}

function mapEvent(value: unknown): RelationalConversationEvent | undefined {
  const row = asRow(value);
  if (!row) return undefined;
  return {
    event_id: requiredString(row, "event_id"), session_id: requiredString(row, "session_id"), sequence: requiredNumber(row, "sequence"),
    event_type: requiredString(row, "event_type"), payload_schema_version: requiredNumber(row, "payload_schema_version"),
    payload_json: requiredString(row, "payload_json"), action_id: asString(row.action_id),
    idempotency_key: asString(row.idempotency_key), created_at: requiredString(row, "created_at"),
  };
}

function mapLease(value: unknown): RelationalConversationTurnLease | undefined {
  const row = asRow(value);
  if (!row) return undefined;
  const status = requiredString(row, "status");
  if (status !== "active" && status !== "released" && status !== "expired") throw new Error(`Unknown turn lease status ${status}.`);
  return {
    lease_id: requiredString(row, "lease_id"), session_id: requiredString(row, "session_id"), lease_generation: requiredNumber(row, "lease_generation"),
    fencing_token: requiredNumber(row, "fencing_token"), owner_id: requiredString(row, "owner_id"), request_id: asString(row.request_id),
    status, acquired_at: requiredString(row, "acquired_at"), expires_at: requiredString(row, "expires_at"), released_at: asString(row.released_at),
  };
}

function requireRow<T>(value: T | undefined, noun: string): T {
  if (!value) throw new Error(`Failed to read persisted ${noun}.`);
  return value;
}

function withTransaction<T>(database: SqliteDatabase, operation: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch { /* the transaction may already be closed */ }
    throw error;
  }
}

/**
 * Isolated repository/adaptor for the first relational shadow slice.
 *
 * It intentionally owns no application-level retry, state transition, or JSON
 * compatibility behaviour. Existing stores must keep their current semantics
 * until a later cutover explicitly delegates to this repository.
 */
export function createConversationRelationalRepository(database: SqliteDatabase) {
  applyConversationRelationalSchema(database);

  const readSession = database.prepare("SELECT * FROM sessions WHERE session_id = ?");
  const readMessage = database.prepare("SELECT * FROM session_messages WHERE message_id = ?");
  const readMessageByIdempotency = database.prepare("SELECT * FROM session_messages WHERE session_id = ? AND idempotency_key = ?");
  const readAction = database.prepare("SELECT * FROM conversation_actions WHERE action_id = ?");
  const readActionByIdempotency = database.prepare("SELECT * FROM conversation_actions WHERE session_id = ? AND action_kind = ? AND idempotency_key = ?");
  const readEvent = database.prepare("SELECT * FROM conversation_events WHERE event_id = ?");
  const readEventByIdempotency = database.prepare("SELECT * FROM conversation_events WHERE session_id = ? AND idempotency_key = ?");
  const readLease = database.prepare("SELECT * FROM conversation_turn_leases WHERE lease_id = ?");
  const readActiveLease = database.prepare("SELECT * FROM conversation_turn_leases WHERE session_id = ? AND status = 'active'");

  return {
    createSession(input: CreateSessionInput): RelationalSession {
      database.prepare(`
        INSERT INTO sessions(session_id, workspace_id, parent_session_id, root_session_id, status, execution_preference,
          metadata_schema_version, metadata_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(input.sessionId, input.workspaceId, input.parentSessionId ?? null, input.rootSessionId ?? null, input.status,
        input.executionPreference, input.metadataSchemaVersion ?? 1, input.metadataJson ?? "{}", input.createdAt, input.updatedAt ?? input.createdAt);
      return requireRow(mapSession(readSession.get(input.sessionId)), "session");
    },

    getSession(sessionId: string): RelationalSession | undefined { return mapSession(readSession.get(sessionId)); },

    appendMessage(input: AppendMessageInput): RelationalSessionMessage {
      if (input.idempotencyKey) {
        const existing = mapMessage(readMessageByIdempotency.get(input.sessionId, input.idempotencyKey));
        if (existing) return existing;
      }
      database.prepare(`
        INSERT INTO session_messages(message_id, session_id, sequence, role, content, provider_connection_id, provider_model,
          input_tokens, output_tokens, idempotency_key, metadata_schema_version, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(input.messageId, input.sessionId, input.sequence, input.role, input.content, input.providerConnectionId ?? null,
        input.providerModel ?? null, input.inputTokens ?? null, input.outputTokens ?? null, input.idempotencyKey ?? null,
        input.metadataSchemaVersion ?? 1, input.metadataJson ?? "{}", input.createdAt);
      return requireRow(mapMessage(readMessage.get(input.messageId)), "session message");
    },

    listMessages(sessionId: string, afterSequence = 0): readonly RelationalSessionMessage[] {
      return database.prepare("SELECT * FROM session_messages WHERE session_id = ? AND sequence > ? ORDER BY sequence ASC")
        .all(sessionId, afterSequence).map(mapMessage).filter((row): row is RelationalSessionMessage => Boolean(row));
    },

    appendAction(input: AppendActionInput): RelationalConversationAction {
      if (input.idempotencyKey) {
        const existing = mapAction(readActionByIdempotency.get(input.sessionId, input.actionKind, input.idempotencyKey));
        if (existing) return existing;
      }
      database.prepare(`
        INSERT INTO conversation_actions(action_id, session_id, action_kind, status, arguments_digest, arguments_schema_version,
          arguments_json, result_digest, result_schema_version, result_json, idempotency_key, created_at, terminal_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(input.actionId, input.sessionId, input.actionKind, input.status, input.argumentsDigest, input.argumentsSchemaVersion ?? 1,
        input.argumentsJson ?? "{}", input.resultDigest ?? null, input.resultSchemaVersion ?? null, input.resultJson ?? null,
        input.idempotencyKey ?? null, input.createdAt, input.terminalAt ?? null);
      return requireRow(mapAction(readAction.get(input.actionId)), "conversation action");
    },

    appendEvent(input: AppendEventInput): RelationalConversationEvent {
      if (input.idempotencyKey) {
        const existing = mapEvent(readEventByIdempotency.get(input.sessionId, input.idempotencyKey));
        if (existing) return existing;
      }
      database.prepare(`
        INSERT INTO conversation_events(event_id, session_id, sequence, event_type, payload_schema_version, payload_json,
          action_id, idempotency_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(input.eventId, input.sessionId, input.sequence, input.eventType, input.payloadSchemaVersion ?? 1,
        input.payloadJson ?? "{}", input.actionId ?? null, input.idempotencyKey ?? null, input.createdAt);
      return requireRow(mapEvent(readEvent.get(input.eventId)), "conversation event");
    },

    listEvents(sessionId: string, afterSequence = 0): readonly RelationalConversationEvent[] {
      return database.prepare("SELECT * FROM conversation_events WHERE session_id = ? AND sequence > ? ORDER BY sequence ASC")
        .all(sessionId, afterSequence).map(mapEvent).filter((row): row is RelationalConversationEvent => Boolean(row));
    },

    acquireTurnLease(input: AcquireTurnLeaseInput): RelationalConversationTurnLease | null {
      return withTransaction(database, () => {
        if (mapLease(readActiveLease.get(input.sessionId))) return null;
        database.prepare(`
          INSERT INTO conversation_turn_leases(lease_id, session_id, lease_generation, fencing_token, owner_id, request_id,
            status, acquired_at, expires_at, released_at)
          VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)
        `).run(input.leaseId, input.sessionId, input.leaseGeneration, input.fencingToken, input.ownerId, input.requestId ?? null,
          input.acquiredAt, input.expiresAt);
        database.prepare(`
          INSERT INTO conversation_turn_lease_events(lease_event_id, lease_id, event_type, occurred_at, payload_json)
          VALUES (?, ?, 'acquired', ?, ?)
        `).run(`${input.leaseId}:acquired`, input.leaseId, input.acquiredAt,
          JSON.stringify({ lease_generation: input.leaseGeneration, fencing_token: input.fencingToken, owner_id: input.ownerId }));
        return requireRow(mapLease(readLease.get(input.leaseId)), "conversation turn lease");
      });
    },

    releaseTurnLease(input: { leaseId: string; fencingToken: number; releasedAt: string }): boolean {
      return withTransaction(database, () => {
        const lease = mapLease(readLease.get(input.leaseId));
        if (!lease || lease.status !== "active" || lease.fencing_token !== input.fencingToken) return false;
        database.prepare("UPDATE conversation_turn_leases SET status = 'released', released_at = ? WHERE lease_id = ? AND status = 'active'")
          .run(input.releasedAt, input.leaseId);
        database.prepare(`
          INSERT INTO conversation_turn_lease_events(lease_event_id, lease_id, event_type, occurred_at, payload_json)
          VALUES (?, ?, 'released', ?, ?)
        `).run(`${input.leaseId}:released`, input.leaseId, input.releasedAt,
          JSON.stringify({ fencing_token: input.fencingToken }));
        return true;
      });
    },

    assertTurnLeaseFence(input: { sessionId: string; leaseId: string; fencingToken: number }): boolean {
      const active = mapLease(readActiveLease.get(input.sessionId));
      return Boolean(active && active.lease_id === input.leaseId && active.fencing_token === input.fencingToken);
    },

    /** A future store integration should call this only inside its existing transaction coordinator. */
    withTransaction<T>(operation: () => T): T { return withTransaction(database, operation); },
  };
}

export type ConversationRelationalRepository = ReturnType<typeof createConversationRelationalRepository>;
