import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  AGENT_DAG_EVENTS_DIR,
  AGENT_RUN_EVENTS_DIR,
  RUNTIME_WORKSPACE_CHANGE_SETS_DIR,
  RUNTIME_WORKSPACE_FILE_PROJECTIONS_DIR,
  SESSIONS_DIR,
} from "./config.js";
import { listSessionMessages } from "./session-message-store.js";
import {
  rebuildSessionRecallJournal,
  sessionRecallPathsForTests,
} from "./session-recall-store.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import {
  checkAgentRunLookupIndex,
  rebuildAgentRunLookupIndex,
} from "./agent-runtime-store.js";
import type { AgentDagEventRecord, AgentRunEventRecord, SessionMessageRecord, SessionRecord } from "./types.js";
import {
  listRuntimeWorkspaceChangeSetsForSession,
  rebuildRuntimeWorkspaceChangeSetSessionIndex,
  rebuildRuntimeWorkspaceFileProjection,
  type RuntimeWorkspaceChangeSet,
  type RuntimeWorkspaceFileProjection,
} from "./runtime/workspace-change-set.js";

/**
 * Maintenance is deliberately derived-only. Canonical Session messages, DAG
 * events, AgentRun events, and Change Sets are read but never rewritten here.
 */
export type StorageDerivedIndexKind =
  | "session_recall_journal"
  | "agent_dag_event"
  | "agent_run_event"
  | "agent_run_lookup"
  | "workspace_change_set_session"
  | "workspace_change_set_projection";

export type StorageDerivedIndexIssueKind =
  | "missing"
  | "stale"
  | "malformed"
  | "canonical_invalid"
  | "rebuild_not_exposed";

export interface StorageDerivedIndexIssue {
  index_kind: StorageDerivedIndexKind;
  issue: StorageDerivedIndexIssueKind;
  location: string;
  detail: string;
}

export interface StorageDerivedIndexCheck {
  index_kind: StorageDerivedIndexKind;
  canonical_records: number;
  derived_records: number;
  issues: StorageDerivedIndexIssue[];
}

export interface StorageDerivedIndexReport {
  checked_at: string;
  backend_kind: string;
  ok: boolean;
  checks: StorageDerivedIndexCheck[];
  issues: StorageDerivedIndexIssue[];
}

export interface StorageDerivedIndexRebuildResult {
  rebuilt_at: string;
  report_before: StorageDerivedIndexReport;
  report_after: StorageDerivedIndexReport;
  rebuilt: Array<{ index_kind: StorageDerivedIndexKind; records: number }>;
  integration_notes: string[];
}

interface AgentDagCursor {
  workspace_id: string;
  dag_id: string;
  last_sequence: number;
  updated_at: string;
}

interface AgentRunCursor {
  workspace_id: string;
  agent_run_id: string;
  last_sequence: number;
  updated_at: string;
}

interface IndexedEvent<TEvent> {
  workspace_id: string;
  idempotency_key: string;
  event: TEvent;
  dag_id?: string;
  agent_run_id?: string;
}

interface ExpectedDerivedFiles {
  files: Map<string, unknown>;
  directories: string[];
  canonicalIssues: StorageDerivedIndexIssue[];
  canonicalRecords: number;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeDecodeDirectoryName(name: string): string | null {
  try {
    return decodeURIComponent(name);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isAgentDagEvent(value: unknown): value is AgentDagEventRecord {
  return isRecord(value)
    && typeof value.event_id === "string"
    && typeof value.dag_id === "string"
    && Number.isInteger(value.sequence)
    && Number(value.sequence) > 0
    && typeof value.type === "string"
    && typeof value.node_id === "string"
    && typeof value.workspace_id === "string"
    && typeof value.idempotency_key === "string";
}

function isAgentRunEvent(value: unknown): value is AgentRunEventRecord {
  return isRecord(value)
    && typeof value.event_id === "string"
    && typeof value.agent_run_id === "string"
    && Number.isInteger(value.sequence)
    && Number(value.sequence) > 0
    && typeof value.workspace_id === "string";
}

function eventFiles(directory: string): string[] {
  const storage = getJsonStorageBackend();
  return storage.listJsonFiles(directory)
    .filter((filePath) => /^\d{10}-.+[.]json$/u.test(path.basename(filePath)));
}

function readJsonOrIssue(
  filePath: string,
  indexKind: StorageDerivedIndexKind,
  issues: StorageDerivedIndexIssue[],
): unknown | null {
  try {
    return getJsonStorageBackend().readJson<unknown>(filePath);
  } catch {
    issues.push({
      index_kind: indexKind,
      issue: "malformed",
      location: filePath,
      detail: "The derived JSON record cannot be read.",
    });
    return null;
  }
}

function compareExpectedFiles(
  indexKind: StorageDerivedIndexKind,
  expected: ExpectedDerivedFiles,
): StorageDerivedIndexCheck {
  const storage = getJsonStorageBackend();
  const issues = [...expected.canonicalIssues];
  let derivedRecords = 0;
  const observedPaths = new Set<string>();
  for (const directory of expected.directories) {
    for (const filePath of storage.listJsonFiles(directory)) {
      observedPaths.add(path.resolve(filePath));
      derivedRecords += 1;
    }
  }
  for (const [filePath, expectedValue] of expected.files) {
    const target = path.resolve(filePath);
    if (!storage.exists(target)) {
      issues.push({
        index_kind: indexKind,
        issue: "missing",
        location: target,
        detail: "Canonical records require this derived entry.",
      });
      continue;
    }
    const actual = readJsonOrIssue(target, indexKind, issues);
    const valuesMatch = path.basename(target) === "_cursor.json"
      ? cursorEqual(actual, expectedValue)
      : isDeepStrictEqual(actual, expectedValue);
    if (actual !== null && !valuesMatch) {
      issues.push({
        index_kind: indexKind,
        issue: "stale",
        location: target,
        detail: "The derived entry does not match its canonical records.",
      });
    }
    observedPaths.delete(target);
  }
  for (const stalePath of observedPaths) {
    issues.push({
      index_kind: indexKind,
      issue: "stale",
      location: stalePath,
      detail: "No canonical record requires this derived entry.",
    });
  }
  return {
    index_kind: indexKind,
    canonical_records: expected.canonicalRecords,
    derived_records: derivedRecords,
    issues,
  };
}

function dagDirectory(dagId: string): string {
  return path.join(AGENT_DAG_EVENTS_DIR, encodeURIComponent(dagId));
}

function expectedAgentDagEventFiles(): ExpectedDerivedFiles {
  const storage = getJsonStorageBackend();
  const files = new Map<string, unknown>();
  const directories: string[] = [];
  const canonicalIssues: StorageDerivedIndexIssue[] = [];
  let canonicalRecords = 0;
  for (const rawDirectory of storage.listDirs(AGENT_DAG_EVENTS_DIR)) {
    const dagId = safeDecodeDirectoryName(path.basename(rawDirectory));
    if (!dagId) continue;
    const events: AgentDagEventRecord[] = [];
    for (const filePath of eventFiles(rawDirectory)) {
      const value = readJsonOrIssue(filePath, "agent_dag_event", canonicalIssues);
      if (!isAgentDagEvent(value)) {
        canonicalIssues.push({ index_kind: "agent_dag_event", issue: "canonical_invalid", location: filePath, detail: "Event record has an invalid shape." });
        continue;
      }
      canonicalRecords += 1;
      if (value.dag_id !== dagId) {
        canonicalIssues.push({ index_kind: "agent_dag_event", issue: "canonical_invalid", location: filePath, detail: "Event dag_id does not match its canonical directory." });
        continue;
      }
      events.push(value);
    }
    if (!events.length) continue;
    events.sort((left, right) => left.sequence - right.sequence || left.event_id.localeCompare(right.event_id));
    const workspaceId = events[0].workspace_id;
    if (events.some((event) => event.workspace_id !== workspaceId)) {
      canonicalIssues.push({ index_kind: "agent_dag_event", issue: "canonical_invalid", location: rawDirectory, detail: "A DAG event stream has more than one workspace_id." });
    }
    const seenSequences = new Set<number>();
    const idempotency = new Map<string, AgentDagEventRecord>();
    const latestRoute = new Map<string, AgentDagEventRecord>();
    const latestNode = new Map<string, AgentDagEventRecord>();
    for (const event of events) {
      if (seenSequences.has(event.sequence)) canonicalIssues.push({ index_kind: "agent_dag_event", issue: "canonical_invalid", location: rawDirectory, detail: `Duplicate canonical sequence ${event.sequence}.` });
      seenSequences.add(event.sequence);
      if (idempotency.has(event.idempotency_key)) canonicalIssues.push({ index_kind: "agent_dag_event", issue: "canonical_invalid", location: rawDirectory, detail: `Duplicate canonical idempotency key ${event.idempotency_key}.` });
      idempotency.set(event.idempotency_key, event);
      if (event.type === "route.evaluated") latestRoute.set(event.node_id, event);
      latestNode.set(`${event.node_id}:${event.type}`, event);
    }
    const root = dagDirectory(dagId);
    const idempotencyDir = path.join(root, "_idempotency");
    const latestDir = path.join(root, "_latest");
    const nodeLatestDir = path.join(root, "_node-latest");
    directories.push(idempotencyDir, latestDir, nodeLatestDir);
    files.set(path.join(root, "_cursor.json"), {
      workspace_id: workspaceId,
      dag_id: dagId,
      last_sequence: events.at(-1)!.sequence,
      // A cursor timestamp is informational and changes on every rebuild.
      updated_at: "__rebuilt__",
    } satisfies AgentDagCursor);
    for (const [key, event] of idempotency) {
      files.set(path.join(idempotencyDir, `${digest(key)}.json`), {
        workspace_id: workspaceId,
        dag_id: dagId,
        idempotency_key: key,
        event,
      } satisfies IndexedEvent<AgentDagEventRecord>);
    }
    for (const [nodeId, event] of latestRoute) files.set(path.join(latestDir, `${digest(nodeId)}.json`), event);
    for (const [key, event] of latestNode) files.set(path.join(nodeLatestDir, `${digest(key)}.json`), event);
  }
  return { files, directories, canonicalIssues, canonicalRecords };
}

function runDirectory(agentRunId: string): string {
  return path.join(AGENT_RUN_EVENTS_DIR, encodeURIComponent(agentRunId));
}

function expectedAgentRunEventFiles(): ExpectedDerivedFiles {
  const storage = getJsonStorageBackend();
  const files = new Map<string, unknown>();
  const directories: string[] = [];
  const canonicalIssues: StorageDerivedIndexIssue[] = [];
  let canonicalRecords = 0;
  for (const rawDirectory of storage.listDirs(AGENT_RUN_EVENTS_DIR)) {
    const agentRunId = safeDecodeDirectoryName(path.basename(rawDirectory));
    if (!agentRunId) continue;
    const events: AgentRunEventRecord[] = [];
    for (const filePath of eventFiles(rawDirectory)) {
      const value = readJsonOrIssue(filePath, "agent_run_event", canonicalIssues);
      if (!isAgentRunEvent(value)) {
        canonicalIssues.push({ index_kind: "agent_run_event", issue: "canonical_invalid", location: filePath, detail: "Event record has an invalid shape." });
        continue;
      }
      canonicalRecords += 1;
      if (value.agent_run_id !== agentRunId) {
        canonicalIssues.push({ index_kind: "agent_run_event", issue: "canonical_invalid", location: filePath, detail: "Event agent_run_id does not match its canonical directory." });
        continue;
      }
      events.push(value);
    }
    if (!events.length) continue;
    events.sort((left, right) => left.sequence - right.sequence || left.event_id.localeCompare(right.event_id));
    const workspaceId = events[0].workspace_id;
    if (events.some((event) => event.workspace_id !== workspaceId)) canonicalIssues.push({ index_kind: "agent_run_event", issue: "canonical_invalid", location: rawDirectory, detail: "An AgentRun event stream has more than one workspace_id." });
    const seenSequences = new Set<number>();
    const idempotency = new Map<string, AgentRunEventRecord>();
    for (const event of events) {
      if (seenSequences.has(event.sequence)) canonicalIssues.push({ index_kind: "agent_run_event", issue: "canonical_invalid", location: rawDirectory, detail: `Duplicate canonical sequence ${event.sequence}.` });
      seenSequences.add(event.sequence);
      if (!event.idempotency_key) continue;
      if (idempotency.has(event.idempotency_key)) canonicalIssues.push({ index_kind: "agent_run_event", issue: "canonical_invalid", location: rawDirectory, detail: `Duplicate canonical idempotency key ${event.idempotency_key}.` });
      idempotency.set(event.idempotency_key, event);
    }
    const root = runDirectory(agentRunId);
    const idempotencyDir = path.join(root, "_idempotency");
    directories.push(idempotencyDir);
    files.set(path.join(root, "_cursor.json"), {
      workspace_id: workspaceId,
      agent_run_id: agentRunId,
      last_sequence: events.at(-1)!.sequence,
      updated_at: "__rebuilt__",
    } satisfies AgentRunCursor);
    for (const [key, event] of idempotency) {
      files.set(path.join(idempotencyDir, `${digest(key)}.json`), {
        workspace_id: workspaceId,
        agent_run_id: agentRunId,
        idempotency_key: key,
        event,
      } satisfies IndexedEvent<AgentRunEventRecord>);
    }
  }
  return { files, directories, canonicalIssues, canonicalRecords };
}

function cursorEqual(actual: unknown, expected: unknown): boolean {
  if (!isRecord(actual) || !isRecord(expected)) return false;
  const { updated_at: _actualUpdatedAt, ...actualStable } = actual;
  const { updated_at: _expectedUpdatedAt, ...expectedStable } = expected;
  return isDeepStrictEqual(actualStable, expectedStable);
}

function recallText(message: SessionMessageRecord): string {
  for (const key of ["text", "narrative_reply", "turn_summary", "summary", "user_text"]) {
    const value = message.content?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function expectedRecallJournal(): { records: unknown[]; issues: StorageDerivedIndexIssue[] } {
  const storage = getJsonStorageBackend();
  const issues: StorageDerivedIndexIssue[] = [];
  const sessions = storage.listJsonFiles(SESSIONS_DIR)
    .flatMap((filePath) => {
      const record = readJsonOrIssue(filePath, "session_recall_journal", issues);
      return isRecord(record) && typeof record.session_id === "string" ? [record as unknown as SessionRecord] : [];
    });
  const records: unknown[] = [];
  for (const session of sessions) {
    for (const message of listSessionMessages(session.session_id)) {
      const text = recallText(message);
      if (!text || (message.role !== "user" && message.role !== "orchestrator")) continue;
      records.push({
        schema_version: 1,
        message_id: message.message_id,
        workspace_id: session.workspace_id || "default",
        session_id: session.session_id,
        session_title: session.title,
        role: message.role,
        kind: message.kind,
        text,
        created_at: message.created_at,
      });
    }
  }
  return { records, issues };
}

function checkSessionRecallJournal(): StorageDerivedIndexCheck {
  const { journal } = sessionRecallPathsForTests();
  const expected = expectedRecallJournal();
  const issues = [...expected.issues];
  let actual: unknown[] = [];
  if (!fs.existsSync(journal)) {
    if (expected.records.length) issues.push({ index_kind: "session_recall_journal", issue: "missing", location: journal, detail: "Session messages require a recall journal." });
  } else {
    try {
      actual = fs.readFileSync(journal, "utf8").split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
      if (!isDeepStrictEqual(actual, expected.records)) issues.push({ index_kind: "session_recall_journal", issue: "stale", location: journal, detail: "The recall journal does not match canonical Session messages." });
    } catch {
      issues.push({ index_kind: "session_recall_journal", issue: "malformed", location: journal, detail: "The recall journal is not valid JSONL." });
    }
  }
  return { index_kind: "session_recall_journal", canonical_records: expected.records.length, derived_records: actual.length, issues };
}

function expectedWorkspaceProjection(sessionId: string, history: RuntimeWorkspaceChangeSet[]): Omit<RuntimeWorkspaceFileProjection, "generated_at"> {
  const ordered = [...history].sort((left, right) => left.created_at.localeCompare(right.created_at));
  const files = new Map<string, RuntimeWorkspaceFileProjection["files"][number]>();
  for (const changeSet of ordered) {
    if (changeSet.status !== "applied" && changeSet.status !== "pending") continue;
    for (const change of changeSet.changes) {
      files.set(change.relative_path, {
        relative_path: change.relative_path,
        kind: change.kind,
        status: changeSet.status,
        origin: changeSet.origin || "runtime",
        change_set_id: changeSet.change_set_id,
        source_root: changeSet.source_root,
        before_size_bytes: change.before_size_bytes,
        after_size_bytes: change.after_size_bytes,
        added_lines: change.diff.lines.filter((line) => line.kind === "added").length,
        deleted_lines: change.diff.lines.filter((line) => line.kind === "deleted").length,
        created_at: changeSet.created_at,
      });
    }
  }
  const latest = ordered.at(-1) || null;
  const latestPending = [...ordered].reverse().find((changeSet) => changeSet.status === "pending") || null;
  return {
    schema_version: 1,
    session_id: sessionId,
    source_root: latest?.source_root || latestPending?.source_root || "",
    latest_change_set_id: latest?.change_set_id || null,
    latest_pending_change_set_id: latestPending?.change_set_id || null,
    file_count: files.size,
    files: [...files.values()].sort((left, right) => left.relative_path.localeCompare(right.relative_path)),
    recent_change_sets: ordered.slice(-20).reverse().map((changeSet) => ({
      change_set_id: changeSet.change_set_id,
      status: changeSet.status,
      origin: changeSet.origin || "runtime",
      source_root: changeSet.source_root,
      changes: changeSet.changes.map((change) => ({
        relative_path: change.relative_path,
        kind: change.kind,
        before_size_bytes: change.before_size_bytes,
        after_size_bytes: change.after_size_bytes,
        added_lines: change.diff.lines.filter((line) => line.kind === "added").length,
        deleted_lines: change.diff.lines.filter((line) => line.kind === "deleted").length,
      })),
      blocked_reason: changeSet.blocked_reason,
      created_at: changeSet.created_at,
      resolved_at: changeSet.resolved_at,
    })),
  };
}

function checkWorkspaceChangeSets(): StorageDerivedIndexCheck[] {
  const storage = getJsonStorageBackend();
  const canonicalIssues: StorageDerivedIndexIssue[] = [];
  const records = storage.listJsonFiles(RUNTIME_WORKSPACE_CHANGE_SETS_DIR).flatMap((filePath) => {
    const record = readJsonOrIssue(filePath, "workspace_change_set_projection", canonicalIssues);
    return isRecord(record) && typeof record.change_set_id === "string" ? [record as unknown as RuntimeWorkspaceChangeSet] : [];
  });
  const bySession = new Map<string, RuntimeWorkspaceChangeSet[]>();
  for (const record of records) {
    if (!record.session_id) continue;
    const bucket = bySession.get(record.session_id) || [];
    bucket.push(record);
    bySession.set(record.session_id, bucket);
  }
  const sessionIndexIssues: StorageDerivedIndexIssue[] = [];
  const projectionIssues: StorageDerivedIndexIssue[] = [...canonicalIssues];
  let projectionCount = 0;
  for (const [sessionId, history] of bySession) {
    const canonicalIds = history.map((record) => record.change_set_id).sort();
    const indexedIds = listRuntimeWorkspaceChangeSetsForSession(sessionId).map((record) => record.change_set_id).sort();
    if (!isDeepStrictEqual(indexedIds, canonicalIds)) {
      sessionIndexIssues.push({ index_kind: "workspace_change_set_session", issue: "stale", location: sessionId, detail: "The process-local Session Change Set index disagrees with canonical records." });
    }
    const target = path.join(RUNTIME_WORKSPACE_FILE_PROJECTIONS_DIR, `${encodeURIComponent(sessionId)}.json`);
    const expected = expectedWorkspaceProjection(sessionId, history);
    projectionCount += 1;
    if (!storage.exists(target)) {
      projectionIssues.push({ index_kind: "workspace_change_set_projection", issue: "missing", location: target, detail: "Session Change Sets require a file projection." });
      continue;
    }
    const actual = readJsonOrIssue(target, "workspace_change_set_projection", projectionIssues);
    if (isRecord(actual)) {
      const { generated_at: _generatedAt, ...stableActual } = actual;
      if (!isDeepStrictEqual(stableActual, expected)) projectionIssues.push({ index_kind: "workspace_change_set_projection", issue: "stale", location: target, detail: "The file projection does not match canonical Change Sets." });
    }
  }
  return [
    { index_kind: "workspace_change_set_session", canonical_records: records.length, derived_records: bySession.size, issues: sessionIndexIssues },
    { index_kind: "workspace_change_set_projection", canonical_records: records.length, derived_records: projectionCount, issues: projectionIssues },
  ];
}

function checkAgentRunLookup(): StorageDerivedIndexCheck {
  const consistency = checkAgentRunLookupIndex();
  return {
    index_kind: "agent_run_lookup",
    canonical_records: consistency.canonical_records,
    derived_records: consistency.indexed_records,
    issues: consistency.issues.map((detail) => ({
      index_kind: "agent_run_lookup" as const,
      issue: "stale" as const,
      location: "agent-runs",
      detail,
    })),
  };
}

export function checkStorageDerivedIndexes(): StorageDerivedIndexReport {
  const checks = [
    checkSessionRecallJournal(),
    compareExpectedFiles("agent_dag_event", expectedAgentDagEventFiles()),
    compareExpectedFiles("agent_run_event", expectedAgentRunEventFiles()),
    checkAgentRunLookup(),
    ...checkWorkspaceChangeSets(),
  ];
  const issues = checks.flatMap((check) => check.issues);
  return {
    checked_at: new Date().toISOString(),
    backend_kind: getJsonStorageBackend().kind,
    ok: issues.length === 0,
    checks,
    issues,
  };
}

function rebuildExpectedFiles(expected: ExpectedDerivedFiles): number {
  const storage = getJsonStorageBackend();
  const expectedPaths = new Set([...expected.files.keys()].map((filePath) => path.resolve(filePath)));
  for (const directory of expected.directories) {
    for (const filePath of storage.listJsonFiles(directory)) {
      if (!expectedPaths.has(path.resolve(filePath))) storage.removeJson(filePath);
    }
  }
  for (const [filePath, value] of expected.files) {
    const output = isRecord(value) && Object.prototype.hasOwnProperty.call(value, "updated_at")
      ? { ...value, updated_at: new Date().toISOString() }
      : value;
    storage.writeJson(filePath, output);
  }
  return expected.files.size;
}

export function rebuildStorageDerivedIndexes(): StorageDerivedIndexRebuildResult {
  const reportBefore = checkStorageDerivedIndexes();
  const rebuilt: StorageDerivedIndexRebuildResult["rebuilt"] = [];
  rebuilt.push({ index_kind: "session_recall_journal", records: rebuildSessionRecallJournal() });
  const dag = expectedAgentDagEventFiles();
  rebuilt.push({ index_kind: "agent_dag_event", records: rebuildExpectedFiles(dag) });
  const agentRun = expectedAgentRunEventFiles();
  rebuilt.push({ index_kind: "agent_run_event", records: rebuildExpectedFiles(agentRun) });
  const agentRunLookup = rebuildAgentRunLookupIndex();
  rebuilt.push({ index_kind: "agent_run_lookup", records: agentRunLookup.records });

  const storage = getJsonStorageBackend();
  const sessionIndex = rebuildRuntimeWorkspaceChangeSetSessionIndex();
  rebuilt.push({ index_kind: "workspace_change_set_session", records: sessionIndex.records });
  const sessionIds = new Set(storage.listJsonFiles(RUNTIME_WORKSPACE_CHANGE_SETS_DIR).flatMap((filePath) => {
    const record = readJsonOrIssue(filePath, "workspace_change_set_projection", []);
    return isRecord(record) && typeof record.session_id === "string" && record.session_id ? [record.session_id] : [];
  }));
  for (const sessionId of sessionIds) rebuildRuntimeWorkspaceFileProjection(sessionId);
  rebuilt.push({ index_kind: "workspace_change_set_projection", records: sessionIds.size });

  return {
    rebuilt_at: new Date().toISOString(),
    report_before: reportBefore,
    report_after: checkStorageDerivedIndexes(),
    rebuilt,
    integration_notes: [
      "All rebuilt entries are derived indexes or projections; canonical Session messages, DAG and AgentRun events, and Change Sets are unchanged.",
    ],
  };
}
