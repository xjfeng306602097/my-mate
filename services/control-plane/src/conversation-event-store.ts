import { createHash } from "node:crypto";
import path from "node:path";
import { CONVERSATION_EVENTS_DIR, getConversationEventRetentionConfig } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { generateEventId, nowIso } from "./utils.js";
import {
  appendPrimaryConversationEvent,
  deletePrimaryConversationEventsThrough,
  latestPrimaryConversationEventSequence,
  listPrimaryConversationEvents,
  readPrimaryConversationEventByIdempotencyKey,
} from "./relational/conversation/primary-store.js";

export interface ConversationEventRecord {
  event_id: string;
  workspace_id: string;
  session_id: string;
  orchestration_event_id: string | null;
  sequence: number;
  type: string;
  payload: Record<string, unknown>;
  idempotency_key: string | null;
  created_at: string;
}

type ConversationEventListener = (event: ConversationEventRecord) => void;

interface ConversationEventCursor {
  workspace_id: string;
  session_id: string;
  last_sequence: number;
  updated_at: string;
}

interface ConversationEventIdempotencyRecord {
  workspace_id: string;
  session_id: string;
  idempotency_key: string;
  event: ConversationEventRecord;
}

interface ConversationEventColdSegment {
  schema_version: 1;
  workspace_id: string;
  session_id: string;
  from_sequence: number;
  through_sequence: number;
  event_count: number;
  first_created_at: string;
  last_created_at: string;
  archived_at: string;
  events_sha256: string;
  events: ConversationEventRecord[];
}

interface ConversationEventSegmentIndex {
  from_sequence: number;
  through_sequence: number;
  event_count: number;
  first_created_at: string;
  last_created_at: string;
  archived_at: string;
  events_sha256: string;
  path: string;
}

interface ConversationEventPrunedRange {
  from_sequence: number;
  through_sequence: number;
  pruned_at: string;
  reason: "cold_retention_expired";
}

interface ConversationEventTierState {
  schema_version: 1;
  workspace_id: string;
  session_id: string;
  cold_segments: ConversationEventSegmentIndex[];
  pruned_ranges: ConversationEventPrunedRange[];
  last_compaction_sequence: number;
  updated_at: string;
}

export interface ConversationEventRetentionPolicy {
  hotMaxEvents: number;
  hotMaxAgeHours: number | null;
  archiveBatchEvents: number;
  coldRetentionHours: number | null;
  allowDestructivePurge: boolean;
}

export interface ConversationEventRetentionResult {
  archived_events: number;
  archived_segments: number;
  pruned_events: number;
  pruned_segments: number;
  latest_sequence: number;
}

export interface ConversationEventRetentionStatus {
  workspace_id: string;
  session_id: string;
  latest_sequence: number;
  hot_event_count: number;
  cold_event_count: number;
  cold_segment_count: number;
  pruned_event_count: number;
  earliest_replayable_sequence: number | null;
  last_compaction_sequence: number;
  policy: {
    hot_max_events: number;
    hot_max_age_hours: number | null;
    archive_batch_events: number;
    cold_retention_hours: number | null;
    destructive_purge_enabled: boolean;
  };
}

export interface ConversationEventPage {
  events: ConversationEventRecord[];
  after_sequence: number;
  next_after_sequence: number;
  latest_sequence: number;
  has_more: boolean;
  sequence_gap: {
    expected_sequence: number;
    actual_sequence: number;
  } | null;
  retention_gap: {
    from_sequence: number;
    through_sequence: number;
    reason: "cold_retention_expired";
  } | null;
}

export interface ConversationEventTierMetrics {
  compactions: number;
  archived_events: number;
  pruned_events: number;
  failures: number;
}

const listeners = new Map<string, Set<ConversationEventListener>>();
const tierMetrics: ConversationEventTierMetrics = { compactions: 0, archived_events: 0, pruned_events: 0, failures: 0 };

function sessionDir(sessionId: string): string {
  return path.join(CONVERSATION_EVENTS_DIR, encodeURIComponent(sessionId));
}

function eventPath(sessionId: string, sequence: number, eventId: string): string {
  return path.join(sessionDir(sessionId), `${String(sequence).padStart(10, "0")}-${encodeURIComponent(eventId)}.json`);
}

function cursorPath(sessionId: string): string {
  return path.join(sessionDir(sessionId), "_cursor.json");
}

function tierStatePath(sessionId: string): string {
  return path.join(sessionDir(sessionId), "_tier-state.json");
}

function coldSegmentPath(sessionId: string, fromSequence: number, throughSequence: number): string {
  return path.join(sessionDir(sessionId), "_cold", `${String(fromSequence).padStart(10, "0")}-${String(throughSequence).padStart(10, "0")}.json`);
}

function idempotencyPath(sessionId: string, key: string): string {
  const digest = createHash("sha256").update(key).digest("hex");
  return path.join(sessionDir(sessionId), "_idempotency", `${digest}.json`);
}

function isEvent(value: unknown): value is ConversationEventRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Partial<ConversationEventRecord>;
  return typeof event.event_id === "string" &&
    typeof event.workspace_id === "string" &&
    typeof event.session_id === "string" &&
    Number.isInteger(event.sequence) && Number(event.sequence) > 0 &&
    typeof event.type === "string" &&
    !!event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) &&
    typeof event.created_at === "string";
}

function isColdSegment(value: unknown): value is ConversationEventColdSegment {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const segment = value as Partial<ConversationEventColdSegment>;
  return segment.schema_version === 1 &&
    typeof segment.workspace_id === "string" &&
    typeof segment.session_id === "string" &&
    Number.isInteger(segment.from_sequence) && Number.isInteger(segment.through_sequence) &&
    Array.isArray(segment.events) && segment.events.every(isEvent);
}

function segmentEventsHash(events: ConversationEventRecord[]): string {
  return createHash("sha256").update(JSON.stringify(events)).digest("hex");
}

function eventPageAfterName(sequence: number): string {
  return `${String(Math.max(0, sequence)).padStart(10, "0")}-\uffff`;
}

function storedEventPage(sessionId: string, afterSequence = 0, limit = 1_000): ConversationEventRecord[] {
  const relational = listPrimaryConversationEvents(sessionId, afterSequence, limit);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  return storage.listJsonFilesPage(sessionDir(sessionId), {
    afterName: eventPageAfterName(afterSequence),
    limit,
  })
    .map((file) => storage.readJson<unknown>(file))
    .filter(isEvent)
    .sort((left, right) => left.sequence - right.sequence);
}

function hotEvents(sessionId: string): ConversationEventRecord[] {
  const relational = listPrimaryConversationEvents(sessionId, 0, 1_000_000);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  return storage.listJsonFiles(sessionDir(sessionId))
    .map((file) => storage.readJson<unknown>(file))
    .filter(isEvent)
    .sort((left, right) => left.sequence - right.sequence);
}

function configuredPolicy(overrides?: Partial<ConversationEventRetentionPolicy>): ConversationEventRetentionPolicy {
  const configured = getConversationEventRetentionConfig();
  const positive = (value: number | undefined, fallback: number): number => Number.isFinite(value) && Number(value) > 0 ? Math.max(1, Math.floor(Number(value))) : fallback;
  const optionalHours = (value: number | null | undefined, fallback: number | null): number | null => value === null ? null : Number.isFinite(value) && Number(value) > 0 ? Math.max(1, Math.floor(Number(value))) : fallback;
  return {
    hotMaxEvents: positive(overrides?.hotMaxEvents, configured.hot_max_events),
    hotMaxAgeHours: optionalHours(overrides?.hotMaxAgeHours, configured.hot_max_age_hours),
    archiveBatchEvents: positive(overrides?.archiveBatchEvents, configured.archive_batch_events),
    coldRetentionHours: optionalHours(overrides?.coldRetentionHours, configured.cold_retention_hours),
    allowDestructivePurge: overrides?.allowDestructivePurge ?? configured.allow_destructive_purge,
  };
}

function defaultTierState(workspaceId: string, sessionId: string): ConversationEventTierState {
  return { schema_version: 1, workspace_id: workspaceId, session_id: sessionId, cold_segments: [], pruned_ranges: [], last_compaction_sequence: 0, updated_at: nowIso() };
}

function readTierState(workspaceId: string, sessionId: string): ConversationEventTierState {
  const storage = getJsonStorageBackend();
  const file = tierStatePath(sessionId);
  if (!storage.exists(file)) return defaultTierState(workspaceId, sessionId);
  try {
    const value = storage.readJson<Partial<ConversationEventTierState>>(file);
    if (value.schema_version !== 1 || value.workspace_id !== workspaceId || value.session_id !== sessionId) return defaultTierState(workspaceId, sessionId);
    const coldSegments = Array.isArray(value.cold_segments) ? value.cold_segments.filter((segment): segment is ConversationEventSegmentIndex =>
      !!segment && typeof segment === "object" && Number.isInteger(segment.from_sequence) && Number.isInteger(segment.through_sequence) &&
      Number.isInteger(segment.event_count) && typeof segment.path === "string" && typeof segment.last_created_at === "string") : [];
    const prunedRanges = Array.isArray(value.pruned_ranges) ? value.pruned_ranges.filter((range): range is ConversationEventPrunedRange =>
      !!range && typeof range === "object" && Number.isInteger(range.from_sequence) && Number.isInteger(range.through_sequence) && range.reason === "cold_retention_expired") : [];
    return {
      schema_version: 1,
      workspace_id: workspaceId,
      session_id: sessionId,
      cold_segments: coldSegments.sort((left, right) => left.from_sequence - right.from_sequence),
      pruned_ranges: prunedRanges.sort((left, right) => left.from_sequence - right.from_sequence),
      last_compaction_sequence: Number.isInteger(value.last_compaction_sequence) ? Math.max(0, value.last_compaction_sequence!) : 0,
      updated_at: typeof value.updated_at === "string" ? value.updated_at : nowIso(),
    };
  } catch {
    return defaultTierState(workspaceId, sessionId);
  }
}

function appendPrunedRange(ranges: ConversationEventPrunedRange[], next: ConversationEventPrunedRange): ConversationEventPrunedRange[] {
  const merged = [...ranges, next].sort((left, right) => left.from_sequence - right.from_sequence);
  return merged.reduce<ConversationEventPrunedRange[]>((result, candidate) => {
    const previous = result.at(-1);
    if (previous && candidate.from_sequence <= previous.through_sequence + 1 && candidate.reason === previous.reason) {
      previous.through_sequence = Math.max(previous.through_sequence, candidate.through_sequence);
      previous.pruned_at = candidate.pruned_at;
    } else result.push({ ...candidate });
    return result;
  }, []);
}

function readColdEvents(workspaceId: string, sessionId: string, afterSequence: number, limit = Number.POSITIVE_INFINITY): ConversationEventRecord[] {
  if (latestPrimaryConversationEventSequence(sessionId) !== undefined) return [];
  const storage = getJsonStorageBackend();
  const state = readTierState(workspaceId, sessionId);
  const events: ConversationEventRecord[] = [];
  for (const index of state.cold_segments) {
    if (index.through_sequence <= afterSequence || !storage.exists(index.path)) continue;
    try {
      const segment = storage.readJson<unknown>(index.path);
      if (!isColdSegment(segment) || segment.workspace_id !== workspaceId || segment.session_id !== sessionId || segment.events_sha256 !== segmentEventsHash(segment.events)) continue;
      events.push(...segment.events.filter((event) => event.sequence > afterSequence));
      if (events.length >= limit) break;
    } catch {
      // A corrupt archive remains observable as a sequence gap rather than being silently invented.
    }
  }
  return events.sort((left, right) => left.sequence - right.sequence).slice(0, limit);
}

function allStoredEvents(workspaceId: string, sessionId: string): ConversationEventRecord[] {
  const events = [...readColdEvents(workspaceId, sessionId, 0), ...hotEvents(sessionId)]
    .filter((event) => event.workspace_id === workspaceId && event.session_id === sessionId);
  const unique = new Map<number, ConversationEventRecord>();
  for (const event of events) unique.set(event.sequence, event);
  return [...unique.values()].sort((left, right) => left.sequence - right.sequence);
}

function loadCursor(workspaceId: string, sessionId: string): ConversationEventCursor {
  const relationalSequence = latestPrimaryConversationEventSequence(sessionId);
  if (relationalSequence !== undefined) {
    return { workspace_id: workspaceId, session_id: sessionId, last_sequence: relationalSequence, updated_at: nowIso() };
  }
  const storage = getJsonStorageBackend();
  const file = cursorPath(sessionId);
  if (storage.exists(file)) {
    const cursor = storage.readJson<ConversationEventCursor>(file);
    if (cursor.workspace_id === workspaceId && cursor.session_id === sessionId && Number.isInteger(cursor.last_sequence) && cursor.last_sequence >= 0) return cursor;
  }
  const lastSequence = allStoredEvents(workspaceId, sessionId).reduce((latest, event) => Math.max(latest, event.sequence), 0);
  const cursor = { workspace_id: workspaceId, session_id: sessionId, last_sequence: lastSequence, updated_at: nowIso() };
  storage.writeJson(file, cursor);
  return cursor;
}

function retentionGapAfter(state: ConversationEventTierState, afterSequence: number): ConversationEventPage["retention_gap"] {
  const range = state.pruned_ranges.find((candidate) => candidate.through_sequence > afterSequence);
  return range ? { from_sequence: Math.max(afterSequence + 1, range.from_sequence), through_sequence: range.through_sequence, reason: range.reason } : null;
}

export function listConversationEvents(input: { workspaceId: string; sessionId: string; afterSequence?: number; limit?: number }): ConversationEventRecord[] {
  return listConversationEventPage(input).events;
}

export function listConversationEventPage(input: { workspaceId: string; sessionId: string; afterSequence?: number; limit?: number }): ConversationEventPage {
  const after = Number.isInteger(input.afterSequence) ? Math.max(0, input.afterSequence || 0) : 0;
  const limit = Number.isInteger(input.limit) ? Math.max(1, Math.min(1_000, input.limit || 1)) : 250;
  const events = [...readColdEvents(input.workspaceId, input.sessionId, after, limit), ...storedEventPage(input.sessionId, after, limit)]
    .filter((event) => event.workspace_id === input.workspaceId && event.session_id === input.sessionId && event.sequence > after)
    .sort((left, right) => left.sequence - right.sequence)
    .filter((event, index, values) => index === 0 || values[index - 1]!.sequence !== event.sequence)
    .slice(0, limit);
  const retentionGap = retentionGapAfter(readTierState(input.workspaceId, input.sessionId), after);
  let sequenceGap: ConversationEventPage["sequence_gap"] = null;
  let expected = after + 1;
  if (retentionGap && expected >= retentionGap.from_sequence && expected <= retentionGap.through_sequence) {
    expected = retentionGap.through_sequence + 1;
  }
  for (const event of events) {
    if (event.sequence !== expected) {
      sequenceGap = { expected_sequence: expected, actual_sequence: event.sequence };
      break;
    }
    expected = event.sequence + 1;
  }
  const latest = latestConversationEventSequence(input.sessionId, input.workspaceId);
  const next = events.at(-1)?.sequence || retentionGap?.through_sequence || after;
  if (!events.length && latest > after && !retentionGap) {
    sequenceGap = { expected_sequence: after + 1, actual_sequence: latest };
  }
  return {
    events,
    after_sequence: after,
    next_after_sequence: next,
    latest_sequence: latest,
    has_more: next < latest,
    sequence_gap: sequenceGap,
    retention_gap: retentionGap,
  };
}

export function latestConversationEventSequence(sessionId: string, workspaceId = "default"): number {
  return loadCursor(workspaceId, sessionId).last_sequence;
}

/** O(1) compatibility lookup for request receipts written before receipt rows. */
export function readConversationEventByIdempotencyKey(input: {
  workspaceId: string;
  sessionId: string;
  idempotencyKey: string;
}): ConversationEventRecord | null {
  const relational = readPrimaryConversationEventByIdempotencyKey(input.sessionId, input.idempotencyKey);
  if (relational !== undefined) return relational?.workspace_id === input.workspaceId ? relational : null;
  const storage = getJsonStorageBackend();
  const file = idempotencyPath(input.sessionId, input.idempotencyKey);
  if (!storage.exists(file)) return null;
  try {
    const indexed = storage.readJson<ConversationEventIdempotencyRecord>(file);
    return indexed.workspace_id === input.workspaceId && indexed.session_id === input.sessionId &&
      indexed.idempotency_key === input.idempotencyKey && isEvent(indexed.event)
      ? indexed.event
      : null;
  } catch {
    // Historical idempotency state is a guard: an unreadable entry is handled
    // by request receipt recovery rather than inferred as a new command.
    return null;
  }
}

export function compactConversationEvents(input: {
  workspaceId: string;
  sessionId: string;
  policy?: Partial<ConversationEventRetentionPolicy>;
  now?: Date;
}): ConversationEventRetentionResult {
  const storage = getJsonStorageBackend();
  const policy = configuredPolicy(input.policy);
  const now = input.now || new Date();
  const nowTime = now.getTime();
  const cursor = loadCursor(input.workspaceId, input.sessionId);
  const state = readTierState(input.workspaceId, input.sessionId);
  const hot = hotEvents(input.sessionId).filter((event) => event.workspace_id === input.workspaceId && event.session_id === input.sessionId);
  const ageCutoff = policy.hotMaxAgeHours === null ? null : nowTime - policy.hotMaxAgeHours * 60 * 60 * 1_000;
  const byCount = Math.max(0, hot.length - policy.hotMaxEvents);
  const byAge = ageCutoff === null ? 0 : hot.findIndex((event) => Date.parse(event.created_at) > ageCutoff);
  const eligibleCount = Math.max(byCount, byAge < 0 && ageCutoff !== null ? hot.length : Math.max(0, byAge));
  let archivedEvents = 0;
  let archivedSegments = 0;
  let nextState = state;
  if (eligibleCount > 0) {
    const selected = hot.slice(0, Math.min(eligibleCount, policy.archiveBatchEvents));
    const fromSequence = selected[0]!.sequence;
    const throughSequence = selected.at(-1)!.sequence;
    const archivedAt = now.toISOString();
    const eventsSha256 = segmentEventsHash(selected);
    const archivePath = coldSegmentPath(input.sessionId, fromSequence, throughSequence);
    const segment: ConversationEventColdSegment = {
      schema_version: 1,
      workspace_id: input.workspaceId,
      session_id: input.sessionId,
      from_sequence: fromSequence,
      through_sequence: throughSequence,
      event_count: selected.length,
      first_created_at: selected[0]!.created_at,
      last_created_at: selected.at(-1)!.created_at,
      archived_at: archivedAt,
      events_sha256: eventsSha256,
      events: selected,
    };
    nextState = {
      ...state,
      cold_segments: [...state.cold_segments, {
        from_sequence: fromSequence,
        through_sequence: throughSequence,
        event_count: selected.length,
        first_created_at: segment.first_created_at,
        last_created_at: segment.last_created_at,
        archived_at: archivedAt,
        events_sha256: eventsSha256,
        path: archivePath,
      }].sort((left, right) => left.from_sequence - right.from_sequence),
      last_compaction_sequence: cursor.last_sequence,
      updated_at: archivedAt,
    };
    const write = () => {
      storage.writeJson(archivePath, segment);
      for (const event of selected) storage.removeJson(eventPath(input.sessionId, event.sequence, event.event_id));
      storage.writeJson(tierStatePath(input.sessionId), nextState);
    };
    if (storage.transaction) storage.transaction(write); else write();
    archivedEvents = selected.length;
    archivedSegments = 1;
    tierMetrics.compactions += 1;
    tierMetrics.archived_events += archivedEvents;
  }
  let prunedEvents = 0;
  let prunedSegments = 0;
  if (policy.allowDestructivePurge && policy.coldRetentionHours !== null) {
    const cutoff = nowTime - policy.coldRetentionHours * 60 * 60 * 1_000;
    const expired = nextState.cold_segments.filter((segment) => Date.parse(segment.last_created_at) <= cutoff);
    if (expired.length) {
      const prunedAt = now.toISOString();
      const surviving = nextState.cold_segments.filter((segment) => !expired.includes(segment));
      const prunedRanges = expired.reduce((ranges, segment) => appendPrunedRange(ranges, {
        from_sequence: segment.from_sequence,
        through_sequence: segment.through_sequence,
        pruned_at: prunedAt,
        reason: "cold_retention_expired",
      }), nextState.pruned_ranges);
      const purgedState: ConversationEventTierState = { ...nextState, cold_segments: surviving, pruned_ranges: prunedRanges, updated_at: prunedAt };
      const write = () => {
        for (const segment of expired) storage.removeJson(segment.path);
        storage.writeJson(tierStatePath(input.sessionId), purgedState);
      };
      if (storage.transaction) storage.transaction(write); else write();
      deletePrimaryConversationEventsThrough(input.sessionId, Math.max(...expired.map((segment) => segment.through_sequence)));
      prunedEvents = expired.reduce((total, segment) => total + segment.event_count, 0);
      prunedSegments = expired.length;
      tierMetrics.pruned_events += prunedEvents;
    }
  }
  return { archived_events: archivedEvents, archived_segments: archivedSegments, pruned_events: prunedEvents, pruned_segments: prunedSegments, latest_sequence: cursor.last_sequence };
}

export function getConversationEventRetentionStatus(input: { workspaceId: string; sessionId: string; policy?: Partial<ConversationEventRetentionPolicy> }): ConversationEventRetentionStatus {
  const policy = configuredPolicy(input.policy);
  const state = readTierState(input.workspaceId, input.sessionId);
  const hot = hotEvents(input.sessionId).filter((event) => event.workspace_id === input.workspaceId && event.session_id === input.sessionId);
  const coldEventCount = state.cold_segments.reduce((total, segment) => total + segment.event_count, 0);
  const prunedEventCount = state.pruned_ranges.reduce((total, range) => total + range.through_sequence - range.from_sequence + 1, 0);
  const earliestCold = state.cold_segments.at(0)?.from_sequence;
  const earliestHot = hot.at(0)?.sequence;
  return {
    workspace_id: input.workspaceId,
    session_id: input.sessionId,
    latest_sequence: latestConversationEventSequence(input.sessionId, input.workspaceId),
    hot_event_count: hot.length,
    cold_event_count: coldEventCount,
    cold_segment_count: state.cold_segments.length,
    pruned_event_count: prunedEventCount,
    earliest_replayable_sequence: [earliestCold, earliestHot].filter((value): value is number => value !== undefined).sort((left, right) => left - right)[0] || null,
    last_compaction_sequence: state.last_compaction_sequence,
    policy: {
      hot_max_events: policy.hotMaxEvents,
      hot_max_age_hours: policy.hotMaxAgeHours,
      archive_batch_events: policy.archiveBatchEvents,
      cold_retention_hours: policy.coldRetentionHours,
      destructive_purge_enabled: policy.allowDestructivePurge,
    },
  };
}

export function getConversationEventTierMetrics(): ConversationEventTierMetrics {
  return { ...tierMetrics };
}

function maybeCompactConversationEvents(workspaceId: string, sessionId: string, latestSequence: number): void {
  const policy = configuredPolicy();
  if (latestSequence <= policy.hotMaxEvents) return;
  const state = readTierState(workspaceId, sessionId);
  if (latestSequence - state.last_compaction_sequence < policy.archiveBatchEvents && state.last_compaction_sequence > 0) return;
  try {
    compactConversationEvents({ workspaceId, sessionId, policy });
  } catch {
    // Event delivery must not fail because best-effort tier maintenance was unavailable.
    tierMetrics.failures += 1;
  }
}

export function appendConversationEvent(input: {
  workspaceId: string;
  sessionId: string;
  type: string;
  payload: Record<string, unknown>;
  orchestrationEventId?: string | null;
  idempotencyKey?: string | null;
}): ConversationEventRecord {
  const storage = getJsonStorageBackend();
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const relational = appendPrimaryConversationEvent({
    event_id: generateEventId(),
    workspace_id: input.workspaceId,
    session_id: input.sessionId,
    orchestration_event_id: input.orchestrationEventId || null,
    type: input.type,
    payload: structuredClone(input.payload),
    idempotency_key: idempotencyKey,
    created_at: nowIso(),
  });
  if (relational !== undefined) {
    const mirror = () => {
      storage.writeJson(cursorPath(input.sessionId), {
        workspace_id: input.workspaceId,
        session_id: input.sessionId,
        last_sequence: relational.sequence,
        updated_at: relational.created_at,
      });
      if (idempotencyKey) storage.writeJson(idempotencyPath(input.sessionId, idempotencyKey), {
        workspace_id: input.workspaceId,
        session_id: input.sessionId,
        idempotency_key: idempotencyKey,
        event: relational,
      } satisfies ConversationEventIdempotencyRecord);
      storage.writeJson(eventPath(input.sessionId, relational.sequence, relational.event_id), relational);
    };
    if (storage.transaction) storage.transaction(mirror); else mirror();
    maybeCompactConversationEvents(input.workspaceId, input.sessionId, relational.sequence);
    for (const listener of listeners.get(input.sessionId) || []) {
      try { listener(relational); } catch { /* Event observers cannot change persistence. */ }
    }
    return relational;
  }
  if (idempotencyKey) {
    const indexedPath = idempotencyPath(input.sessionId, idempotencyKey);
    if (storage.exists(indexedPath)) {
      const indexed = storage.readJson<ConversationEventIdempotencyRecord>(indexedPath);
      if (indexed.workspace_id === input.workspaceId && indexed.session_id === input.sessionId && indexed.idempotency_key === idempotencyKey && isEvent(indexed.event)) return indexed.event;
      storage.removeJson(indexedPath);
    }
  }
  const cursor = loadCursor(input.workspaceId, input.sessionId);
  const event: ConversationEventRecord = {
    event_id: generateEventId(),
    workspace_id: input.workspaceId,
    session_id: input.sessionId,
    orchestration_event_id: input.orchestrationEventId || null,
    sequence: cursor.last_sequence + 1,
    type: input.type,
    payload: structuredClone(input.payload),
    idempotency_key: idempotencyKey,
    created_at: nowIso(),
  };
  const persist = () => {
    storage.writeJson(cursorPath(input.sessionId), { ...cursor, last_sequence: event.sequence, updated_at: event.created_at });
    if (idempotencyKey) storage.writeJson(idempotencyPath(input.sessionId, idempotencyKey), { workspace_id: input.workspaceId, session_id: input.sessionId, idempotency_key: idempotencyKey, event } satisfies ConversationEventIdempotencyRecord);
    storage.writeJson(eventPath(input.sessionId, event.sequence, event.event_id), event);
  };
  if (storage.transaction) storage.transaction(persist); else persist();
  maybeCompactConversationEvents(input.workspaceId, input.sessionId, event.sequence);
  for (const listener of listeners.get(input.sessionId) || []) {
    try { listener(event); } catch { /* Event observers cannot change persistence. */ }
  }
  return event;
}

export function subscribeConversationEvents(sessionId: string, listener: ConversationEventListener): () => void {
  const sessionListeners = listeners.get(sessionId) || new Set<ConversationEventListener>();
  sessionListeners.add(listener);
  listeners.set(sessionId, sessionListeners);
  return () => {
    sessionListeners.delete(listener);
    if (!sessionListeners.size) listeners.delete(sessionId);
  };
}
