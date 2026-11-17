import { createHash } from "node:crypto";
import path from "node:path";
import {
  MISSION_MATERIALIZER_CHECKPOINTS_DIR,
  MISSION_MATERIALIZER_EVENTS_DIR,
  MISSION_MATERIALIZER_PROJECTIONS_DIR,
} from "./config.js";
import {
  buildMissionWorkspaceProjection,
  type MissionWorkspaceProjection,
} from "./mission-workspace.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { listPrimaryMaterializerEvents, readPrimaryMaterializerCheckpoint, readPrimaryMaterializerProjection, writePrimaryMaterializerCheckpoint, writePrimaryMaterializerEvent, writePrimaryMaterializerProjection } from "./relational/artifact-governance/extended-primary-store.js";
import type {
  RunRouteSnapshot,
  SessionMessageRecord,
  SessionRecord,
} from "./types.js";
import { ensureDir, nowIso, writeJsonAtomic } from "./utils.js";

export const MISSION_MATERIALIZER_VERSION = 1;
const DEFAULT_CHECKPOINT_INTERVAL = 25;

export type MissionMaterializerEventKind =
  | "session.replaced"
  | "message.upserted"
  | "workspace_state.replaced"
  | "run_route.replaced";

export interface MissionMaterializerEvent {
  schema_version: 1;
  event_id: string;
  session_id: string;
  sequence: number;
  kind: MissionMaterializerEventKind;
  source_key: string;
  payload: Record<string, unknown>;
  occurred_at: string;
  appended_at: string;
}

export interface MissionMaterializerReducerState {
  session: SessionRecord | null;
  messages: Record<string, SessionMessageRecord>;
  workspace_state: Record<string, unknown>;
  run_route: RunRouteSnapshot | null;
}

interface MissionMaterializerPatchOperation {
  path: string[];
  value?: unknown;
  remove?: true;
}

export interface MissionMaterializerCheckpoint {
  schema_version: 1;
  materializer_version: 1;
  session_id: string;
  last_sequence: number;
  event_count: number;
  source_digest: string;
  projection_digest: string;
  reducer_state: MissionMaterializerReducerState;
  projection: MissionWorkspaceProjection;
  created_at: string;
}

export interface MissionMaterializerProjectionRecord {
  schema_version: 1;
  materializer_version: 1;
  session_id: string;
  last_sequence: number;
  event_count: number;
  source_digest: string;
  projection_digest: string;
  projection: MissionWorkspaceProjection;
  checkpoint_sequence: number | null;
  materialized_at: string;
}

export interface MissionMaterializerSource {
  session: SessionRecord;
  messages: SessionMessageRecord[];
  workspaceState: Record<string, unknown>;
  runRoute?: RunRouteSnapshot | null;
}

export interface MissionMaterializerConsistencyReport {
  session_id: string;
  status: "consistent" | "drifted";
  source_digest: string;
  direct_projection_digest: string;
  materialized_projection_digest: string;
  last_sequence: number;
  event_count: number;
  checkpoint_sequence: number | null;
  differing_sections: string[];
  verified_at: string;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  }
  return value;
}

function digest(value: unknown): string {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(canonicalize(value)))
    .digest("hex")}`;
}

function sessionEventDir(sessionId: string): string {
  return path.join(MISSION_MATERIALIZER_EVENTS_DIR, encodeURIComponent(sessionId));
}

function eventPath(sessionId: string, sequence: number): string {
  return path.join(sessionEventDir(sessionId), `${String(sequence).padStart(12, "0")}.json`);
}

function checkpointPath(sessionId: string): string {
  return path.join(MISSION_MATERIALIZER_CHECKPOINTS_DIR, `${encodeURIComponent(sessionId)}.json`);
}

function projectionPath(sessionId: string): string {
  return path.join(MISSION_MATERIALIZER_PROJECTIONS_DIR, `${encodeURIComponent(sessionId)}.json`);
}

function eventSequence(file: string): number {
  const parsed = Number.parseInt(path.basename(file, path.extname(file)), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function listMissionMaterializerEventFiles(sessionId: string): string[] {
  return getJsonStorageBackend()
    .listJsonFiles(sessionEventDir(sessionId))
    .sort((left, right) => eventSequence(left) - eventSequence(right));
}

export function listMissionMaterializerEvents(sessionId: string): MissionMaterializerEvent[] {
  const relational = listPrimaryMaterializerEvents(sessionId);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  return listMissionMaterializerEventFiles(sessionId)
    .map((file) => storage.readJson<MissionMaterializerEvent>(file));
}

/**
 * Load only the event tail when a durable checkpoint exists.  The event log is
 * append-only and checkpoints contain the complete reducer state, so parsing
 * cold history on every turn is unnecessary.  Keeping the full-read path for
 * rebuilds also means a corrupt historical event still fails closed when an
 * operator explicitly requests a rebuild.
 */
function loadMissionMaterializerEvents(
  sessionId: string,
  afterSequence: number,
  fullHistory: boolean,
): MissionMaterializerEvent[] {
  const relational = listPrimaryMaterializerEvents(sessionId);
  if (relational !== undefined) {
    return fullHistory ? relational : relational.filter((event) => event.sequence > afterSequence);
  }
  const storage = getJsonStorageBackend();
  const files = listMissionMaterializerEventFiles(sessionId);
  return files
    .filter((file) => fullHistory || eventSequence(file) > afterSequence)
    .map((file) => storage.readJson<MissionMaterializerEvent>(file));
}

export function getMissionMaterializerCheckpoint(
  sessionId: string,
): MissionMaterializerCheckpoint | null {
  const relational = readPrimaryMaterializerCheckpoint(sessionId);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  const file = checkpointPath(sessionId);
  return storage.exists(file) ? storage.readJson<MissionMaterializerCheckpoint>(file) : null;
}

export function getMissionMaterializerProjection(
  sessionId: string,
): MissionMaterializerProjectionRecord | null {
  const relational = readPrimaryMaterializerProjection(sessionId);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  const file = projectionPath(sessionId);
  return storage.exists(file)
    ? storage.readJson<MissionMaterializerProjectionRecord>(file)
    : null;
}

function emptyState(): MissionMaterializerReducerState {
  return { session: null, messages: {}, workspace_state: {}, run_route: null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function compactSessionSnapshot(session: SessionRecord): SessionRecord {
  const {
    mission_spec: _missionSpec,
    mission_spec_contract: _missionSpecContract,
    mission_snapshot: _missionSnapshot,
    ...core
  } = session;
  const {
    mission_spec: _metadataMissionSpec,
    mission_spec_contract: _metadataMissionSpecContract,
    mission_snapshot: _metadataMissionSnapshot,
    workspace_state: _metadataWorkspaceState,
    ...metadata
  } = session.metadata;
  return { ...core, metadata };
}

function diffValues(
  previous: unknown,
  next: unknown,
  targetPath: string[],
  operations: MissionMaterializerPatchOperation[],
): void {
  if (Object.is(previous, next)) return;
  if (isRecord(previous) && isRecord(next)) {
    const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
    for (const key of [...keys].sort()) {
      if (!Object.prototype.hasOwnProperty.call(next, key)) {
        operations.push({ path: [...targetPath, key], remove: true });
      } else if (!Object.prototype.hasOwnProperty.call(previous, key)) {
        operations.push({ path: [...targetPath, key], value: next[key] });
      } else {
        diffValues(previous[key], next[key], [...targetPath, key], operations);
      }
    }
    return;
  }
  if (Array.isArray(previous) && Array.isArray(next) && digest(previous) === digest(next)) return;
  operations.push({ path: targetPath, value: next });
}

function sessionPatch(
  previous: SessionRecord,
  next: SessionRecord,
): MissionMaterializerPatchOperation[] {
  const operations: MissionMaterializerPatchOperation[] = [];
  diffValues(previous, next, [], operations);
  return operations;
}

function applyPatchOperation(
  value: unknown,
  operation: MissionMaterializerPatchOperation,
  depth = 0,
): unknown {
  if (depth >= operation.path.length) return operation.remove ? undefined : operation.value;
  const key = operation.path[depth]!;
  const source = isRecord(value) ? value : {};
  const next = { ...source };
  if (depth === operation.path.length - 1 && operation.remove) {
    delete next[key];
  } else {
    next[key] = applyPatchOperation(source[key], operation, depth + 1);
  }
  return next;
}

function applySessionPatch(
  session: SessionRecord,
  operations: MissionMaterializerPatchOperation[],
): SessionRecord {
  return operations.reduce(
    (current, operation) => applyPatchOperation(current, operation) as SessionRecord,
    session,
  );
}

function applyEvent(
  state: MissionMaterializerReducerState,
  event: MissionMaterializerEvent,
): MissionMaterializerReducerState {
  if (event.kind === "session.replaced") {
    if (Array.isArray(event.payload.session_patch)) {
      if (!state.session) throw new Error("MISSION_MATERIALIZER_SESSION_PATCH_BASE_MISSING");
      return {
        ...state,
        session: applySessionPatch(
          state.session,
          event.payload.session_patch as unknown as MissionMaterializerPatchOperation[],
        ),
      };
    }
    return { ...state, session: event.payload.session as unknown as SessionRecord };
  }
  if (event.kind === "message.upserted") {
    const message = event.payload.message as unknown as SessionMessageRecord;
    return { ...state, messages: { ...state.messages, [message.message_id]: message } };
  }
  if (event.kind === "workspace_state.replaced") {
    return {
      ...state,
      workspace_state: event.payload.workspace_state as Record<string, unknown>,
    };
  }
  return {
    ...state,
    run_route: (event.payload.run_route || null) as RunRouteSnapshot | null,
  };
}

function sortedMessages(state: MissionMaterializerReducerState): SessionMessageRecord[] {
  return Object.values(state.messages).sort(
    (left, right) =>
      left.created_at.localeCompare(right.created_at) ||
      left.message_id.localeCompare(right.message_id),
  );
}

function projectState(state: MissionMaterializerReducerState): MissionWorkspaceProjection {
  if (!state.session) throw new Error("MISSION_MATERIALIZER_SESSION_MISSING");
  return buildMissionWorkspaceProjection({
    session: state.session,
    messages: sortedMessages(state),
    workspaceState: state.workspace_state,
    runRoute: state.run_route,
  });
}

function sourceCandidates(
  source: MissionMaterializerSource,
  currentState: MissionMaterializerReducerState,
): Array<{
  kind: MissionMaterializerEventKind;
  sourceKey: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}> {
  const compactSession = compactSessionSnapshot(source.session);
  const sessionPayload = currentState.session
    ? { session_patch: sessionPatch(currentState.session, compactSession) }
    : { session: compactSession };
  const initialSnapshot = !currentState.session;
  const workspacePayload = { workspace_state: source.workspaceState };
  const routePayload = { run_route: source.runRoute || null };
  const candidates: Array<{
    kind: MissionMaterializerEventKind;
    sourceKey: string;
    payload: Record<string, unknown>;
    occurredAt: string;
  }> = [];
  if (!currentState.session || digest(currentState.session) !== digest(compactSession)) {
    candidates.push({
      kind: "session.replaced",
      sourceKey: `session:${digest(compactSession)}`,
      payload: sessionPayload,
      occurredAt: source.session.updated_at,
    });
  }
  for (const message of source.messages) {
    const current = currentState.messages[message.message_id];
    if (current && digest(current) === digest(message)) continue;
    candidates.push({
      kind: "message.upserted" as const,
      sourceKey: `message:${message.message_id}:${digest(message)}`,
      payload: { message },
      occurredAt: message.created_at,
    });
  }
  if (initialSnapshot || digest(currentState.workspace_state) !== digest(source.workspaceState)) {
    candidates.push({
      kind: "workspace_state.replaced",
      sourceKey: `workspace:${digest(workspacePayload)}`,
      payload: workspacePayload,
      occurredAt: source.session.updated_at,
    });
  }
  if (initialSnapshot || digest(currentState.run_route) !== digest(source.runRoute || null)) {
    candidates.push({
      kind: "run_route.replaced",
      sourceKey: `route:${digest(routePayload)}`,
      payload: routePayload,
      occurredAt: source.runRoute?.created_at || source.session.updated_at,
    });
  }
  return candidates;
}

export function synchronizeMissionMaterializerEvents(
  source: MissionMaterializerSource,
  appendedAt = nowIso(),
): MissionMaterializerEvent[] {
  const eventFiles = listMissionMaterializerEventFiles(source.session.session_id);
  const checkpoint = getMissionMaterializerCheckpoint(source.session.session_id);
  const existingEvents = loadMissionMaterializerEvents(
    source.session.session_id,
    checkpoint?.last_sequence || 0,
    !checkpoint,
  );
  let currentState = checkpoint?.reducer_state || emptyState();
  const checkpointSequence = checkpoint?.last_sequence || 0;
  for (const event of existingEvents) {
    currentState = applyEvent(currentState, event);
  }
  let sequence = Math.max(
    checkpointSequence,
    eventSequence(eventFiles.at(-1) || ""),
    existingEvents.at(-1)?.sequence || 0,
  );
  const appended: MissionMaterializerEvent[] = [];
  ensureDir(sessionEventDir(source.session.session_id));
  for (const candidate of sourceCandidates(source, currentState)) {
    const next: MissionMaterializerEvent = {
      schema_version: 1,
      event_id: `mission_evt_${digest({ session_id: source.session.session_id, source_key: candidate.sourceKey }).slice(7, 39)}`,
      session_id: source.session.session_id,
      sequence: ++sequence,
      kind: candidate.kind,
      source_key: candidate.sourceKey,
      payload: candidate.payload,
      occurred_at: candidate.occurredAt,
      appended_at: appendedAt,
    };
    writePrimaryMaterializerEvent(next);
    writeJsonAtomic(eventPath(next.session_id, next.sequence), next);
    appended.push(next);
    currentState = applyEvent(currentState, next);
  }
  return appended;
}

export function materializeMissionFromEvents(input: {
  sessionId: string;
  forceRebuild?: boolean;
  checkpointInterval?: number;
  materializedAt?: string;
}): MissionMaterializerProjectionRecord {
  const checkpoint = input.forceRebuild ? null : getMissionMaterializerCheckpoint(input.sessionId);
  const events = loadMissionMaterializerEvents(
    input.sessionId,
    checkpoint?.last_sequence || 0,
    input.forceRebuild === true || !checkpoint,
  );
  if (events.length === 0 && !checkpoint) throw new Error("MISSION_MATERIALIZER_EVENTS_MISSING");
  let state = checkpoint?.reducer_state || emptyState();
  const startSequence = checkpoint?.last_sequence || 0;
  for (const event of events) {
    if (event.sequence <= startSequence) continue;
    state = applyEvent(state, event);
  }
  const projection = projectState(state);
  const materializedAt = input.materializedAt || nowIso();
  const sourceDigest = digest({
    session: state.session,
    messages: sortedMessages(state),
    workspaceState: state.workspace_state,
    runRoute: state.run_route,
  });
  const projectionDigest = digest(projection);
  const lastSequence = events.at(-1)?.sequence || checkpoint?.last_sequence || 0;
  const eventCount = (checkpoint?.event_count || 0) + events.length;
  const interval = Math.max(1, input.checkpointInterval || DEFAULT_CHECKPOINT_INTERVAL);
  const shouldCheckpoint =
    input.forceRebuild ||
    !checkpoint ||
    lastSequence - checkpoint.last_sequence >= interval;
  let checkpointSequence = checkpoint?.last_sequence || null;
  if (shouldCheckpoint) {
    const nextCheckpoint: MissionMaterializerCheckpoint = {
      schema_version: 1,
      materializer_version: MISSION_MATERIALIZER_VERSION,
      session_id: input.sessionId,
      last_sequence: lastSequence,
      event_count: eventCount,
      source_digest: sourceDigest,
      projection_digest: projectionDigest,
      reducer_state: state,
      projection,
      created_at: materializedAt,
    };
    ensureDir(MISSION_MATERIALIZER_CHECKPOINTS_DIR);
    writePrimaryMaterializerCheckpoint(nextCheckpoint);
    writeJsonAtomic(checkpointPath(input.sessionId), nextCheckpoint);
    checkpointSequence = lastSequence;
  }
  const record: MissionMaterializerProjectionRecord = {
    schema_version: 1,
    materializer_version: MISSION_MATERIALIZER_VERSION,
    session_id: input.sessionId,
    last_sequence: lastSequence,
    event_count: eventCount,
    source_digest: sourceDigest,
    projection_digest: projectionDigest,
    projection,
    checkpoint_sequence: checkpointSequence,
    materialized_at: materializedAt,
  };
  ensureDir(MISSION_MATERIALIZER_PROJECTIONS_DIR);
  writePrimaryMaterializerProjection(record);
  writeJsonAtomic(projectionPath(input.sessionId), record);
  return record;
}

export function synchronizeAndMaterializeMission(
  source: MissionMaterializerSource,
  options?: { forceRebuild?: boolean; checkpointInterval?: number; timestamp?: string },
): MissionMaterializerProjectionRecord {
  synchronizeMissionMaterializerEvents(source, options?.timestamp);
  return materializeMissionFromEvents({
    sessionId: source.session.session_id,
    forceRebuild: options?.forceRebuild,
    checkpointInterval: options?.checkpointInterval,
    materializedAt: options?.timestamp,
  });
}

function differingSections(
  direct: MissionWorkspaceProjection,
  materialized: MissionWorkspaceProjection,
): string[] {
  return (["missionSpec", "missionSpecContract", "missionSnapshot"] as const).filter(
    (key) => digest(direct[key]) !== digest(materialized[key]),
  );
}

export function verifyMissionMaterialization(
  source: MissionMaterializerSource,
  verifiedAt = nowIso(),
): MissionMaterializerConsistencyReport {
  synchronizeMissionMaterializerEvents(source, verifiedAt);
  const record = materializeMissionFromEvents({
    sessionId: source.session.session_id,
    forceRebuild: true,
    materializedAt: verifiedAt,
  });
  const direct = buildMissionWorkspaceProjection({
    session: source.session,
    messages: source.messages,
    workspaceState: source.workspaceState,
    runRoute: source.runRoute || null,
  });
  const directDigest = digest(direct);
  const sections = differingSections(direct, record.projection);
  return {
    session_id: source.session.session_id,
    status: sections.length === 0 ? "consistent" : "drifted",
    source_digest: record.source_digest,
    direct_projection_digest: directDigest,
    materialized_projection_digest: record.projection_digest,
    last_sequence: record.last_sequence,
    event_count: record.event_count,
    checkpoint_sequence: record.checkpoint_sequence,
    differing_sections: sections,
    verified_at: verifiedAt,
  };
}
