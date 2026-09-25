import { createHash } from "node:crypto";
import path from "node:path";
import { AGENT_RUN_EVENTS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type {
  AgentRunEventRecord,
  AgentRunEventStatus,
  AgentRunEventType,
} from "./types.js";
import { generateEventId, nowIso } from "./utils.js";
import { withWorkflowRuntimeRelationalPrimary } from "./relational/workflow/primary-store.js";

export type AgentRunEventListener = (event: AgentRunEventRecord) => void;
const listeners = new Map<string, Set<AgentRunEventListener>>();

function publishAgentRunEvent(event: AgentRunEventRecord): void {
  for (const listener of listeners.get(event.agent_run_id) || []) {
    try {
      listener(event);
    } catch {
      // Live observers are best effort and cannot affect durable persistence.
    }
  }
}

function runDir(agentRunId: string): string {
  return path.join(AGENT_RUN_EVENTS_DIR, encodeURIComponent(agentRunId));
}

function eventPath(agentRunId: string, sequence: number, eventId: string): string {
  return path.join(
    runDir(agentRunId),
    `${String(sequence).padStart(10, "0")}-${encodeURIComponent(eventId)}.json`,
  );
}

interface AgentRunEventCursor {
  workspace_id: string;
  agent_run_id: string;
  last_sequence: number;
  updated_at: string;
}

interface AgentRunEventIdempotencyRecord {
  workspace_id: string;
  agent_run_id: string;
  idempotency_key: string;
  event: AgentRunEventRecord;
}

function cursorPath(agentRunId: string): string {
  return path.join(runDir(agentRunId), "_cursor.json");
}

function idempotencyPath(agentRunId: string, idempotencyKey: string): string {
  const digest = createHash("sha256").update(idempotencyKey).digest("hex");
  return path.join(runDir(agentRunId), "_idempotency", `${digest}.json`);
}

function isAgentRunEvent(value: unknown): value is AgentRunEventRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Partial<AgentRunEventRecord>;
  return typeof event.event_id === "string" &&
    typeof event.agent_run_id === "string" &&
    Number.isInteger(event.sequence) &&
    Number(event.sequence) > 0;
}

function relationalAgentRunEventRow(value: unknown): AgentRunEventRecord | null {
  const row = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if (!row) return null;
  let envelope: Record<string, unknown> = {};
  try { envelope = JSON.parse(String(row.payload_json)) as Record<string, unknown>; } catch { throw new Error("Workflow relational AgentRun event payload is invalid."); }
  return {
    event_id: String(row.event_id), workspace_id: String(row.workspace_id), dag_id: String(row.dag_id), node_id: String(row.node_id),
    task_id: String(row.task_id), agent_run_id: String(row.agent_run_id), child_session_id: (envelope.child_session_id as string | null) || null,
    orchestration_event_id: (envelope.orchestration_event_id as string | null) || null, sequence: Number(row.sequence),
    type: String(row.type) as AgentRunEventType, status: String(envelope.status || "info") as AgentRunEventStatus,
    summary: String(envelope.summary || "Agent activity recorded."), payload: (envelope.payload && typeof envelope.payload === "object" ? envelope.payload : {}) as Record<string, unknown>,
    idempotency_key: (row.idempotency_key as string | null) || null, created_at: String(row.created_at),
  };
}

function listStoredAgentRunEvents(agentRunId: string): AgentRunEventRecord[] {
  const storage = getJsonStorageBackend();
  return storage.listJsonFiles(runDir(agentRunId))
    .filter((file) => path.basename(file) !== "_cursor.json")
    .map((file) => storage.readJson<unknown>(file))
    .filter(isAgentRunEvent)
    .sort((left, right) => left.sequence - right.sequence);
}

function loadOrRebuildCursor(workspaceId: string, agentRunId: string): AgentRunEventCursor {
  const storage = getJsonStorageBackend();
  const target = cursorPath(agentRunId);
  if (storage.exists(target)) {
    const cursor = storage.readJson<AgentRunEventCursor>(target);
    if (
      cursor.workspace_id === workspaceId &&
      cursor.agent_run_id === agentRunId &&
      Number.isInteger(cursor.last_sequence) &&
      cursor.last_sequence >= 0
    ) {
      return cursor;
    }
  }

  const events = listStoredAgentRunEvents(agentRunId)
    .filter((event) => event.workspace_id === workspaceId && event.agent_run_id === agentRunId);
  const cursor: AgentRunEventCursor = {
    workspace_id: workspaceId,
    agent_run_id: agentRunId,
    last_sequence: events.at(-1)?.sequence || 0,
    updated_at: nowIso(),
  };
  storage.writeJson(target, cursor);
  for (const event of events) {
    if (!event.idempotency_key) continue;
    storage.writeJson(idempotencyPath(agentRunId, event.idempotency_key), {
      workspace_id: workspaceId,
      agent_run_id: agentRunId,
      idempotency_key: event.idempotency_key,
      event,
    } satisfies AgentRunEventIdempotencyRecord);
  }
  return cursor;
}

export function listAgentRunEvents(input: {
  workspaceId: string;
  agentRunId: string;
  afterSequence?: number;
  limit?: number;
}): AgentRunEventRecord[] {
  const afterSequence = Number.isInteger(input.afterSequence) ? Math.max(0, input.afterSequence!) : 0;
  const limit = Number.isInteger(input.limit) ? Math.max(1, Math.min(1_000, input.limit!)) : 250;
  const relational = withWorkflowRuntimeRelationalPrimary((database) => database.prepare(`
    SELECT e.event_id, r.workspace_id, r.dag_id, r.node_id, e.agent_run_id, e.sequence, e.type,
      e.payload_json, e.idempotency_key, e.created_at
    FROM relational_agent_run_events e JOIN relational_agent_runs r ON r.agent_run_id=e.agent_run_id
    WHERE e.agent_run_id=? AND r.workspace_id=? AND e.sequence>? ORDER BY e.sequence ASC LIMIT ?
  `).all(input.agentRunId, input.workspaceId, afterSequence, limit).map(relationalAgentRunEventRow).filter((event): event is AgentRunEventRecord => !!event));
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  // Event filenames start with a zero-padded sequence. Page the durable index
  // directly instead of reading every historical event before applying the
  // cursor in memory. The high Unicode suffix skips the already-consumed
  // sequence regardless of the encoded event id that follows it.
  const afterName = afterSequence > 0
    ? `${String(afterSequence).padStart(10, "0")}-\uffff`
    : "";
  return storage
    .listJsonFilesPage(runDir(input.agentRunId), { afterName, limit: limit + 1 })
    .filter((file) => path.basename(file) !== "_cursor.json")
    .map((file) => storage.readJson<unknown>(file))
    .filter(isAgentRunEvent)
    .filter((event) =>
      event.workspace_id === input.workspaceId &&
      event.agent_run_id === input.agentRunId &&
      event.sequence > afterSequence
    )
    .sort((left, right) => left.sequence - right.sequence)
    .slice(0, limit);
}

export function subscribeAgentRunEvents(agentRunId: string, listener: AgentRunEventListener): () => void {
  const runListeners = listeners.get(agentRunId) || new Set<AgentRunEventListener>();
  runListeners.add(listener);
  listeners.set(agentRunId, runListeners);
  return () => {
    runListeners.delete(listener);
    if (!runListeners.size) listeners.delete(agentRunId);
  };
}

export function appendAgentRunEvent(input: {
  workspaceId: string;
  dagId: string;
  nodeId: string;
  taskId: string;
  agentRunId: string;
  childSessionId?: string | null;
  orchestrationEventId?: string | null;
  type: AgentRunEventType;
  status: AgentRunEventStatus;
  summary: string;
  payload?: Record<string, unknown>;
  idempotencyKey?: string | null;
}): AgentRunEventRecord {
  const storage = getJsonStorageBackend();
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const relational = withWorkflowRuntimeRelationalPrimary((database) => database.transaction(() => {
    const existing = idempotencyKey ? database.prepare(`SELECT e.event_id, r.workspace_id, r.dag_id, r.node_id, e.agent_run_id, e.sequence, e.type, e.payload_json, e.idempotency_key, e.created_at
      FROM relational_agent_run_events e JOIN relational_agent_runs r ON r.agent_run_id=e.agent_run_id WHERE e.agent_run_id=? AND e.idempotency_key=?`).get(input.agentRunId, idempotencyKey) : undefined;
    if (existing) return relationalAgentRunEventRow(existing)!;
    const sequence = Number((database.prepare("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM relational_agent_run_events WHERE agent_run_id=?").get(input.agentRunId) as { sequence?: unknown })?.sequence || 1);
    const event: AgentRunEventRecord = { event_id: generateEventId(), workspace_id: input.workspaceId, dag_id: input.dagId, node_id: input.nodeId, task_id: input.taskId,
      agent_run_id: input.agentRunId, child_session_id: input.childSessionId || null, orchestration_event_id: input.orchestrationEventId || null,
      sequence, type: input.type, status: input.status, summary: input.summary.trim().slice(0, 4_000) || "Agent activity recorded.", payload: input.payload || {}, idempotency_key: idempotencyKey, created_at: nowIso() };
    database.prepare(`INSERT INTO relational_agent_run_events(event_id,agent_run_id,sequence,type,payload_json,idempotency_key,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(event.event_id, event.agent_run_id, event.sequence, event.type, JSON.stringify({ child_session_id: event.child_session_id, orchestration_event_id: event.orchestration_event_id, summary: event.summary, status: event.status, payload: event.payload }), event.idempotency_key || `event:${event.event_id}`, event.created_at);
    return event;
  }));
  if (relational !== undefined) {
    const event = relational as AgentRunEventRecord;
    storage.writeJson(cursorPath(input.agentRunId), { workspace_id: input.workspaceId, agent_run_id: input.agentRunId, last_sequence: event.sequence, updated_at: event.created_at });
    if (idempotencyKey) storage.writeJson(idempotencyPath(input.agentRunId, idempotencyKey), { workspace_id: input.workspaceId, agent_run_id: input.agentRunId, idempotency_key: idempotencyKey, event });
    storage.writeJson(eventPath(input.agentRunId, event.sequence, event.event_id), event);
    publishAgentRunEvent(event);
    return event;
  }
  if (idempotencyKey) {
    const indexPath = idempotencyPath(input.agentRunId, idempotencyKey);
    if (storage.exists(indexPath)) {
      const indexed = storage.readJson<AgentRunEventIdempotencyRecord>(indexPath);
      if (
        indexed.workspace_id === input.workspaceId &&
        indexed.agent_run_id === input.agentRunId &&
        indexed.idempotency_key === idempotencyKey &&
        isAgentRunEvent(indexed.event)
      ) {
        const indexedEventPath = eventPath(input.agentRunId, indexed.event.sequence, indexed.event.event_id);
        if (!storage.exists(indexedEventPath)) storage.writeJson(indexedEventPath, indexed.event);
        return indexed.event;
      }
      storage.removeJson(indexPath);
    }
  }
  const cursor = loadOrRebuildCursor(input.workspaceId, input.agentRunId);
  const sequence = cursor.last_sequence + 1;
  const event: AgentRunEventRecord = {
    event_id: generateEventId(),
    workspace_id: input.workspaceId,
    dag_id: input.dagId,
    node_id: input.nodeId,
    task_id: input.taskId,
    agent_run_id: input.agentRunId,
    child_session_id: input.childSessionId || null,
    orchestration_event_id: input.orchestrationEventId || null,
    sequence,
    type: input.type,
    status: input.status,
    summary: input.summary.trim().slice(0, 4_000) || "Agent activity recorded.",
    payload: input.payload || {},
    idempotency_key: idempotencyKey,
    created_at: nowIso(),
  };

  // Persist the reservation before the event. A process crash may leave a gap,
  // but can never reuse an SSE sequence and replay an event under the same id.
  storage.writeJson(cursorPath(input.agentRunId), {
    ...cursor,
    last_sequence: sequence,
    updated_at: event.created_at,
  } satisfies AgentRunEventCursor);
  if (idempotencyKey) {
    storage.writeJson(idempotencyPath(input.agentRunId, idempotencyKey), {
      workspace_id: input.workspaceId,
      agent_run_id: input.agentRunId,
      idempotency_key: idempotencyKey,
      event,
    } satisfies AgentRunEventIdempotencyRecord);
  }
  storage.writeJson(eventPath(input.agentRunId, sequence, event.event_id), event);
  publishAgentRunEvent(event);
  return event;
}
