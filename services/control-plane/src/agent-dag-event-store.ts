import { createHash } from "node:crypto";
import path from "node:path";
import { AGENT_DAG_EVENTS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type { AgentDagEventRecord, AgentDagEventType, AgentDagRouteDecision } from "./types.js";
import { generateEventId, nowIso } from "./utils.js";
import { redactAgentDagEvidenceValue } from "./agent-dag-evidence-store.js";
import { assertAgentDagLeaseFence } from "./agent-dag-lease-store.js";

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
  const normalizedPayload = redactAgentDagEvidenceValue(input.payload).value;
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
