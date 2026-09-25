import { createHash } from "node:crypto";
import path from "node:path";
import { AGENT_DAG_EVENTS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type { AgentDagEventRecord, AgentDagEventType, AgentDagRouteDecision } from "./types.js";
import { generateEventId, nowIso } from "./utils.js";
import { redactAgentDagEvidenceValue } from "./agent-dag-evidence-store.js";
import { assertAgentDagLeaseFence } from "./agent-dag-lease-store.js";
import { withWorkflowRuntimeRelationalPrimary } from "./relational/workflow/primary-store.js";
import { afterWorkflowRuntimeTransactionCommit } from "./relational/workflow/transaction-scope.js";

export type AgentDagEventListener = (event: AgentDagEventRecord) => void;
const listeners = new Map<string, Set<AgentDagEventListener>>();

function publishAgentDagEvent(event: AgentDagEventRecord): void {
  for (const listener of listeners.get(event.dag_id) || []) {
    try {
      listener(event);
    } catch {
      // Live observers are best effort and cannot affect durable persistence.
    }
  }
}

interface AgentDagEventCursor {
  workspace_id: string;
  dag_id: string;
  last_sequence: number;
  updated_at: string;
}

interface AgentDagEventIdempotencyRecord {
  workspace_id: string;
  dag_id: string;
  idempotency_key: string;
  event: AgentDagEventRecord;
}

function dagDir(dagId: string): string {
  return path.join(AGENT_DAG_EVENTS_DIR, encodeURIComponent(dagId));
}

function cursorPath(dagId: string): string {
  return path.join(dagDir(dagId), "_cursor.json");
}

function eventPath(dagId: string, sequence: number, eventId: string): string {
  return path.join(dagDir(dagId), `${String(sequence).padStart(10, "0")}-${encodeURIComponent(eventId)}.json`);
}

function idempotencyPath(dagId: string, idempotencyKey: string): string {
  const digest = createHash("sha256").update(idempotencyKey).digest("hex");
  return path.join(dagDir(dagId), "_idempotency", `${digest}.json`);
}

function latestPath(dagId: string, nodeId: string): string {
  const digest = createHash("sha256").update(nodeId).digest("hex");
  return path.join(dagDir(dagId), "_latest", `${digest}.json`);
}

function nodeLatestPath(dagId: string, nodeId: string, type: AgentDagEventType): string {
  const digest = createHash("sha256").update(`${nodeId}:${type}`).digest("hex");
  return path.join(dagDir(dagId), "_node-latest", `${digest}.json`);
}

function isAgentDagEvent(value: unknown): value is AgentDagEventRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Partial<AgentDagEventRecord>;
  return typeof event.event_id === "string"
    && typeof event.dag_id === "string"
    && Number.isInteger(event.sequence)
    && Number(event.sequence) > 0
    && typeof event.type === "string";
}

function eventPageAfterName(sequence: number): string {
  return `${String(Math.max(0, sequence)).padStart(10, "0")}-\uffff`;
}

function listStoredEventPage(dagId: string, afterSequence = 0, limit = 1_000): AgentDagEventRecord[] {
  const storage = getJsonStorageBackend();
  return storage.listJsonFilesPage(dagDir(dagId), {
    afterName: eventPageAfterName(afterSequence),
    limit,
  })
    .map((file) => storage.readJson<unknown>(file))
    .filter(isAgentDagEvent)
    .sort((left, right) => left.sequence - right.sequence);
}

function scanStoredEvents(dagId: string, visit: (event: AgentDagEventRecord) => void): void {
  let afterSequence = 0;
  for (;;) {
    const events = listStoredEventPage(dagId, afterSequence, 1_000);
    if (!events.length) return;
    for (const event of events) visit(event);
    afterSequence = events.at(-1)!.sequence;
    if (events.length < 1_000) return;
  }
}

function relationalDagEventRow(value: unknown): AgentDagEventRecord | null {
  const row = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if (!row) return null;
  let payload: unknown;
  try { payload = JSON.parse(String(row.payload_json)); } catch { throw new Error("Workflow relational DAG event payload is invalid."); }
  return {
    event_id: String(row.event_id), workspace_id: String(row.workspace_id), dag_id: String(row.dag_id),
    sequence: Number(row.sequence), type: String(row.type) as AgentDagEventType, node_id: String(row.node_id),
    state_revision: Number(row.state_revision), payload, idempotency_key: String(row.idempotency_key), created_at: String(row.created_at),
  };
}

function readPrimaryDagEvents(input: { workspaceId: string; dagId: string; afterSequence: number; limit: number }): AgentDagEventRecord[] | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => database.prepare(`
    SELECT e.event_id, d.workspace_id, e.dag_id, e.sequence, e.type, e.node_id, e.state_revision,
      e.payload_json, e.idempotency_key, e.created_at
    FROM relational_agent_dag_events e JOIN relational_agent_dags d ON d.dag_id=e.dag_id
    WHERE e.dag_id=? AND d.workspace_id=? AND e.sequence>? ORDER BY e.sequence ASC LIMIT ?
  `).all(input.dagId, input.workspaceId, input.afterSequence, input.limit).map(relationalDagEventRow).filter((event): event is AgentDagEventRecord => !!event));
}

function loadOrRebuildCursor(workspaceId: string, dagId: string): AgentDagEventCursor {
  const storage = getJsonStorageBackend();
  const target = cursorPath(dagId);
  if (storage.exists(target)) {
    const cursor = storage.readJson<AgentDagEventCursor>(target);
    if (cursor.workspace_id === workspaceId && cursor.dag_id === dagId && Number.isInteger(cursor.last_sequence) && cursor.last_sequence >= 0) {
      return cursor;
    }
  }
  let lastSequence = 0;
  scanStoredEvents(dagId, (event) => {
    if (event.workspace_id !== workspaceId) return;
    lastSequence = Math.max(lastSequence, event.sequence);
    storage.writeJson(idempotencyPath(dagId, event.idempotency_key), {
      workspace_id: workspaceId,
      dag_id: dagId,
      idempotency_key: event.idempotency_key,
      event,
    } satisfies AgentDagEventIdempotencyRecord);
    if (event.type === "route.evaluated") storage.writeJson(latestPath(dagId, event.node_id), event);
    storage.writeJson(nodeLatestPath(dagId, event.node_id, event.type), event);
  });
  const cursor: AgentDagEventCursor = {
    workspace_id: workspaceId,
    dag_id: dagId,
    last_sequence: lastSequence,
    updated_at: nowIso(),
  };
  storage.writeJson(target, cursor);
  return cursor;
}

export function listLatestAgentDagRouteEvents(input: {
  workspaceId: string;
  dagId: string;
}): AgentDagEventRecord<AgentDagRouteDecision>[] {
  const relational = withWorkflowRuntimeRelationalPrimary((database) => database.prepare(`
    SELECT e.event_id, d.workspace_id, e.dag_id, e.sequence, e.type, e.node_id, e.state_revision,
      e.payload_json, e.idempotency_key, e.created_at
    FROM relational_agent_dag_events e JOIN relational_agent_dags d ON d.dag_id=e.dag_id
    WHERE e.dag_id=? AND d.workspace_id=? AND e.type='route.evaluated'
      AND e.sequence IN (SELECT MAX(sequence) FROM relational_agent_dag_events WHERE dag_id=? AND type='route.evaluated' GROUP BY node_id)
    ORDER BY e.sequence ASC
  `).all(input.dagId, input.workspaceId, input.dagId).map(relationalDagEventRow).filter((event): event is AgentDagEventRecord => !!event) as AgentDagEventRecord<AgentDagRouteDecision>[]);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  const latestDir = path.join(dagDir(input.dagId), "_latest");
  let events = storage.listJsonFilesPage(latestDir, { limit: 1_000 })
    .map((file) => storage.readJson<unknown>(file))
    .filter(isAgentDagEvent)
    .filter((event) => event.workspace_id === input.workspaceId && event.type === "route.evaluated") as AgentDagEventRecord<AgentDagRouteDecision>[];
  if (!events.length) {
    const latest = new Map<string, AgentDagEventRecord<AgentDagRouteDecision>>();
    scanStoredEvents(input.dagId, (event) => {
      if (event.workspace_id === input.workspaceId && event.type === "route.evaluated") {
        latest.set(event.node_id, event as AgentDagEventRecord<AgentDagRouteDecision>);
      }
    });
    events = [...latest.values()];
    for (const event of events) storage.writeJson(latestPath(input.dagId, event.node_id), event);
  }
  return events.sort((left, right) => left.sequence - right.sequence);
}

export function listAgentDagEvents(input: {
  workspaceId: string;
  dagId: string;
  afterSequence?: number;
  limit?: number;
}): AgentDagEventRecord[] {
  const afterSequence = Number.isInteger(input.afterSequence) ? Math.max(0, input.afterSequence!) : 0;
  const limit = Number.isInteger(input.limit) ? Math.max(1, Math.min(1_000, input.limit!)) : 250;
  const relational = readPrimaryDagEvents({ workspaceId: input.workspaceId, dagId: input.dagId, afterSequence, limit });
  if (relational !== undefined) return relational;
  return listStoredEventPage(input.dagId, afterSequence, limit)
    .filter((event) => event.workspace_id === input.workspaceId && event.sequence > afterSequence)
    .slice(0, limit);
}

export function subscribeAgentDagEvents(dagId: string, listener: AgentDagEventListener): () => void {
  const dagListeners = listeners.get(dagId) || new Set<AgentDagEventListener>();
  dagListeners.add(listener);
  listeners.set(dagId, dagListeners);
  return () => {
    dagListeners.delete(listener);
    if (!dagListeners.size) listeners.delete(dagId);
  };
}

export function getLatestAgentDagEvent(input: {
  workspaceId: string;
  dagId: string;
  nodeId: string;
  type: AgentDagEventType;
}): AgentDagEventRecord | null {
  const relational = withWorkflowRuntimeRelationalPrimary((database) => {
    const value = database.prepare(`SELECT e.event_id, d.workspace_id, e.dag_id, e.sequence, e.type, e.node_id,
      e.state_revision, e.payload_json, e.idempotency_key, e.created_at
      FROM relational_agent_dag_events e JOIN relational_agent_dags d ON d.dag_id=e.dag_id
      WHERE e.dag_id=? AND d.workspace_id=? AND e.node_id=? AND e.type=? ORDER BY e.sequence DESC LIMIT 1`
    ).get(input.dagId, input.workspaceId, input.nodeId, input.type);
    return relationalDagEventRow(value);
  });
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  const target = nodeLatestPath(input.dagId, input.nodeId, input.type);
  if (storage.exists(target)) {
    const event = storage.readJson<unknown>(target);
    if (isAgentDagEvent(event) && event.workspace_id === input.workspaceId && event.node_id === input.nodeId && event.type === input.type) return event;
  }
  let event: AgentDagEventRecord | null = null;
  scanStoredEvents(input.dagId, (candidate) => {
    if (candidate.workspace_id === input.workspaceId && candidate.node_id === input.nodeId && candidate.type === input.type) event = candidate;
  });
  if (event) storage.writeJson(target, event);
  return event;
}

export function appendAgentDagEvent<TPayload>(input: {
  workspaceId: string;
  dagId: string;
  nodeId: string;
  stateRevision: number;
  type: AgentDagEventType;
  payload: TPayload;
  idempotencyKey: string;
  fence?: { lease_id: string; fencing_token: number };
}): AgentDagEventRecord<TPayload> {
  if (input.fence && !assertAgentDagLeaseFence({
    workspace_id: input.workspaceId,
    dag_id: input.dagId,
    lease_id: input.fence.lease_id,
    fencing_token: input.fence.fencing_token,
  })) {
    throw Object.assign(new Error("Agent DAG event write was fenced by a newer lease owner."), { code: "agent_dag_lease_fenced" });
  }
  const storage = getJsonStorageBackend();
  const idempotencyKey = input.idempotencyKey.trim();
  const normalizedPayload = redactAgentDagEvidenceValue(input.payload).value;
  const relational = withWorkflowRuntimeRelationalPrimary((database) => database.transaction(() => {
    // The preflight above also covers the file-json compatibility backend.
    // Relational primary must repeat the check in this transaction: otherwise
    // an expired reader could pass preflight and append after a new owner wins.
    if (input.fence) {
      const activeLease = database.prepare(`SELECT 1 FROM relational_agent_dag_execution_leases
        WHERE workspace_id=? AND dag_id=? AND lease_id=? AND fencing_token=?
          AND status='active' AND expires_at>?`).get(
        input.workspaceId, input.dagId, input.fence.lease_id, input.fence.fencing_token, nowIso(),
      );
      if (!activeLease) {
        throw Object.assign(new Error("Agent DAG event write was fenced by a newer lease owner."), { code: "agent_dag_lease_fenced" });
      }
    }
    const existing = database.prepare(`SELECT e.event_id, d.workspace_id, e.dag_id, e.sequence, e.type, e.node_id,
      e.state_revision, e.payload_json, e.idempotency_key, e.created_at
      FROM relational_agent_dag_events e JOIN relational_agent_dags d ON d.dag_id=e.dag_id
      WHERE e.dag_id=? AND e.idempotency_key=?`).get(input.dagId, idempotencyKey);
    if (existing) return relationalDagEventRow(existing) as AgentDagEventRecord<TPayload>;
    const nodeExists = database.prepare("SELECT 1 FROM relational_agent_dag_nodes WHERE dag_id=? AND node_id=?").get(input.dagId, input.nodeId);
    if (!nodeExists) {
      if (input.nodeId !== input.dagId) {
        throw new Error("WORKFLOW_RUNTIME_DAG_EVENT_TOPOLOGY_INCOMPLETE: event node is not part of the DAG.");
      }
      const dag = database.prepare("SELECT workspace_id,status,created_at,updated_at FROM relational_agent_dags WHERE dag_id=?").get(input.dagId) as Record<string, unknown> | undefined;
      if (!dag || dag.workspace_id !== input.workspaceId) {
        throw new Error("WORKFLOW_RUNTIME_DAG_EVENT_TOPOLOGY_INCOMPLETE: event DAG identity is invalid.");
      }
      const ordinal = Number((database.prepare("SELECT COALESCE(MAX(ordinal),-1)+1 AS ordinal FROM relational_agent_dag_nodes WHERE dag_id=?").get(input.dagId) as { ordinal?: unknown })?.ordinal || 0);
      database.prepare(`INSERT INTO relational_agent_dag_nodes(dag_id,node_id,ordinal,status,input_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?)`).run(
        input.dagId, input.dagId, ordinal, String(dag.status), JSON.stringify({ internal_run_event_anchor: true, dag_id: input.dagId }), String(dag.created_at), String(dag.updated_at),
      );
    }
    const sequence = Number((database.prepare("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM relational_agent_dag_events WHERE dag_id=?").get(input.dagId) as { sequence?: unknown })?.sequence || 1);
    const event: AgentDagEventRecord<TPayload> = { event_id: generateEventId(), workspace_id: input.workspaceId, dag_id: input.dagId,
      sequence, type: input.type, node_id: input.nodeId, state_revision: input.stateRevision, payload: normalizedPayload as TPayload,
      idempotency_key: idempotencyKey, created_at: nowIso() };
    database.prepare(`INSERT INTO relational_agent_dag_events(event_id,dag_id,node_id,sequence,state_revision,type,payload_json,idempotency_key,lease_id,fencing_token,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(event.event_id, event.dag_id, event.node_id, event.sequence, event.state_revision,
      event.type, JSON.stringify(event.payload), event.idempotency_key, input.fence?.lease_id || null, input.fence?.fencing_token || null, event.created_at);
    return event;
  }));
  if (relational !== undefined) {
    afterWorkflowRuntimeTransactionCommit(() => publishAgentDagEvent(relational));
    // JSON remains a compatibility mirror until compatibility_removed.
    const event = relational as AgentDagEventRecord<TPayload>;
    const cursor: AgentDagEventCursor = { workspace_id: input.workspaceId, dag_id: input.dagId, last_sequence: event.sequence, updated_at: event.created_at };
    storage.writeJson(cursorPath(input.dagId), cursor);
    storage.writeJson(idempotencyPath(input.dagId, idempotencyKey), { workspace_id: input.workspaceId, dag_id: input.dagId, idempotency_key: idempotencyKey, event });
    storage.writeJson(eventPath(input.dagId, event.sequence, event.event_id), event);
    if (event.type === "route.evaluated") storage.writeJson(latestPath(input.dagId, event.node_id), event);
    storage.writeJson(nodeLatestPath(input.dagId, event.node_id, event.type), event);
    return event;
  }
  const indexPath = idempotencyPath(input.dagId, idempotencyKey);
  if (storage.exists(indexPath)) {
    const indexed = storage.readJson<AgentDagEventIdempotencyRecord>(indexPath);
    if (indexed.workspace_id === input.workspaceId && indexed.dag_id === input.dagId && indexed.idempotency_key === idempotencyKey && isAgentDagEvent(indexed.event)) {
      const target = eventPath(input.dagId, indexed.event.sequence, indexed.event.event_id);
      if (!storage.exists(target)) storage.writeJson(target, indexed.event);
      if (indexed.event.type === "route.evaluated") storage.writeJson(latestPath(input.dagId, indexed.event.node_id), indexed.event);
      storage.writeJson(nodeLatestPath(input.dagId, indexed.event.node_id, indexed.event.type), indexed.event);
      return indexed.event as AgentDagEventRecord<TPayload>;
    }
    storage.removeJson(indexPath);
  }
  const cursor = loadOrRebuildCursor(input.workspaceId, input.dagId);
  const sequence = cursor.last_sequence + 1;
  const event: AgentDagEventRecord<TPayload> = {
    event_id: generateEventId(),
    workspace_id: input.workspaceId,
    dag_id: input.dagId,
    sequence,
    type: input.type,
    node_id: input.nodeId,
    state_revision: input.stateRevision,
    payload: normalizedPayload,
    idempotency_key: idempotencyKey,
    created_at: nowIso(),
  };
  storage.writeJson(cursorPath(input.dagId), { ...cursor, last_sequence: sequence, updated_at: event.created_at } satisfies AgentDagEventCursor);
  storage.writeJson(indexPath, { workspace_id: input.workspaceId, dag_id: input.dagId, idempotency_key: idempotencyKey, event: event as AgentDagEventRecord } satisfies AgentDagEventIdempotencyRecord);
  storage.writeJson(eventPath(input.dagId, sequence, event.event_id), event);
  if (event.type === "route.evaluated") storage.writeJson(latestPath(input.dagId, event.node_id), event);
  storage.writeJson(nodeLatestPath(input.dagId, event.node_id, event.type), event);
  publishAgentDagEvent(event);
  return event;
}

export function appendAgentDagRouteDecision(input: {
  workspaceId: string;
  dagId: string;
  decision: AgentDagRouteDecision;
  idempotencyKey: string;
  fence?: { lease_id: string; fencing_token: number };
}): AgentDagEventRecord<AgentDagRouteDecision> {
  return appendAgentDagEvent({
    workspaceId: input.workspaceId,
    dagId: input.dagId,
    nodeId: input.decision.source_node_id,
    stateRevision: input.decision.state_revision,
    type: "route.evaluated",
    payload: input.decision,
    idempotencyKey: input.idempotencyKey,
    fence: input.fence,
  });
}
