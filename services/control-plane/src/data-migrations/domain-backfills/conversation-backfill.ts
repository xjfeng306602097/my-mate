import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CONVERSATION_TURN_LEASES_DIR, DATA_DIR } from "../../config.js";
import {
  createConversationRelationalRepository,
  type ConversationRelationalRepository,
} from "../../relational/conversation/repository.js";
import { createLegacyOrphanSessionEnvelope } from "../../relational/conversation/primary-schema.js";
import type { SqliteDatabase } from "../../relational/conversation/schema.js";

/** A raw row from the existing SQLite JSON compatibility store. */
export interface JsonRecordSourceRow {
  readonly path: string;
  readonly json_text: string;
}

export interface ConversationBackfillQuarantineItem {
  readonly source_path: string;
  readonly entity: "session" | "message" | "action" | "event" | "turn_lease" | "extension";
  readonly reason:
    | "malformed_json"
    | "invalid_record"
    | "orphan_session"
    | "target_conflict"
    | "write_failed";
  readonly detail: string;
}

export interface ConversationBackfillCounts {
  readonly source_records: number;
  readonly imported: number;
  readonly skipped_existing: number;
  readonly quarantined: number;
}

export interface ConversationParityMismatch {
  readonly entity: "session" | "message" | "action" | "event" | "extension";
  readonly source_path: string;
  readonly reason: string;
}

export interface ConversationParityReport {
  readonly ok: boolean;
  readonly source: {
    readonly sessions: number;
    readonly messages: number;
    readonly actions: number;
    readonly events: number;
  };
  readonly relational: {
    readonly sessions: number;
    readonly messages: number;
    readonly actions: number;
    readonly events: number;
  };
  readonly mismatches: readonly ConversationParityMismatch[];
}

export interface ConversationBackfillReport {
  readonly schema_version: 1;
  readonly domain: "conversation";
  readonly dry_run: boolean;
  /** No system migration-audit table exists yet; this report is the durable caller-owned evidence. */
  readonly audit_persistence: { readonly kind: "report_only"; readonly reason: string };
  readonly source_rows_seen: number;
  readonly sessions: ConversationBackfillCounts;
  readonly messages: ConversationBackfillCounts;
  readonly actions: ConversationBackfillCounts;
  readonly events: ConversationBackfillCounts;
  readonly turn_leases: ConversationBackfillCounts & { readonly active: number; readonly fence_files: number };
  readonly extensions: ConversationBackfillCounts;
  readonly quarantine: readonly ConversationBackfillQuarantineItem[];
  readonly parity: ConversationParityReport;
}

interface MutableCounts {
  source_records: number;
  imported: number;
  skipped_existing: number;
  quarantined: number;
}

interface ParsedRecord {
  readonly sourcePath: string;
  readonly entity: "session" | "message" | "action" | "event";
  readonly value: Record<string, unknown>;
}

interface MappedMessage extends ParsedRecord {
  readonly entity: "message";
  readonly sessionId: string;
  readonly messageId: string;
  readonly createdAt: string;
}

interface MappedSession extends ParsedRecord {
  readonly entity: "session";
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly executionPreference: string;
  readonly parentSessionId: string | null;
  readonly rootSessionId: string | null;
}

interface MappedAction extends ParsedRecord {
  readonly entity: "action";
  readonly sessionId: string;
  readonly actionId: string;
  readonly actionKind: string;
  readonly status: string;
  readonly argumentsDigest: string;
  readonly arguments: Record<string, unknown>;
  readonly createdAt: string;
  readonly terminalAt: string | null;
  readonly idempotencyKey: string | null;
}

interface MappedEvent extends ParsedRecord {
  readonly entity: "event";
  readonly sessionId: string;
  readonly eventId: string;
  readonly sequence: number;
  readonly eventType: string;
  readonly payload: Record<string, unknown>;
  readonly actionId: string | null;
  readonly idempotencyKey: string | null;
  readonly createdAt: string;
}

interface LegacyTurnLease {
  readonly schema_version?: number;
  readonly lease_id: string;
  readonly fencing_token: number;
  readonly lease_generation?: number;
  readonly workspace_id: string;
  readonly session_id: string;
  readonly owner_id: string;
  readonly owner_host?: string | null;
  readonly owner_pid?: number | null;
  readonly instance_epoch?: string | null;
  readonly request_id?: string | null;
  readonly acquired_at: string;
  readonly heartbeat_at: string;
  readonly heartbeat_sequence?: number;
  readonly ttl_ms?: number;
  readonly expires_at: string;
  readonly status: "active" | "released" | "expired";
  readonly cancel_requested_at?: string | null;
  readonly cancel_reason?: string | null;
}

interface LeaseSource {
  readonly sourcePath: string;
  readonly lease: LegacyTurnLease;
  readonly fencePath?: string;
  readonly fenceToken?: number;
}

const ENTITY_ZERO = (): MutableCounts => ({ source_records: 0, imported: 0, skipped_existing: 0, quarantined: 0 });
const HEX_SHA256 = /^[0-9a-f]{64}$/u;

function isIso(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function leaseRoot(root?: string): string {
  return path.resolve(root || path.join(DATA_DIR, "conversation-turn-leases"));
}

function parseLease(value: unknown): LegacyTurnLease | null {
  const source = row(value);
  if (!source) return null;
  const status = source.status === "active" || source.status === "released" || source.status === "expired" ? source.status : null;
  const fencingToken = Number(source.fencing_token);
  const leaseGeneration = source.lease_generation === undefined ? fencingToken : Number(source.lease_generation);
  if (!status || typeof source.lease_id !== "string" || !source.lease_id || typeof source.workspace_id !== "string" || !source.workspace_id ||
      typeof source.session_id !== "string" || !source.session_id || typeof source.owner_id !== "string" || !source.owner_id ||
      !Number.isInteger(fencingToken) || fencingToken < 1 || !Number.isInteger(leaseGeneration) || leaseGeneration < 1 ||
      !isIso(source.acquired_at) || !isIso(source.heartbeat_at) || !isIso(source.expires_at)) return null;
  return source as unknown as LegacyTurnLease;
}

/** Reads the historical two-level lease files without mutating them. */
export function readConversationTurnLeaseSources(root?: string): { readonly items: readonly LeaseSource[]; readonly malformed: readonly string[]; readonly active: number; readonly fenceFiles: number } {
  const rootPath = leaseRoot(root);
  const leases = new Map<string, { sourcePath: string; lease: LegacyTurnLease }>();
  const fences = new Map<string, { path: string; token: number }>();
  const malformed: string[] = [];
  let fenceFiles = 0;
  if (!fs.existsSync(rootPath)) return { items: [], malformed, active: 0, fenceFiles };
  for (const workspaceEntry of fs.readdirSync(rootPath, { withFileTypes: true })) {
    if (!workspaceEntry.isDirectory()) continue;
    const workspacePath = path.join(rootPath, workspaceEntry.name);
    for (const fileEntry of fs.readdirSync(workspacePath, { withFileTypes: true })) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith(".json")) continue;
      const filePath = path.join(workspacePath, fileEntry.name);
      let parsed: unknown;
      try { parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown; } catch { malformed.push(filePath); continue; }
      if (fileEntry.name.endsWith(".fence.json")) {
        const token = Number(row(parsed)?.fencing_token);
        fenceFiles += 1;
        if (Number.isInteger(token) && token > 0) {
          const baseName = fileEntry.name.slice(0, -".fence.json".length);
          fences.set(`${workspaceEntry.name}/${baseName}`, { path: filePath, token });
        } else malformed.push(filePath);
        continue;
      }
      const lease = parseLease(parsed);
      if (!lease) { malformed.push(filePath); continue; }
      leases.set(`${workspaceEntry.name}/${fileEntry.name.slice(0, -".json".length)}`, { sourcePath: filePath, lease });
    }
  }
  const items: LeaseSource[] = [];
  const syntheticFence = (workspaceId: string, sessionId: string, fence: { path: string; token: number }): LeaseSource => {
    const timestamp = new Date().toISOString();
    return { sourcePath: fence.path, fencePath: fence.path, fenceToken: fence.token, lease: {
      schema_version: 2, lease_id: `legacy-fence-${workspaceId}-${sessionId}-${fence.token}`,
      fencing_token: fence.token, lease_generation: fence.token, workspace_id: workspaceId, session_id: sessionId,
      owner_id: "legacy-fence-migration", owner_host: null, owner_pid: null, instance_epoch: null,
      request_id: null, acquired_at: timestamp, heartbeat_at: timestamp, heartbeat_sequence: 0,
      ttl_ms: 1_000, expires_at: timestamp, status: "expired", cancel_requested_at: null, cancel_reason: null,
    } };
  };
  for (const [key, item] of leases) {
    const fence = fences.get(key);
    items.push({ ...item, fencePath: fence?.path, fenceToken: fence?.token });
    if (fence && fence.token > item.lease.fencing_token) {
      const [workspaceName, baseName] = key.split("/");
      items.push(syntheticFence(decodeURIComponent(workspaceName || ""), decodeURIComponent(baseName || ""), fence));
    }
    fences.delete(key);
  }
  for (const [key, fence] of fences) {
    // Keep an orphan fence as a synthetic released history row. It prevents
    // the next relational acquisition from resetting a token issued before
    // the lease file was removed.
    const [workspaceName, baseName] = key.split("/");
    const workspaceId = decodeURIComponent(workspaceName || "");
    const sessionId = decodeURIComponent(baseName || "");
    items.push(syntheticFence(workspaceId, sessionId, fence));
  }
  return { items, malformed, active: items.filter((item) => item.lease.status === "active").length, fenceFiles };
}

export function assertConversationTurnLeaseMigrationSafe(root?: string): void {
  const sources = readConversationTurnLeaseSources(root);
  if (sources.malformed.length) throw new Error(`CONVERSATION_TURN_LEASE_BACKFILL_INVALID: ${sources.malformed.length} malformed lease file(s).`);
  if (sources.active > 0) throw new Error(`CONVERSATION_TURN_LEASE_CUTOVER_BLOCKED_ACTIVE: ${sources.active} active filesystem lease(s) must be released before relational-primary cutover.`);
}

export interface ConversationLeaseBackfillResult {
  readonly counts: ConversationBackfillCounts & { readonly active: number; readonly fence_files: number };
  readonly quarantine: readonly ConversationBackfillQuarantineItem[];
  readonly parityOk: boolean;
}

/** Imports filesystem leases into both queryable fencing columns and the full
 * record envelope. Existing lease generations/tokens are never recomputed. */
export function backfillConversationTurnLeases(database: SqliteDatabase, options: { readonly root?: string; readonly dryRun?: boolean; readonly manageTransaction?: boolean } = {}): ConversationLeaseBackfillResult {
  const sources = readConversationTurnLeaseSources(options.root || CONVERSATION_TURN_LEASES_DIR);
  const counts = { source_records: sources.items.length + sources.malformed.length, imported: 0, skipped_existing: 0, quarantined: 0, active: sources.active, fence_files: sources.fenceFiles };
  const quarantine: ConversationBackfillQuarantineItem[] = sources.malformed.map((sourcePath) => ({ source_path: sourcePath, entity: "turn_lease", reason: "malformed_json", detail: "Lease file is not valid JSON or does not contain a valid lease record." }));
  counts.quarantined += quarantine.length;
  if (options.dryRun) return { counts, quarantine, parityOk: quarantine.length === 0 };
  const perform = () => {
    for (const source of sources.items) {
      const lease = source.lease;
      const session = database.prepare("SELECT 1 FROM sessions WHERE session_id=?").get(lease.session_id);
      if (!session) {
        counts.quarantined += 1;
        quarantine.push({ source_path: source.sourcePath, entity: "turn_lease", reason: "orphan_session", detail: `Session ${lease.session_id} was not imported.` });
        continue;
      }
      const generation = Number(lease.lease_generation || lease.fencing_token);
      const target = row(database.prepare("SELECT lease_id, session_id, lease_generation, fencing_token, status, record_json FROM conversation_turn_leases l JOIN conversation_turn_lease_records r USING (lease_id) WHERE l.lease_id=?").get(lease.lease_id));
      if (target) {
        const sameTarget = Number(target.session_id === lease.session_id) && Number(target.lease_generation) === generation && Number(target.fencing_token) === lease.fencing_token && target.status === lease.status && target.record_json === JSON.stringify(lease);
        const sameFence = target.session_id === lease.session_id &&
          Number(target.lease_generation) === generation &&
          Number(target.fencing_token) === lease.fencing_token;
        const terminalRelease = sameFence && target.status === "active" &&
          (lease.status === "released" || lease.status === "expired");
        if (terminalRelease) {
          database.prepare(`UPDATE conversation_turn_leases
            SET status=?, expires_at=?, released_at=?
            WHERE lease_id=? AND session_id=? AND lease_generation=? AND fencing_token=? AND status='active'`)
            .run(lease.status, lease.expires_at, lease.heartbeat_at, lease.lease_id, lease.session_id, generation, lease.fencing_token);
          database.prepare("UPDATE conversation_turn_lease_records SET record_json=?, updated_at=? WHERE lease_id=?")
            .run(JSON.stringify(lease), lease.heartbeat_at, lease.lease_id);
          database.prepare(`INSERT OR IGNORE INTO conversation_turn_lease_events
            (lease_event_id, lease_id, event_type, occurred_at, payload_json) VALUES (?, ?, ?, ?, ?)`)
            .run(`${lease.lease_id}:migrated:${lease.status}`, lease.lease_id, lease.status, lease.heartbeat_at,
              JSON.stringify({ fencing_token: lease.fencing_token, lease_generation: generation, source_path: source.sourcePath }));
          counts.imported += 1;
        } else if (sameTarget || (source.fenceToken !== undefined && Number(target.fencing_token) === source.fenceToken && lease.owner_id === "legacy-fence-migration")) counts.skipped_existing += 1;
        else {
          counts.quarantined += 1;
          quarantine.push({ source_path: source.sourcePath, entity: "turn_lease", reason: "target_conflict", detail: "Existing relational lease differs from the filesystem source." });
        }
        continue;
      }
      try {
        database.prepare(`INSERT INTO conversation_turn_leases(lease_id, session_id, lease_generation, fencing_token, owner_id, request_id, status, acquired_at, expires_at, released_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(lease.lease_id, lease.session_id, generation, lease.fencing_token, lease.owner_id, lease.request_id || null,
            lease.status, lease.acquired_at, lease.expires_at,
            lease.status === "released" || lease.status === "expired" ? lease.heartbeat_at : null);
        database.prepare(`INSERT INTO conversation_turn_lease_records(lease_id, record_schema_version, record_json, updated_at) VALUES (?, 1, ?, ?)`)
          .run(lease.lease_id, JSON.stringify(lease), lease.heartbeat_at);
        database.prepare(`INSERT OR IGNORE INTO conversation_turn_lease_events(lease_event_id, lease_id, event_type, occurred_at, payload_json) VALUES (?, ?, ?, ?, ?)`)
          .run(`${lease.lease_id}:migrated`, lease.lease_id, lease.status === "expired" ? "expired" : "acquired", lease.acquired_at,
            JSON.stringify({ fencing_token: lease.fencing_token, lease_generation: generation, source_path: source.sourcePath }));
        counts.imported += 1;
      } catch (error) {
        counts.quarantined += 1;
        quarantine.push({ source_path: source.sourcePath, entity: "turn_lease", reason: "write_failed", detail: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  if (options.manageTransaction === false) perform();
  else {
    database.exec("BEGIN IMMEDIATE");
    try { perform(); database.exec("COMMIT"); } catch (error) { try { database.exec("ROLLBACK"); } catch { /* preserve original */ } throw error; }
  }
  const parity = sources.items.every((source) => {
    const target = row(database.prepare("SELECT lease_generation, fencing_token, status FROM conversation_turn_leases WHERE lease_id=?").get(source.lease.lease_id));
    return target && Number(target.lease_generation) === Number(source.lease.lease_generation || source.lease.fencing_token) && Number(target.fencing_token) === source.lease.fencing_token && target.status === source.lease.status;
  });
  return { counts, quarantine, parityOk: parity && quarantine.length === 0 };
}

function row(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function hasTable(database: SqliteDatabase, table: string): boolean {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

function upsertRecordEnvelope(database: SqliteDatabase, table: string, idColumn: string, id: string, value: unknown, updatedAt?: string): void {
  if (!hasTable(database, table)) return;
  if (updatedAt) {
    database.prepare(`INSERT INTO ${table}(${idColumn}, record_schema_version, record_json, updated_at)
      VALUES (?, 1, ?, ?) ON CONFLICT(${idColumn}) DO UPDATE SET record_json=excluded.record_json, updated_at=excluded.updated_at`)
      .run(id, json(value), updatedAt);
    return;
  }
  database.prepare(`INSERT INTO ${table}(${idColumn}, record_schema_version, record_json)
    VALUES (?, 1, ?) ON CONFLICT(${idColumn}) DO UPDATE SET record_json=excluded.record_json`).run(id, json(value));
}

function string(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length >= 20 && Number.isFinite(Date.parse(value));
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  const object = row(value);
  if (!object) return value;
  return Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, stableValue(child)]));
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stableValue(value))).digest("hex");
}

function sourceKind(path: string): "session" | "message" | "action" | "event" | null {
  if (/^sessions\/[^/]+\.json$/u.test(path)) return "session";
  if (/^session-messages\/[^/]+\/[^/]+\.json$/u.test(path)) return "message";
  if (/^conversation-actions\/[^/]+\/[^/]+\.json$/u.test(path)) return "action";
  if (/^conversation-events\/[^/]+\/_cold\/[^/]+\.json$/u.test(path)) return "event";
  const hot = /^conversation-events\/[^/]+\/([^/]+)\.json$/u.exec(path);
  if (hot && !hot[1].startsWith("_")) return "event";
  return null;
}

function sourceRows(database: SqliteDatabase): readonly JsonRecordSourceRow[] {
  return database.prepare(`
    SELECT path, json_text FROM json_records
    WHERE path GLOB 'sessions/*.json'
       OR path GLOB 'session-messages/*/*.json'
       OR path GLOB 'conversation-actions/*/*.json'
       OR path GLOB 'conversation-events/*/*.json'
       OR path GLOB 'session-attachments/*/*.json'
       OR path GLOB 'session-attachments/*'
       OR path GLOB 'session-interventions/*/*.json'
       OR path GLOB 'session-interventions/*'
       OR path GLOB 'task-checkpoints/*/*/*.json'
       OR path GLOB 'task-checkpoints/*'
       OR path GLOB 'task-workspaces/*.json'
       OR path GLOB 'session-bulk-operations/*/*.json'
       OR path GLOB 'conversation-coding-workspaces/*/current.json'
       OR path GLOB 'workspace-services/*.json'
       OR path GLOB 'conversation-events/*/_cold/*.json'
    ORDER BY path ASC
  `).all().map((value) => {
    const parsed = row(value);
    return { path: String(parsed?.path || ""), json_text: String(parsed?.json_text || "") };
  });
}

function extensionKind(sourcePath: string): "attachment" | "intervention" | "checkpoint" | "task_workspace" | "bulk" | "coding" | "workspace_service" | null {
  if (/^session-attachments\/[^/]+\/[^/]+\.json$/u.test(sourcePath)) return "attachment";
  if (/^session-interventions\/[^/]+\/[^/]+\.json$/u.test(sourcePath)) return "intervention";
  if (/^task-checkpoints\/[^/]+\/[^/]+\/[^/]+\.json$/u.test(sourcePath)) return "checkpoint";
  if (/^task-workspaces\/[^/]+\.json$/u.test(sourcePath)) return "task_workspace";
  if (/^session-bulk-operations\/[^/]+\/[^/]+\.json$/u.test(sourcePath)) return "bulk";
  if (/^conversation-coding-workspaces\/[^/]+\/current\.json$/u.test(sourcePath)) return "coding";
  if (/^workspace-services\/[^/]+\.json$/u.test(sourcePath)) return "workspace_service";
  return null;
}

function isExtensionRoot(sourcePath: string): boolean {
  return /^(?:session-attachments|session-interventions|task-checkpoints|task-workspaces|session-bulk-operations|conversation-coding-workspaces|workspace-services)\//u.test(sourcePath);
}

function backfillConversationExtensions(database: SqliteDatabase, rows: readonly JsonRecordSourceRow[], dryRun: boolean, quarantine: ConversationBackfillQuarantineItem[]): ConversationBackfillCounts {
  const counts = ENTITY_ZERO();
  // Older checkpoint writers reused a version for multiple durable records.
  // The relation correctly enforces (workspace, session, version) uniqueness,
  // so assign deterministic collision-free versions while retaining the
  // original JSON envelope unchanged for audit/parity.
  const checkpointVersionById = new Map<string, number>();
  const checkpointGroups = new Map<string, Array<{ id: string; version: number; createdAt: string }>>();
  for (const source of rows) {
    if (extensionKind(source.path) !== "checkpoint") continue;
    try {
      const value = row(JSON.parse(source.json_text));
      if (!value || typeof value.checkpoint_id !== "string" || !Number.isInteger(value.version)) continue;
      const key = `${String(value.workspace_id || "default")}\u0000${String(value.session_id || "")}`;
      const group = checkpointGroups.get(key) || [];
      group.push({ id: value.checkpoint_id, version: Number(value.version), createdAt: isIsoTimestamp(value.created_at) ? value.created_at : "" });
      checkpointGroups.set(key, group);
    } catch { /* malformed rows are reported by the normal extension pass */ }
  }
  for (const group of checkpointGroups.values()) {
    group.sort((left, right) => left.version - right.version || left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
    const used = new Set<number>();
    for (const item of group) {
      let version = item.version;
      while (used.has(version)) version += 1;
      used.add(version);
      checkpointVersionById.set(item.id, version);
    }
  }
  for (const source of rows) if (extensionKind(source.path) || isExtensionRoot(source.path)) counts.source_records += 1;
  const hasSession = (sessionId: unknown) => typeof sessionId === "string" && Boolean(database.prepare("SELECT 1 FROM sessions WHERE session_id=?").get(sessionId));
  const fail = (sourcePath: string, reason: ConversationBackfillQuarantineItem["reason"], detail: string) => { counts.quarantined += 1; quarantine.push({ source_path: sourcePath, entity: "extension", reason, detail }); };
  for (const source of rows) {
    const kind = extensionKind(source.path);
    if (!kind) { if (isExtensionRoot(source.path)) fail(source.path, "invalid_record", "Unknown conversation extension path; no owning relation is registered."); continue; }
    let value: Record<string, unknown> | null = null;
    try { value = row(JSON.parse(source.json_text)); } catch { fail(source.path, "malformed_json", "Extension JSON is malformed."); continue; }
    if (!value) { fail(source.path, "invalid_record", "Extension record must be an object."); continue; }
    const sessionId = value.session_id;
    if (kind !== "bulk" && !hasSession(sessionId)) { fail(source.path, "orphan_session", "Extension record refers to a session absent from the relational target."); continue; }
    if (dryRun) { counts.imported += 1; continue; }
    try {
      const recordJson = json(value);
      if (kind === "attachment") database.prepare(`INSERT INTO session_attachments(attachment_id,session_id,name,storage_uri,mime_type,size_bytes,kind,summary,created_by,created_at,metadata_json,record_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(attachment_id) DO UPDATE SET record_json=excluded.record_json,metadata_json=excluded.metadata_json`).run(value.attachment_id, sessionId, value.name, value.storage_uri, value.mime_type || null, value.size_bytes || null, value.kind, value.summary || null, value.created_by, value.created_at, json(value.metadata || {}), recordJson);
      else if (kind === "intervention") database.prepare(`INSERT INTO session_interventions(intervention_id,session_id,run_id,node_run_id,requested_by,kind,status,content,summary,interpreted_intent,patch_preview_json,metadata_json,record_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(intervention_id) DO UPDATE SET record_json=excluded.record_json, status=excluded.status,updated_at=excluded.updated_at`).run(value.intervention_id, sessionId, value.run_id || null, value.node_run_id || null, value.requested_by, value.kind, value.status, value.content, value.summary, value.interpreted_intent, json(value.patch_preview || {}), json(value.metadata || {}), recordJson, value.created_at, value.updated_at);
      else if (kind === "checkpoint") database.prepare(`INSERT INTO task_checkpoints(checkpoint_id,workspace_id,session_id,resume_from_checkpoint_id,autonomy_mode,status,reason,version,source_user_message_id,source_assistant_message_id,resume_attempts,max_resume_attempts,auto_resume_eligible,created_at,updated_at,completed_at,payload_json,record_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(checkpoint_id) DO UPDATE SET record_json=excluded.record_json,status=excluded.status,version=excluded.version,updated_at=excluded.updated_at`).run(value.checkpoint_id, value.workspace_id, sessionId, value.resume_from_checkpoint_id || null, value.autonomy_mode, value.status, value.reason, checkpointVersionById.get(String(value.checkpoint_id)) || value.version, value.source_user_message_id, value.source_assistant_message_id || null, value.resume_attempts, value.max_resume_attempts, value.auto_resume_eligible ? 1 : 0, value.created_at, value.updated_at, value.completed_at || null, recordJson, recordJson);
      else if (kind === "task_workspace") database.prepare(`INSERT INTO task_workspaces(task_workspace_id,workspace_id,session_id,project_id,binding_id,output_relative_path,status,created_at,updated_at,archived_at,metadata_json,record_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET record_json=excluded.record_json,status=excluded.status,updated_at=excluded.updated_at`).run(value.task_workspace_id, value.workspace_id, sessionId, value.project_id, value.binding_id, value.output_relative_path, value.status, value.created_at, value.updated_at, value.archived_at || null, json(value.metadata || {}), recordJson);
      else if (kind === "bulk") {
        database.prepare(`INSERT INTO session_bulk_archive_operations(workspace_id,idempotency_key,request_digest,status,response_json,created_at,updated_at,completed_at,record_json) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,idempotency_key) DO UPDATE SET record_json=excluded.record_json,status=excluded.status,updated_at=excluded.updated_at`).run(value.workspace_id, value.idempotency_key, value.request_digest, value.status, value.response ? json(value.response) : null, value.created_at, value.updated_at, value.completed_at || null, recordJson);
        database.prepare("DELETE FROM session_bulk_archive_results WHERE workspace_id=? AND idempotency_key=?").run(value.workspace_id, value.idempotency_key);
        for (const result of Array.isArray(value.results) ? value.results : []) { const item = row(result); if (!item || !hasSession(item.session_id)) throw new Error("bulk result is malformed or references an unknown session"); database.prepare("INSERT INTO session_bulk_archive_results(workspace_id,idempotency_key,session_id,status,title,archived_at,archived_by,updated_at,code,message,result_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(value.workspace_id, value.idempotency_key, item.session_id, item.status, item.title || null, item.archived_at || null, item.archived_by || null, item.updated_at || null, item.code || null, item.message || null, json(item)); }
      } else if (kind === "coding") {
        database.prepare(`INSERT INTO conversation_coding_transactions(transaction_id,workspace_id,session_id,workspace_binding_id,source_root,sandbox_root,status,change_set_id,operation_ledger_overflow_json,idempotency_index_json,path_claims_json,created_at,updated_at,closed_at,record_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET record_json=excluded.record_json,status=excluded.status,updated_at=excluded.updated_at`).run(value.transaction_id, value.workspace_id, sessionId, value.workspace_binding_id, value.source_root, value.sandbox_root, value.status, value.change_set_id || null, json(value.operation_ledger_overflow || {}), json(value.idempotency_index || {}), json(value.path_claims || {}), value.created_at, value.updated_at, value.closed_at || null, recordJson);
        database.prepare("DELETE FROM conversation_coding_operation_ledger WHERE transaction_id=?").run(value.transaction_id);
        for (const entry of Array.isArray(value.operation_ledger) ? value.operation_ledger : []) { const item = row(entry); if (!item) throw new Error("coding ledger entry is malformed"); database.prepare("INSERT INTO conversation_coding_operation_ledger(transaction_id,idempotency_key,kind,status,summary,result_json,created_at) VALUES(?,?,?,?,?,?,?)").run(value.transaction_id, item.idempotency_key, item.kind, item.status, item.summary, json(item.result || {}), item.created_at); }
      } else database.prepare(`INSERT INTO workspace_services(service_id,session_id,workspace_id,workspace_binding_id,container_name,command,args_json,cwd,env_json,host_port,container_port,allowed_origin,preview_session_id,status,last_heartbeat_at,created_at,updated_at,stopped_at,record_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(service_id) DO UPDATE SET record_json=excluded.record_json,status=excluded.status,updated_at=excluded.updated_at`).run(value.service_id, sessionId, value.workspace_id, value.workspace_binding_id, value.container_name, value.command, json(value.args || []), value.cwd, json(value.env || {}), value.host_port, value.container_port, value.allowed_origin, value.preview_session_id || null, value.status, value.last_heartbeat_at || null, value.created_at, value.updated_at, value.stopped_at || null, recordJson);
      counts.imported += 1;
    } catch (error) { fail(source.path, "write_failed", error instanceof Error ? error.message : String(error)); }
  }
  return counts;
}

function parseSourceRows(rows: readonly JsonRecordSourceRow[], counts: Record<"sessions" | "messages" | "actions" | "events", MutableCounts>, quarantine: ConversationBackfillQuarantineItem[]): ParsedRecord[] {
  const parsed: ParsedRecord[] = [];
  const countKey = (entity: ParsedRecord["entity"]): "sessions" | "messages" | "actions" | "events" => `${entity}s` as "sessions" | "messages" | "actions" | "events";
  const add = (sourcePath: string, entity: ParsedRecord["entity"], value: unknown) => {
    counts[countKey(entity)].source_records += 1;
    const object = row(value);
    if (!object) {
      counts[countKey(entity)].quarantined += 1;
      quarantine.push({ source_path: sourcePath, entity, reason: "invalid_record", detail: "Expected a JSON object." });
      return;
    }
    parsed.push({ sourcePath, entity, value: object });
  };
  for (const source of rows) {
    const kind = sourceKind(source.path);
    if (!kind) continue;
    let value: unknown;
    try { value = JSON.parse(source.json_text) as unknown; } catch {
      const count = kind === "session" ? counts.sessions : kind === "message" ? counts.messages : kind === "action" ? counts.actions : counts.events;
      count.source_records += 1;
      count.quarantined += 1;
      quarantine.push({ source_path: source.path, entity: kind, reason: "malformed_json", detail: "json_records.json_text is not valid JSON." });
      continue;
    }
    // Compacted event segments preserve the authoritative historical events in `events`.
    if (kind === "event" && source.path.includes("/_cold/")) {
      const segment = row(value);
      const events = Array.isArray(segment?.events) ? segment.events : null;
      if (!events) {
        counts.events.source_records += 1;
        counts.events.quarantined += 1;
        quarantine.push({ source_path: source.path, entity: "event", reason: "invalid_record", detail: "Cold event segment does not contain an events array." });
        continue;
      }
      for (let index = 0; index < events.length; index += 1) add(`${source.path}#events[${index}]`, "event", events[index]);
      continue;
    }
    // Cursor, tier state, and idempotency index files are intentionally excluded by their shapes.
    add(source.path, kind, value);
  }
  return parsed;
}

function mapSession(record: ParsedRecord): MappedSession | null {
  const sessionId = string(record.value.session_id);
  const status = string(record.value.status);
  const createdAt = record.value.created_at;
  const updatedAt = record.value.updated_at;
  if (!sessionId || !status || !isIsoTimestamp(createdAt) || !isIsoTimestamp(updatedAt)) return null;
  const metadata = row(record.value.metadata) || {};
  const route = row(metadata.task_execution_route);
  const executionPreference = route?.mode === "direct" || route?.mode === "workflow" || route?.mode === "template" ? route.mode : "auto";
  return {
    ...record, entity: "session", sessionId, workspaceId: string(record.value.workspace_id) || "default", status,
    createdAt, updatedAt, executionPreference,
    parentSessionId: nullableString(record.value.parent_session_id), rootSessionId: nullableString(record.value.root_session_id),
  };
}

function mapMessage(record: ParsedRecord): MappedMessage | null {
  const sessionId = string(record.value.session_id);
  const messageId = string(record.value.message_id);
  const createdAt = record.value.created_at;
  if (!sessionId || !messageId || !isIsoTimestamp(createdAt) || !string(record.value.role) || !row(record.value.content)) return null;
  return { ...record, entity: "message", sessionId, messageId, createdAt };
}

function mapAction(record: ParsedRecord): MappedAction | null {
  const sessionId = string(record.value.session_id);
  const actionId = string(record.value.action_id);
  const actionKind = string(record.value.tool_name);
  const status = string(record.value.status);
  const argumentsDigest = string(record.value.arguments_digest);
  const argumentsValue = row(record.value.arguments);
  const createdAt = record.value.created_at;
  const completedAt = record.value.completed_at;
  if (!sessionId || !actionId || !actionKind || !status || !argumentsDigest || !HEX_SHA256.test(argumentsDigest) || !argumentsValue || !isIsoTimestamp(createdAt) || (completedAt !== null && completedAt !== undefined && !isIsoTimestamp(completedAt))) return null;
  return { ...record, entity: "action", sessionId, actionId, actionKind, status, argumentsDigest, arguments: argumentsValue,
    createdAt, terminalAt: isIsoTimestamp(completedAt) ? completedAt : null, idempotencyKey: nullableString(record.value.idempotency_key) };
}

function mapEvent(record: ParsedRecord): MappedEvent | null {
  const sessionId = string(record.value.session_id);
  const eventId = string(record.value.event_id);
  const sequence = record.value.sequence;
  const eventType = string(record.value.type);
  const payload = row(record.value.payload);
  const createdAt = record.value.created_at;
  if (!sessionId || !eventId || !Number.isInteger(sequence) || Number(sequence) < 1 || !eventType || !payload || !isIsoTimestamp(createdAt)) return null;
  return { ...record, entity: "event", sessionId, eventId, sequence: Number(sequence), eventType, payload,
    actionId: nullableString(payload.action_id), idempotencyKey: nullableString(record.value.idempotency_key), createdAt };
}

function existing(database: SqliteDatabase, table: string, idColumn: string, id: string): Record<string, unknown> | null {
  return row(database.prepare(`SELECT * FROM ${table} WHERE ${idColumn} = ?`).get(id));
}

function same(record: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  return Object.entries(expected).every(([key, value]) => record[key] === value);
}

function reportConflict(quarantine: ConversationBackfillQuarantineItem[], counts: MutableCounts, sourcePath: string, entity: ConversationBackfillQuarantineItem["entity"], detail: string): void {
  counts.quarantined += 1;
  quarantine.push({ source_path: sourcePath, entity, reason: "target_conflict", detail });
}

function sourceIdSet(records: readonly ParsedRecord[], entity: ParsedRecord["entity"]): Set<string> {
  const key = entity === "session" ? "session_id" : entity === "message" ? "message_id" : entity === "action" ? "action_id" : "event_id";
  return new Set(records.filter((item) => item.entity === entity).map((item) => string(item.value[key])).filter((value): value is string => Boolean(value)));
}

function runTransaction<T>(database: SqliteDatabase, operation: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec("PRAGMA defer_foreign_keys = ON");
    const result = operation();
    try {
      database.exec("COMMIT");
    } catch (error) {
      // Deferred constraints otherwise surface as an opaque `constraint
      // failed` at commit time. Include the concrete table/row violations in
      // the migration error so an operator can quarantine the offending
      // source record instead of guessing which relation was incomplete.
      let violations: unknown[] = [];
      try { violations = database.prepare("PRAGMA foreign_key_check").all().slice(0, 50); } catch { /* retain original commit error */ }
      const detail = violations.length ? `; foreign_key_check=${JSON.stringify(violations)}` : "";
      throw new Error(`Conversation backfill commit failed${detail}`, { cause: error });
    }
    return result;
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch { /* retain the original failure */ }
    throw error;
  }
}

/**
 * Backfills the existing SQLite `json_records` Conversation domain into the
 * Phase-2 relation tables.  It is deliberately idempotent and never writes the
 * compatibility records, so JSON remains the authoritative source in shadow
 * mode.  Per-item audit tables are not created here: their owning core migration
 * has not yet been registered, therefore the explicit returned report is safer.
 */
export function backfillConversationDomain(database: SqliteDatabase, options: { readonly dryRun?: boolean; readonly rows?: readonly JsonRecordSourceRow[]; readonly turnLeaseDirectory?: string; readonly materializeOrphanSessions?: boolean } = {}): ConversationBackfillReport {
  const repository = createConversationRelationalRepository(database);
  const rows = options.rows || sourceRows(database);
  const counts = { sessions: ENTITY_ZERO(), messages: ENTITY_ZERO(), actions: ENTITY_ZERO(), events: ENTITY_ZERO() };
  const quarantine: ConversationBackfillQuarantineItem[] = [];
  const extensions = ENTITY_ZERO();
  const parsed = parseSourceRows(rows, counts, quarantine);
  const knownSessionIds = sourceIdSet(parsed, "session");
  const sessionCandidates = parsed.filter((item) => item.entity === "session");
  const messageCandidates = parsed.filter((item) => item.entity === "message");
  const actionCandidates = parsed.filter((item) => item.entity === "action");
  const eventCandidates = parsed.filter((item) => item.entity === "event");
  const mappedSessions = sessionCandidates.map(mapSession);
  const mappedMessages = messageCandidates.map(mapMessage);
  const mappedActions = actionCandidates.map(mapAction);
  const mappedEvents = eventCandidates.map(mapEvent);
  const leaseRootPath = options.turnLeaseDirectory;
  const leaseSources = leaseRootPath ? readConversationTurnLeaseSources(leaseRootPath) : { items: [], malformed: [], active: 0, fenceFiles: 0 };
  const orphanSessionCandidates = new Map<string, { workspaceId: string; createdAt: string | null; updatedAt: string | null; sourcePaths: string[] }>();
  const addOrphanCandidate = (value: Record<string, unknown>, sourcePath: string, fallbackCreatedAt?: string, fallbackUpdatedAt?: string): void => {
    const sessionId = string(value.session_id);
    if (!sessionId || knownSessionIds.has(sessionId)) return;
    const workspaceId = string(value.workspace_id) || "default";
    const createdAt = isIsoTimestamp(value.created_at) ? value.created_at : fallbackCreatedAt || null;
    const updatedAt = isIsoTimestamp(value.updated_at) ? value.updated_at : fallbackUpdatedAt || createdAt;
    const current = orphanSessionCandidates.get(sessionId);
    if (!current) {
      orphanSessionCandidates.set(sessionId, { workspaceId, createdAt, updatedAt, sourcePaths: [sourcePath] });
      return;
    }
    if (createdAt && (!current.createdAt || createdAt < current.createdAt)) current.createdAt = createdAt;
    if (updatedAt && (!current.updatedAt || updatedAt > current.updatedAt)) current.updatedAt = updatedAt;
    if (current.sourcePaths.length < 8 && !current.sourcePaths.includes(sourcePath)) current.sourcePaths.push(sourcePath);
  };
  for (const item of [...mappedMessages, ...mappedActions, ...mappedEvents]) if (item) addOrphanCandidate(item.value, item.sourcePath);
  if (options.materializeOrphanSessions) {
    for (const source of rows) {
      if (!extensionKind(source.path)) continue;
      try {
        const value = row(JSON.parse(source.json_text));
        if (value) {
          addOrphanCandidate(value, source.path);
          if (Array.isArray(value.results)) for (const result of value.results) {
            const item = row(result);
            if (item) addOrphanCandidate(item, `${source.path}#results`);
          }
        }
      } catch { /* malformed extension is quarantined below */ }
    }
    for (const source of leaseSources.items) addOrphanCandidate(source.lease as unknown as Record<string, unknown>, source.sourcePath, source.lease.acquired_at, source.lease.heartbeat_at);
  }
  const materializeOrphanSessions = options.materializeOrphanSessions === true && !options.dryRun;
  const allowOrphanSessions = options.materializeOrphanSessions === true;
  if (materializeOrphanSessions) {
    const syntheticNow = new Date().toISOString();
    for (const candidate of orphanSessionCandidates.values()) {
      candidate.createdAt ||= candidate.updatedAt || syntheticNow;
      candidate.updatedAt ||= candidate.createdAt || syntheticNow;
    }
  }
  // Only point events at actions that actually made it into the relational
  // table.  The source id set includes malformed/conflicting action records;
  // using it directly can defer an FK violation until transaction COMMIT and
  // make the entire conversation migration fail.  Existing relational rows
  // are also valid targets for an idempotent rerun.
  const importedActionIds = new Set<string>();
  const usedActionIdempotency = new Set<string>();
  const sessionExists = (sessionId: string) => knownSessionIds.has(sessionId) || (allowOrphanSessions && orphanSessionCandidates.has(sessionId)) || Boolean(existing(database, "sessions", "session_id", sessionId));
  const importOne = <T extends ParsedRecord | null>(mapped: T, entity: "session" | "message" | "action" | "event", operation: (value: NonNullable<T>) => void): void => {
    const bucket = entity === "session" ? counts.sessions : entity === "message" ? counts.messages : entity === "action" ? counts.actions : counts.events;
    if (!mapped) return; // The caller writes a specific malformed entry below.
    try { operation(mapped as NonNullable<T>); } catch (error) {
      bucket.quarantined += 1;
      quarantine.push({ source_path: mapped.sourcePath, entity, reason: "write_failed", detail: error instanceof Error ? error.message : String(error) });
    }
  };

  const perform = () => {
    if (materializeOrphanSessions) {
      for (const [sessionId, candidate] of [...orphanSessionCandidates.entries()].sort(([left], [right]) => left.localeCompare(right))) {
        if (existing(database, "sessions", "session_id", sessionId)) continue;
        const envelope = createLegacyOrphanSessionEnvelope({
          sessionId,
          workspaceId: candidate.workspaceId,
          createdAt: candidate.createdAt!,
          updatedAt: candidate.updatedAt!,
          sourcePaths: candidate.sourcePaths,
        });
        repository.createSession({
          sessionId,
          workspaceId: candidate.workspaceId,
          parentSessionId: null,
          rootSessionId: null,
          status: envelope.status,
          executionPreference: "auto",
          metadataJson: json(envelope),
          createdAt: candidate.createdAt!,
          updatedAt: candidate.updatedAt!,
        });
        counts.sessions.imported += 1;
      }
    }
    for (const item of mappedSessions) {
      if (!item) continue;
      const bucket = counts.sessions;
      const target = existing(database, "sessions", "session_id", item.sessionId);
      const expected = { workspace_id: item.workspaceId, status: item.status, execution_preference: item.executionPreference, created_at: item.createdAt, updated_at: item.updatedAt, metadata_json: json(item.value) };
      if (target) {
        if (same(target, expected)) bucket.skipped_existing += 1;
        else reportConflict(quarantine, bucket, item.sourcePath, "session", "Existing relational session differs from JSON source.");
        continue;
      }
      if ((item.parentSessionId && !sessionExists(item.parentSessionId)) || (item.rootSessionId && item.rootSessionId !== item.sessionId && !sessionExists(item.rootSessionId))) {
        bucket.quarantined += 1;
        quarantine.push({ source_path: item.sourcePath, entity: "session", reason: "orphan_session", detail: "Parent or root session is absent from the source and relational target." });
        continue;
      }
      importOne(item, "session", (session) => {
        repository.createSession({ sessionId: session.sessionId, workspaceId: session.workspaceId, parentSessionId: session.parentSessionId, rootSessionId: session.rootSessionId,
          status: session.status, executionPreference: session.executionPreference, metadataJson: json(session.value), createdAt: session.createdAt, updatedAt: session.updatedAt });
        bucket.imported += 1;
      });
    }

    // The legacy Message record has no sequence. Reproduce its current ordering
    // (created_at, message_id) and make the derived sequence deterministic.
    const messageGroups = new Map<string, MappedMessage[]>();
    for (const item of mappedMessages) {
      if (!item) continue;
      const group = messageGroups.get(item.sessionId) || [];
      group.push(item); messageGroups.set(item.sessionId, group);
    }
    for (const [sessionId, messages] of messageGroups) {
      messages.sort((left, right) => left.createdAt === right.createdAt ? left.messageId.localeCompare(right.messageId) : left.createdAt.localeCompare(right.createdAt));
      for (const [index, message] of messages.entries()) {
        const bucket = counts.messages;
        if (!sessionExists(sessionId)) {
          bucket.quarantined += 1;
          quarantine.push({ source_path: message.sourcePath, entity: "message", reason: "orphan_session", detail: `Session ${sessionId} was not imported.` });
          continue;
        }
        const sequence = index + 1;
        const target = existing(database, "session_messages", "message_id", message.messageId);
        const content = json(message.value.content);
        const expected = { session_id: sessionId, sequence, role: String(message.value.role), content, created_at: message.createdAt, metadata_json: json(message.value) };
        if (target) {
          if (same(target, expected)) bucket.skipped_existing += 1;
          else reportConflict(quarantine, bucket, message.sourcePath, "message", "Existing relational message differs from JSON source or derived sequence.");
          continue;
        }
        importOne(message, "message", (value) => {
          repository.appendMessage({ messageId: value.messageId, sessionId, sequence, role: String(value.value.role), content,
            metadataJson: json(value.value), createdAt: value.createdAt });
          bucket.imported += 1;
        });
      }
    }

    for (const item of mappedActions) {
      if (!item) continue;
      const bucket = counts.actions;
      if (!sessionExists(item.sessionId)) {
        bucket.quarantined += 1;
        quarantine.push({ source_path: item.sourcePath, entity: "action", reason: "orphan_session", detail: `Session ${item.sessionId} was not imported.` });
        continue;
      }
      const target = existing(database, "conversation_actions", "action_id", item.actionId);
      const expected = { session_id: item.sessionId, action_kind: item.actionKind, status: item.status, arguments_digest: item.argumentsDigest,
        arguments_json: json(item.arguments), created_at: item.createdAt, terminal_at: item.terminalAt };
      if (target) {
        if (same(target, expected)) {
          upsertRecordEnvelope(database, "conversation_action_records", "action_id", item.actionId, item.value, String(item.value.updated_at || item.createdAt));
          importedActionIds.add(item.actionId);
          bucket.skipped_existing += 1;
        }
        else reportConflict(quarantine, bucket, item.sourcePath, "action", "Existing relational action differs from JSON source.");
        continue;
      }
      importOne(item, "action", (value) => {
        const idempotencyScope = value.idempotencyKey ? `${value.sessionId}\u0000${value.actionKind}\u0000${value.idempotencyKey}` : null;
        // A small number of legacy records reused a retry key for distinct
        // action IDs. Keep every action and its original envelope, but only
        // retain the key on the first deterministic winner; NULL is allowed
        // by the relation for historical non-idempotent rows.
        const relationalIdempotencyKey = idempotencyScope && !usedActionIdempotency.has(idempotencyScope) ? value.idempotencyKey : null;
        if (idempotencyScope) usedActionIdempotency.add(idempotencyScope);
        repository.appendAction({ actionId: value.actionId, sessionId: value.sessionId, actionKind: value.actionKind, status: value.status,
          argumentsDigest: value.argumentsDigest, argumentsJson: json(value.arguments), resultDigest: value.value.result === null || value.value.result === undefined ? null : digest(value.value.result),
          resultJson: value.value.result === null || value.value.result === undefined ? null : json(value.value.result), idempotencyKey: relationalIdempotencyKey,
          createdAt: value.createdAt, terminalAt: value.terminalAt });
        upsertRecordEnvelope(database, "conversation_action_records", "action_id", value.actionId, value.value, String(value.value.updated_at || value.createdAt));
        importedActionIds.add(value.actionId);
        bucket.imported += 1;
      });
    }

    for (const item of mappedEvents) {
      if (!item) continue;
      const bucket = counts.events;
      if (!sessionExists(item.sessionId)) {
        bucket.quarantined += 1;
        quarantine.push({ source_path: item.sourcePath, entity: "event", reason: "orphan_session", detail: `Session ${item.sessionId} was not imported.` });
        continue;
      }
      const actionId = item.actionId && (importedActionIds.has(item.actionId) || Boolean(existing(database, "conversation_actions", "action_id", item.actionId))) ? item.actionId : null;
      const target = existing(database, "conversation_events", "event_id", item.eventId);
      const expected = { session_id: item.sessionId, sequence: item.sequence, event_type: item.eventType, payload_json: json(item.payload), action_id: actionId, created_at: item.createdAt };
      if (target) {
        if (same(target, expected)) {
          upsertRecordEnvelope(database, "conversation_event_records", "event_id", item.eventId, item.value);
          bucket.skipped_existing += 1;
        }
        else reportConflict(quarantine, bucket, item.sourcePath, "event", "Existing relational event differs from JSON source.");
        continue;
      }
      importOne(item, "event", (value) => {
        repository.appendEvent({ eventId: value.eventId, sessionId: value.sessionId, sequence: value.sequence, eventType: value.eventType,
          payloadJson: json(value.payload), actionId, idempotencyKey: value.idempotencyKey, createdAt: value.createdAt });
        upsertRecordEnvelope(database, "conversation_event_records", "event_id", value.eventId, value.value);
        bucket.imported += 1;
      });
    }
  };

  // Mappers intentionally quarantine malformed records without causing a full
  // session to vanish. Count them after parsing so reports are audit-friendly.
  for (const [candidates, records, entity, bucket] of [[sessionCandidates, mappedSessions, "session", counts.sessions], [messageCandidates, mappedMessages, "message", counts.messages], [actionCandidates, mappedActions, "action", counts.actions], [eventCandidates, mappedEvents, "event", counts.events]] as const) {
    for (const [index, item] of records.entries()) if (!item) {
      bucket.quarantined += 1;
      quarantine.push({ source_path: candidates[index]!.sourcePath, entity, reason: "invalid_record", detail: "Required current store fields are missing or invalid." });
    }
  }

  // Filesystem leases are outside sqlite `json_records`; callers performing a
  // real cutover pass the exact profile directory explicitly. Unit/backfill
  // callers that supply only KV rows must not accidentally scan this process'
  // unrelated production data root.
  if ((leaseSources.items.length || leaseSources.malformed.length) && !hasTable(database, "conversation_turn_lease_records")) {
    throw new Error("CONVERSATION_TURN_LEASE_BACKFILL_SCHEMA_MISSING: conversation:0007 must be applied before importing turn leases.");
  }
  let leaseResult: ConversationLeaseBackfillResult = {
    counts: { source_records: 0, imported: 0, skipped_existing: 0, quarantined: 0, active: 0, fence_files: 0 },
    quarantine: [], parityOk: true,
  };
  const runAll = () => {
    if (!options.dryRun) {
      // The base conversation records and lease rows share one migration
      // transaction so a failed lease import cannot advance the cutover.
      perform();
      Object.assign(extensions, backfillConversationExtensions(database, rows, false, quarantine));
      leaseResult = leaseRootPath
        ? backfillConversationTurnLeases(database, { root: leaseRootPath, manageTransaction: false })
        : leaseResult;
    }
  };
  if (options.dryRun) {
    Object.assign(extensions, backfillConversationExtensions(database, rows, true, quarantine));
    leaseResult = leaseRootPath
      ? backfillConversationTurnLeases(database, { root: leaseRootPath, dryRun: true })
      : leaseResult;
  } else runTransaction(database, runAll);
  const parity = checkConversationDomainParity(database, { rows });
  const leaseQuarantine = [...leaseResult.quarantine];
  return {
    schema_version: 1, domain: "conversation", dry_run: options.dryRun === true,
    audit_persistence: { kind: "report_only", reason: "data_migration_items is not yet registered by the SQLite core migration." },
    source_rows_seen: rows.length + leaseResult.counts.source_records, sessions: { ...counts.sessions }, messages: { ...counts.messages }, actions: { ...counts.actions }, events: { ...counts.events }, extensions: { ...extensions },
    turn_leases: leaseResult.counts,
    quarantine: [...quarantine, ...leaseQuarantine], parity: { ...parity, ok: parity.ok && leaseResult.parityOk },
  };
}

/** Read-only parity checker; it makes no JSON fallback or repair writes. */
export function checkConversationDomainParity(database: SqliteDatabase, options: { readonly rows?: readonly JsonRecordSourceRow[] } = {}): ConversationParityReport {
  const rows = options.rows || sourceRows(database);
  const counts = { sessions: ENTITY_ZERO(), messages: ENTITY_ZERO(), actions: ENTITY_ZERO(), events: ENTITY_ZERO() };
  const ignored: ConversationBackfillQuarantineItem[] = [];
  const parsed = parseSourceRows(rows, counts, ignored);
  const mismatches: ConversationParityMismatch[] = [];
  const sessionRecords = parsed.filter((value) => value.entity === "session").map(mapSession).filter((value): value is MappedSession => Boolean(value));
  const messageRecords = parsed.filter((value) => value.entity === "message").map(mapMessage).filter((value): value is MappedMessage => Boolean(value));
  const actionRecords = parsed.filter((value) => value.entity === "action").map(mapAction).filter((value): value is MappedAction => Boolean(value));
  const eventRecords = parsed.filter((value) => value.entity === "event").map(mapEvent).filter((value): value is MappedEvent => Boolean(value));
  const messageGroups = new Map<string, MappedMessage[]>();
  for (const message of messageRecords) {
    const group = messageGroups.get(message.sessionId) || [];
    group.push(message);
    messageGroups.set(message.sessionId, group);
  }
  const expectedMessageSequence = new Map<string, number>();
  for (const [, group] of messageGroups) {
    group.sort((left, right) => left.createdAt === right.createdAt ? left.messageId.localeCompare(right.messageId) : left.createdAt.localeCompare(right.createdAt));
    group.forEach((message, index) => expectedMessageSequence.set(message.messageId, index + 1));
  }
  const check = (entity: ConversationParityMismatch["entity"], sourcePath: string, target: Record<string, unknown> | null, expected: Record<string, unknown>) => {
    if (!target) mismatches.push({ entity, source_path: sourcePath, reason: "Missing relational row." });
    else if (!same(target, expected)) mismatches.push({ entity, source_path: sourcePath, reason: "Relational row differs from preserved source fields." });
  };
  for (const item of sessionRecords) check("session", item.sourcePath, existing(database, "sessions", "session_id", item.sessionId), { workspace_id: item.workspaceId, status: item.status, execution_preference: item.executionPreference, created_at: item.createdAt, updated_at: item.updatedAt, metadata_json: json(item.value) });
  for (const item of messageRecords) check("message", item.sourcePath, existing(database, "session_messages", "message_id", item.messageId), { session_id: item.sessionId, sequence: expectedMessageSequence.get(item.messageId), role: String(item.value.role), content: json(item.value.content), created_at: item.createdAt, metadata_json: json(item.value) });
  for (const item of actionRecords) check("action", item.sourcePath, existing(database, "conversation_actions", "action_id", item.actionId), { session_id: item.sessionId, action_kind: item.actionKind, status: item.status, arguments_digest: item.argumentsDigest, arguments_json: json(item.arguments), created_at: item.createdAt, terminal_at: item.terminalAt });
  for (const item of eventRecords) check("event", item.sourcePath, existing(database, "conversation_events", "event_id", item.eventId), { session_id: item.sessionId, sequence: item.sequence, event_type: item.eventType, payload_json: json(item.payload), created_at: item.createdAt });
  const extensionTarget = (kind: NonNullable<ReturnType<typeof extensionKind>>, value: Record<string, unknown>): { table: string; key: string; id: unknown } => {
    if (kind === "attachment") return { table: "session_attachments", key: "attachment_id", id: value.attachment_id };
    if (kind === "intervention") return { table: "session_interventions", key: "intervention_id", id: value.intervention_id };
    if (kind === "checkpoint") return { table: "task_checkpoints", key: "checkpoint_id", id: value.checkpoint_id };
    if (kind === "task_workspace") return { table: "task_workspaces", key: "session_id", id: value.session_id };
    if (kind === "bulk") return { table: "session_bulk_archive_operations", key: "idempotency_key", id: value.idempotency_key };
    if (kind === "coding") return { table: "conversation_coding_transactions", key: "session_id", id: value.session_id };
    return { table: "workspace_services", key: "service_id", id: value.service_id };
  };
  for (const source of rows) {
    const kind = extensionKind(source.path);
    if (!kind) continue;
    let value: Record<string, unknown> | null = null;
    try { value = row(JSON.parse(source.json_text)); } catch { mismatches.push({ entity: "extension", source_path: source.path, reason: "Extension source JSON is malformed." }); continue; }
    if (!value) { mismatches.push({ entity: "extension", source_path: source.path, reason: "Extension source is not an object." }); continue; }
    const target = extensionTarget(kind, value);
    if (!hasTable(database, target.table)) { mismatches.push({ entity: "extension", source_path: source.path, reason: `Missing extension table ${target.table}.` }); continue; }
    const rowValue = row(database.prepare(`SELECT record_json FROM ${target.table} WHERE ${target.key}=?`).get(target.id));
    if (!rowValue || rowValue.record_json !== json(value)) mismatches.push({ entity: "extension", source_path: source.path, reason: "Relational extension row differs from JSON source." });
  }
  if (hasTable(database, "conversation_action_records")) {
    for (const item of actionRecords) check("action", item.sourcePath, existing(database, "conversation_action_records", "action_id", item.actionId), { record_json: json(item.value) });
  }
  if (hasTable(database, "conversation_event_records")) {
    for (const item of eventRecords) check("event", item.sourcePath, existing(database, "conversation_event_records", "event_id", item.eventId), { record_json: json(item.value) });
  }
  const scalar = (table: string): number => Number((database.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count?: unknown })?.count || 0);
  return {
    ok: mismatches.length === 0 && ignored.length === 0,
    source: { sessions: sessionRecords.length, messages: messageRecords.length, actions: actionRecords.length, events: eventRecords.length },
    relational: { sessions: scalar("sessions"), messages: scalar("session_messages"), actions: scalar("conversation_actions"), events: scalar("conversation_events") },
    mismatches,
  };
}
