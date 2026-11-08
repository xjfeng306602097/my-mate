import fs from "node:fs";
import path from "node:path";

import type { SecurityAuditEvent } from "@my-mate/shared-types/identity";
import { DATA_DIR } from "../../config.js";
import { openRelationalDatabase, type RelationalDatabase } from "../../db/sqlite-database.js";
import { getJsonStorageBackendKind } from "../../storage-backend.js";
import type { ArtifactRecord, ApprovalRecord, BrowserPreviewSessionRecord } from "../../types.js";
import type { NotificationRecord } from "../../notification-store.js";
import type { RuntimeWorkspaceChangeSet, WorkspaceChange } from "../../runtime/workspace-change-set.js";
import type { UserScheduleRecord, UserScheduleRunRecord } from "../../user-schedule-store.js";

type Row = Record<string, unknown>;
const PRIMARY_PHASES = new Set(["relational_primary", "relational_only", "compatibility_removed"]);

function databasePath(): string {
  return path.resolve(process.env.MY_MATE_SQLITE_PATH || path.join(DATA_DIR, "_storage", "control-plane.sqlite3"));
}

function row(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || !value) return fallback;
  try { return JSON.parse(value) as T; } catch { throw new Error("ARTIFACT_GOVERNANCE_RELATIONAL_JSON_INVALID"); }
}

function assertReady(database: RelationalDatabase): boolean {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='domain_cutovers'").get()) return false;
  const cutover = row(database.prepare("SELECT phase,primary_source FROM domain_cutovers WHERE domain='artifact-governance'").get());
  if (!cutover || !PRIMARY_PHASES.has(String(cutover.phase))) return false;
  if (cutover.primary_source !== "relational") throw new Error("ARTIFACT_GOVERNANCE_RELATIONAL_CUTOVER_INCOMPLETE");
  for (const table of [
    "relational_artifacts", "relational_change_sets", "relational_change_set_files", "relational_approvals",
    "relational_audit_events", "relational_schedules", "relational_schedule_runs", "relational_notifications",
    "relational_browser_previews", "relational_human_inputs", "relational_governance_policies", "relational_governance_changes",
    "relational_evaluations", "relational_evidence_snapshots", "relational_scorecards", "relational_replays", "relational_replay_plans",
    "relational_execution_replays", "relational_supervision_alerts", "relational_autopilot_controllers", "relational_mission_materializer_events",
    "relational_mission_materializer_checkpoints", "relational_mission_materializer_projections", "relational_orchestration_facts",
    "relational_runtime_compensations", "relational_compatibility_telemetry", "relational_notification_projection_cursors", "schema_migrations", "data_migration_runs",
  ]) {
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
      throw new Error(`ARTIFACT_GOVERNANCE_RELATIONAL_CUTOVER_INCOMPLETE:${table}`);
    }
  }
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE migration_id='artifact:0013'").get()) {
    throw new Error("ARTIFACT_GOVERNANCE_RELATIONAL_CUTOVER_INCOMPLETE:artifact:0013");
  }
  if (!database.prepare("SELECT 1 FROM data_migration_runs WHERE domain='artifact-governance' AND operation='backfill' AND status='completed' LIMIT 1").get()) {
    throw new Error("ARTIFACT_GOVERNANCE_RELATIONAL_CUTOVER_INCOMPLETE:backfill");
  }
  return true;
}

export function withArtifactGovernanceRelationalPrimary<T>(operation: (database: RelationalDatabase) => T): T | undefined {
  if (getJsonStorageBackendKind() !== "sqlite") return undefined;
  const target = databasePath();
  if (!fs.existsSync(target)) return undefined;
  const database = openRelationalDatabase(target);
  try { return assertReady(database) ? operation(database) : undefined; } finally { database.close(); }
}

export function isArtifactGovernanceRelationalPrimaryAdapterActive(input: { readonly database: RelationalDatabase }): boolean {
  if (getJsonStorageBackendKind() !== "sqlite") return false;
  return [
    "relational_artifacts", "relational_change_sets", "relational_change_set_files", "relational_approvals",
    "relational_audit_events", "relational_schedules", "relational_schedule_runs", "relational_notifications",
    "relational_browser_previews", "relational_human_inputs", "relational_governance_policies", "relational_governance_changes",
    "relational_evaluations", "relational_evidence_snapshots", "relational_scorecards", "relational_replays", "relational_replay_plans",
    "relational_execution_replays", "relational_supervision_alerts", "relational_autopilot_controllers", "relational_mission_materializer_events",
    "relational_mission_materializer_checkpoints", "relational_mission_materializer_projections", "relational_orchestration_facts",
    "relational_runtime_compensations", "relational_compatibility_telemetry", "relational_notification_projection_cursors", "domain_cutovers", "schema_migrations",
  ].every((table) => Boolean(input.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)));
}

function readArtifact(value: unknown): ArtifactRecord {
  const source = row(value); if (!source) throw new Error("ARTIFACT_RELATIONAL_ROW_INVALID");
  return {
    artifact_id: String(source.artifact_id), run_id: String(source.run_id), node_run_id: source.node_run_id == null ? null : String(source.node_run_id),
    type: String(source.type), name: String(source.name), storage_uri: String(source.storage_uri), mime_type: String(source.mime_type),
    size_bytes: Number(source.size_bytes), publication_status: source.publication_status as ArtifactRecord["publication_status"],
    published_relative_path: source.published_relative_path == null ? null : String(source.published_relative_path),
    publication_error: source.publication_error == null ? null : String(source.publication_error), created_at: String(source.created_at),
  };
}

export function writePrimaryArtifact(record: ArtifactRecord): boolean {
  return withArtifactGovernanceRelationalPrimary((database) => {
    database.prepare(`INSERT INTO relational_artifacts(artifact_id,run_id,node_run_id,type,name,storage_uri,mime_type,size_bytes,publication_status,published_relative_path,publication_error,created_at,metadata_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(artifact_id) DO UPDATE SET run_id=excluded.run_id,node_run_id=excluded.node_run_id,type=excluded.type,name=excluded.name,storage_uri=excluded.storage_uri,mime_type=excluded.mime_type,size_bytes=excluded.size_bytes,publication_status=excluded.publication_status,published_relative_path=excluded.published_relative_path,publication_error=excluded.publication_error,created_at=excluded.created_at`)
      .run(record.artifact_id, record.run_id, record.node_run_id, record.type, record.name, record.storage_uri, record.mime_type, record.size_bytes, record.publication_status || "published", record.published_relative_path || null, record.publication_error || null, record.created_at, "{}");
    return true;
  }) === true;
}

export function listPrimaryArtifacts(runId: string): ArtifactRecord[] | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => database.prepare("SELECT * FROM relational_artifacts WHERE run_id=? ORDER BY created_at,artifact_id").all(runId).map(readArtifact));
}

function readChangeSet(database: RelationalDatabase, value: unknown): RuntimeWorkspaceChangeSet {
  const source = row(value); if (!source) throw new Error("CHANGE_SET_RELATIONAL_ROW_INVALID");
  const changes = database.prepare("SELECT * FROM relational_change_set_files WHERE change_set_id=? ORDER BY relative_path").all(String(source.change_set_id)).map((entry) => {
    const item = row(entry)!;
    return {
      relative_path: String(item.relative_path), kind: item.operation as WorkspaceChange["kind"],
      before_sha256: item.before_digest == null ? null : String(item.before_digest), after_sha256: item.after_digest == null ? null : String(item.after_digest),
      before_size_bytes: item.before_size_bytes == null ? null : Number(item.before_size_bytes), after_size_bytes: item.after_size_bytes == null ? null : Number(item.after_size_bytes),
      mode: item.mode == null ? null : Number(item.mode), diff: parseJson(item.diff_json, { status: "available", truncated: false, lines: [] }),
    } as WorkspaceChange;
  });
  const apply = source.apply_idempotency_key ? {
    idempotency_key: String(source.apply_idempotency_key), request_digest: String(source.apply_request_digest),
    status: source.apply_status as NonNullable<RuntimeWorkspaceChangeSet["apply_idempotency"]>["status"],
    terminal_response: source.apply_terminal_json ? parseJson(source.apply_terminal_json, null) : null,
    updated_at: String(source.apply_updated_at),
  } : undefined;
  return {
    schema_version: 1, change_set_id: String(source.change_set_id), run_id: String(source.run_id), node_run_id: String(source.node_run_id),
    job_id: String(source.job_id), origin: source.origin as RuntimeWorkspaceChangeSet["origin"], batch_id: source.batch_id == null ? null : String(source.batch_id),
    session_id: source.session_id == null ? null : String(source.session_id), workspace_binding_id: source.workspace_binding_id == null ? null : String(source.workspace_binding_id),
    source_root: String(source.source_root), sandbox_root: String(source.sandbox_root), status: source.status as RuntimeWorkspaceChangeSet["status"],
    changes, blocked_reason: source.blocked_reason == null ? null : String(source.blocked_reason), created_at: String(source.created_at),
    resolved_at: source.resolved_at == null ? null : String(source.resolved_at), resolved_by: source.resolved_by == null ? null : String(source.resolved_by),
    resolution_comment: source.resolution_comment == null ? null : String(source.resolution_comment), ...(apply ? { apply_idempotency: apply } : {}),
  };
}

export function writePrimaryChangeSet(record: RuntimeWorkspaceChangeSet): boolean {
  return withArtifactGovernanceRelationalPrimary((database) => database.transaction(() => {
    const apply = record.apply_idempotency;
    database.prepare(`INSERT INTO relational_change_sets(change_set_id,run_id,node_run_id,job_id,origin,batch_id,session_id,workspace_binding_id,source_root,sandbox_root,status,blocked_reason,created_at,resolved_at,resolved_by,resolution_comment,apply_idempotency_key,apply_request_digest,apply_status,apply_terminal_json,apply_updated_at,metadata_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(change_set_id) DO UPDATE SET run_id=excluded.run_id,node_run_id=excluded.node_run_id,job_id=excluded.job_id,origin=excluded.origin,batch_id=excluded.batch_id,session_id=excluded.session_id,workspace_binding_id=excluded.workspace_binding_id,source_root=excluded.source_root,sandbox_root=excluded.sandbox_root,status=excluded.status,blocked_reason=excluded.blocked_reason,resolved_at=excluded.resolved_at,resolved_by=excluded.resolved_by,resolution_comment=excluded.resolution_comment,apply_idempotency_key=excluded.apply_idempotency_key,apply_request_digest=excluded.apply_request_digest,apply_status=excluded.apply_status,apply_terminal_json=excluded.apply_terminal_json,apply_updated_at=excluded.apply_updated_at`)
      .run(record.change_set_id, record.run_id, record.node_run_id, record.job_id, record.origin || "runtime", record.batch_id || null, record.session_id || null, record.workspace_binding_id || null, record.source_root, record.sandbox_root, record.status, record.blocked_reason, record.created_at, record.resolved_at, record.resolved_by, record.resolution_comment, apply?.idempotency_key || null, apply?.request_digest || null, apply?.status || null, apply?.terminal_response ? JSON.stringify(apply.terminal_response) : null, apply?.updated_at || null, "{}");
    database.prepare("DELETE FROM relational_change_set_files WHERE change_set_id=?").run(record.change_set_id);
    for (const change of record.changes) database.prepare(`INSERT INTO relational_change_set_files(change_set_id,relative_path,operation,before_digest,after_digest,before_size_bytes,after_size_bytes,mode,diff_json,metadata_json) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(record.change_set_id, change.relative_path, change.kind, change.before_sha256, change.after_sha256, change.before_size_bytes, change.after_size_bytes, change.mode, JSON.stringify(change.diff), "{}");
    return true;
  })) === true;
}

export function readPrimaryChangeSet(changeSetId: string): RuntimeWorkspaceChangeSet | null | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => { const value = database.prepare("SELECT * FROM relational_change_sets WHERE change_set_id=?").get(changeSetId); return value ? readChangeSet(database, value) : null; });
}

export function listPrimaryChangeSets(filters: { status?: string; sessionId?: string } = {}): RuntimeWorkspaceChangeSet[] | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => {
    const clauses: string[] = []; const parameters: unknown[] = [];
    if (filters.status) { clauses.push("status=?"); parameters.push(filters.status); }
    if (filters.sessionId) { clauses.push("session_id=?"); parameters.push(filters.sessionId); }
    return database.prepare(`SELECT * FROM relational_change_sets${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY created_at DESC,change_set_id DESC`).all(...parameters).map((value) => readChangeSet(database, value));
  });
}

function readApproval(value: unknown): ApprovalRecord {
  const source = row(value); if (!source) throw new Error("APPROVAL_RELATIONAL_ROW_INVALID");
  return {
    approval_id: String(source.approval_id), run_id: String(source.run_id), node_run_id: source.node_run_id == null ? null : String(source.node_run_id),
    kind: String(source.kind), status: source.status as ApprovalRecord["status"], summary: String(source.summary), requested_at: String(source.requested_at),
    resolved_at: source.resolved_at == null ? null : String(source.resolved_at), gate_id: source.gate_id == null ? null : String(source.gate_id),
    source: source.source == null ? undefined : source.source as ApprovalRecord["source"], session_id: source.session_id == null ? null : String(source.session_id),
    action_id: source.action_id == null ? null : String(source.action_id), desktop_required: Boolean(source.desktop_required), capability_id: source.capability_id == null ? null : String(source.capability_id),
    executor: source.executor == null ? null : source.executor as ApprovalRecord["executor"], risk_level: source.risk_level == null ? null : source.risk_level as ApprovalRecord["risk_level"],
    arguments: parseJson(source.arguments_json, {}),
  };
}

export function writePrimaryApproval(record: ApprovalRecord): boolean {
  return withArtifactGovernanceRelationalPrimary((database) => {
    database.prepare(`INSERT INTO relational_approvals(approval_id,run_id,node_run_id,kind,status,summary,requested_at,resolved_at,gate_id,source,session_id,action_id,desktop_required,capability_id,executor,risk_level,arguments_json,metadata_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(approval_id) DO UPDATE SET status=excluded.status,summary=excluded.summary,resolved_at=excluded.resolved_at,gate_id=excluded.gate_id,source=excluded.source,session_id=excluded.session_id,action_id=excluded.action_id,desktop_required=excluded.desktop_required,capability_id=excluded.capability_id,executor=excluded.executor,risk_level=excluded.risk_level,arguments_json=excluded.arguments_json`)
      .run(record.approval_id, record.run_id, record.node_run_id, record.kind, record.status, record.summary, record.requested_at, record.resolved_at, record.gate_id || null, record.source || null, record.session_id || null, record.action_id || null, record.desktop_required ? 1 : 0, record.capability_id || null, record.executor || null, record.risk_level || null, JSON.stringify(record.arguments || {}), "{}");
    return true;
  }) === true;
}

export function readPrimaryApproval(approvalId: string): ApprovalRecord | null | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => { const value = database.prepare("SELECT * FROM relational_approvals WHERE approval_id=?").get(approvalId); return value ? readApproval(value) : null; });
}

export function listPrimaryApprovals(status?: string): ApprovalRecord[] | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => database.prepare(`SELECT * FROM relational_approvals${status ? " WHERE status=?" : ""} ORDER BY requested_at DESC,approval_id DESC`).all(...(status ? [status] : [])).map(readApproval));
}

function readPreview(value: unknown): BrowserPreviewSessionRecord {
  const source = row(value); if (!source) throw new Error("BROWSER_PREVIEW_RELATIONAL_ROW_INVALID");
  return {
    runtime_state: parseJson<{ runtime_state?: BrowserPreviewSessionRecord["runtime_state"] }>(source.metadata_json, {}).runtime_state,
    preview_session_id: String(source.preview_session_id), workspace_id: String(source.workspace_id), session_id: String(source.session_id), owner_session_id: source.owner_session_id == null ? undefined : String(source.owner_session_id),
    allowed_origin: String(source.allowed_origin), entry_relative_path: source.entry_relative_path == null ? "" : String(source.entry_relative_path), root_relative_path: source.root_relative_path == null ? "" : String(source.root_relative_path),
    workspace_binding_id: source.workspace_binding_id == null ? "" : String(source.workspace_binding_id), preview_root_fingerprint: source.preview_root_fingerprint == null ? "" : String(source.preview_root_fingerprint),
    desktop_instance_id: source.desktop_instance_id == null ? "" : String(source.desktop_instance_id), desktop_runtime_id: source.desktop_runtime_id == null ? undefined : String(source.desktop_runtime_id),
    workspace_capability_digest: String(source.workspace_capability_digest), status: source.status as BrowserPreviewSessionRecord["status"], lifecycle_status: source.lifecycle_status as BrowserPreviewSessionRecord["lifecycle_status"],
    mount_status: source.mount_status as BrowserPreviewSessionRecord["mount_status"], state_revision: Number(source.state_revision), last_heartbeat_at: source.last_heartbeat_at == null ? undefined : String(source.last_heartbeat_at),
    close_reason: source.close_reason == null ? null : String(source.close_reason), console_error_count: Number(source.console_error_count), console_warning_count: Number(source.console_warning_count), network_failure_count: Number(source.network_failure_count),
    viewport: source.viewport == null ? undefined : source.viewport as BrowserPreviewSessionRecord["viewport"], created_at: String(source.created_at), updated_at: String(source.updated_at), closed_at: source.closed_at == null ? null : String(source.closed_at),
  };
}

export function writePrimaryBrowserPreview(record: BrowserPreviewSessionRecord): boolean {
  return withArtifactGovernanceRelationalPrimary((database) => {
    database.prepare(`INSERT INTO relational_browser_previews(preview_session_id,workspace_id,session_id,owner_session_id,allowed_origin,entry_relative_path,root_relative_path,workspace_binding_id,preview_root_fingerprint,desktop_instance_id,desktop_runtime_id,workspace_capability_digest,status,lifecycle_status,mount_status,state_revision,last_heartbeat_at,close_reason,console_error_count,console_warning_count,network_failure_count,viewport,created_at,updated_at,closed_at,metadata_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(preview_session_id) DO UPDATE SET owner_session_id=excluded.owner_session_id,allowed_origin=excluded.allowed_origin,entry_relative_path=excluded.entry_relative_path,root_relative_path=excluded.root_relative_path,workspace_binding_id=excluded.workspace_binding_id,preview_root_fingerprint=excluded.preview_root_fingerprint,desktop_instance_id=excluded.desktop_instance_id,desktop_runtime_id=excluded.desktop_runtime_id,workspace_capability_digest=excluded.workspace_capability_digest,status=excluded.status,lifecycle_status=excluded.lifecycle_status,mount_status=excluded.mount_status,state_revision=excluded.state_revision,last_heartbeat_at=excluded.last_heartbeat_at,close_reason=excluded.close_reason,console_error_count=excluded.console_error_count,console_warning_count=excluded.console_warning_count,network_failure_count=excluded.network_failure_count,viewport=excluded.viewport,updated_at=excluded.updated_at,closed_at=excluded.closed_at,metadata_json=excluded.metadata_json`)
      .run(record.preview_session_id, record.workspace_id, record.session_id, record.owner_session_id || null, record.allowed_origin, record.entry_relative_path || null, record.root_relative_path || null, record.workspace_binding_id || null, record.preview_root_fingerprint || null, record.desktop_instance_id || null, record.desktop_runtime_id || null, record.workspace_capability_digest, record.status, record.lifecycle_status || null, record.mount_status || null, record.state_revision || 0, record.last_heartbeat_at || null, record.close_reason || null, record.console_error_count || 0, record.console_warning_count || 0, record.network_failure_count || 0, record.viewport || null, record.created_at, record.updated_at, record.closed_at || null, JSON.stringify({ runtime_state: record.runtime_state }));
    return true;
  }) === true;
}

export function readPrimaryBrowserPreview(sessionId: string, previewSessionId: string): BrowserPreviewSessionRecord | null | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => { const value = database.prepare("SELECT * FROM relational_browser_previews WHERE session_id=? AND preview_session_id=?").get(sessionId, previewSessionId); return value ? readPreview(value) : null; });
}

export function listPrimaryBrowserPreviews(sessionId?: string): BrowserPreviewSessionRecord[] | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => database.prepare(`SELECT * FROM relational_browser_previews${sessionId ? " WHERE session_id=?" : ""} ORDER BY updated_at DESC,preview_session_id DESC`).all(...(sessionId ? [sessionId] : [])).map(readPreview));
}

function readAudit(value: unknown): SecurityAuditEvent {
  const source = row(value); if (!source) throw new Error("AUDIT_RELATIONAL_ROW_INVALID");
  return {
    schema_version: 1, audit_id: String(source.audit_id), workspace_id: String(source.workspace_id), principal_id: String(source.principal_id), principal_type: source.principal_type as SecurityAuditEvent["principal_type"],
    action: String(source.action), permission: source.permission_json ? parseJson(source.permission_json, null) : null, method: String(source.method), path: String(source.path),
    resource_type: source.resource_type == null ? null : String(source.resource_type), resource_id: source.resource_id == null ? null : String(source.resource_id), outcome: source.outcome as SecurityAuditEvent["outcome"],
    status_code: Number(source.status_code), request_id: String(source.request_id), metadata: parseJson(source.metadata_json, {}), previous_hash: source.previous_hash == null ? null : String(source.previous_hash), hash: String(source.event_hash), created_at: String(source.created_at),
  };
}

export function appendPrimaryAuditEvent(record: SecurityAuditEvent): boolean {
  return withArtifactGovernanceRelationalPrimary((database) => database.transaction(() => {
    const previous = row(database.prepare("SELECT sequence,event_hash FROM relational_audit_events WHERE workspace_id=? ORDER BY sequence DESC LIMIT 1").get(record.workspace_id));
    if ((previous ? String(previous.event_hash) : null) !== record.previous_hash) throw new Error("AUDIT_RELATIONAL_CHAIN_CONFLICT");
    const sequence = previous ? Number(previous.sequence) + 1 : 1;
    database.prepare(`INSERT INTO relational_audit_events(audit_id,workspace_id,sequence,principal_id,principal_type,action,permission_json,method,path,resource_type,resource_id,outcome,status_code,request_id,metadata_json,previous_hash,event_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(record.audit_id, record.workspace_id, sequence, record.principal_id, record.principal_type, record.action, record.permission ? JSON.stringify(record.permission) : null, record.method, record.path, record.resource_type, record.resource_id, record.outcome, record.status_code, record.request_id, JSON.stringify(record.metadata || {}), record.previous_hash, record.hash, record.created_at);
    return true;
  })) === true;
}

export function listPrimaryAuditEvents(input: { workspaceId: string; principalId?: string; action?: string; resourceType?: string; outcome?: string; since?: string; limit: number }): SecurityAuditEvent[] | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => {
    const clauses = ["workspace_id=?"]; const parameters: unknown[] = [input.workspaceId];
    if (input.principalId) { clauses.push("principal_id=?"); parameters.push(input.principalId); }
    if (input.action) { clauses.push("action=?"); parameters.push(input.action); }
    if (input.resourceType) { clauses.push("resource_type=?"); parameters.push(input.resourceType); }
    if (input.outcome) { clauses.push("outcome=?"); parameters.push(input.outcome); }
    if (input.since) { clauses.push("created_at>=?"); parameters.push(input.since); }
    parameters.push(input.limit);
    return database.prepare(`SELECT * FROM relational_audit_events WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC,audit_id DESC LIMIT ?`).all(...parameters).map(readAudit);
  });
}

function readSchedule(value: unknown): UserScheduleRecord {
  const source = row(value); if (!source) throw new Error("SCHEDULE_RELATIONAL_ROW_INVALID");
  return {
    schema_version: 2, schedule_id: String(source.schedule_id), workspace_id: String(source.workspace_id), name: String(source.name), prompt: String(source.prompt), task_mode: source.task_mode as UserScheduleRecord["task_mode"],
    session_id: source.session_id == null ? null : String(source.session_id), task_title: source.task_title == null ? null : String(source.task_title), autonomy_mode: source.autonomy_mode as UserScheduleRecord["autonomy_mode"],
    provider_connection_id: source.provider_connection_id == null ? null : String(source.provider_connection_id), model: source.model == null ? null : String(source.model), timezone: String(source.timezone), recurrence: parseJson(source.recurrence_json, { kind: "once", run_at: "" }),
    enabled: Boolean(source.enabled), next_run_at: source.next_run_at == null ? null : String(source.next_run_at), last_run_at: source.last_run_at == null ? null : String(source.last_run_at), last_run_status: source.last_run_status == null ? null : source.last_run_status as UserScheduleRecord["last_run_status"],
    created_by: String(source.created_by), created_at: String(source.created_at), updated_at: String(source.updated_at), trigger_spec: parseJson(source.trigger_spec_json, { kind: "once_after", delay_seconds: 0 }),
    agent_binding_snapshot: source.agent_binding_snapshot_json ? parseJson(source.agent_binding_snapshot_json, null) : null, permission_snapshot: parseJson(source.permission_snapshot_json, { autonomy_mode: "assisted", preauthorized_tools: [], captured_at: String(source.created_at) }),
    source_session_id: source.source_session_id == null ? null : String(source.source_session_id), source_message_id: source.source_message_id == null ? null : String(source.source_message_id), retry_policy: parseJson(source.retry_policy_json, { max_attempts: 1, backoff_seconds: 0 }),
    concurrency_policy: parseJson(source.concurrency_policy_json, { mode: "skip_if_running", max_runtime_seconds: 3600 }),
  };
}

export function writePrimarySchedule(record: UserScheduleRecord): boolean {
  return withArtifactGovernanceRelationalPrimary((database) => {
    database.prepare(`INSERT INTO relational_schedules(schedule_id,workspace_id,name,prompt,task_mode,session_id,task_title,autonomy_mode,provider_connection_id,model,timezone,recurrence_json,enabled,next_run_at,last_run_at,last_run_status,created_by,created_at,updated_at,trigger_spec_json,agent_binding_snapshot_json,permission_snapshot_json,source_session_id,source_message_id,retry_policy_json,concurrency_policy_json,metadata_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(schedule_id) DO UPDATE SET name=excluded.name,prompt=excluded.prompt,task_mode=excluded.task_mode,session_id=excluded.session_id,task_title=excluded.task_title,autonomy_mode=excluded.autonomy_mode,provider_connection_id=excluded.provider_connection_id,model=excluded.model,timezone=excluded.timezone,recurrence_json=excluded.recurrence_json,enabled=excluded.enabled,next_run_at=excluded.next_run_at,last_run_at=excluded.last_run_at,last_run_status=excluded.last_run_status,updated_at=excluded.updated_at,trigger_spec_json=excluded.trigger_spec_json,agent_binding_snapshot_json=excluded.agent_binding_snapshot_json,permission_snapshot_json=excluded.permission_snapshot_json,source_session_id=excluded.source_session_id,source_message_id=excluded.source_message_id,retry_policy_json=excluded.retry_policy_json,concurrency_policy_json=excluded.concurrency_policy_json`)
      .run(record.schedule_id, record.workspace_id, record.name, record.prompt, record.task_mode, record.session_id, record.task_title, record.autonomy_mode, record.provider_connection_id, record.model, record.timezone, JSON.stringify(record.recurrence), record.enabled ? 1 : 0, record.next_run_at, record.last_run_at, record.last_run_status, record.created_by, record.created_at, record.updated_at, JSON.stringify(record.trigger_spec), record.agent_binding_snapshot ? JSON.stringify(record.agent_binding_snapshot) : null, JSON.stringify(record.permission_snapshot), record.source_session_id, record.source_message_id, JSON.stringify(record.retry_policy), JSON.stringify(record.concurrency_policy), "{}");
    return true;
  }) === true;
}

export function readPrimarySchedule(workspaceId: string, scheduleId: string): UserScheduleRecord | null | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => { const value = database.prepare("SELECT * FROM relational_schedules WHERE workspace_id=? AND schedule_id=? AND deleted_at IS NULL").get(workspaceId, scheduleId); return value ? readSchedule(value) : null; });
}

export function listPrimarySchedules(workspaceId?: string, dueBefore?: string, limit?: number): UserScheduleRecord[] | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => {
    if (dueBefore) return database.prepare("SELECT * FROM relational_schedules WHERE deleted_at IS NULL AND enabled=1 AND next_run_at IS NOT NULL AND next_run_at<=? ORDER BY next_run_at,schedule_id LIMIT ?").all(dueBefore, limit || 10).map(readSchedule);
    return database.prepare(`SELECT * FROM relational_schedules WHERE deleted_at IS NULL${workspaceId ? " AND workspace_id=?" : ""} ORDER BY created_at DESC,schedule_id DESC`).all(...(workspaceId ? [workspaceId] : [])).map(readSchedule);
  });
}

export function deletePrimarySchedule(workspaceId: string, scheduleId: string): boolean | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => Number((database.prepare("UPDATE relational_schedules SET deleted_at=?,enabled=0,updated_at=? WHERE workspace_id=? AND schedule_id=? AND deleted_at IS NULL").run(new Date().toISOString(), new Date().toISOString(), workspaceId, scheduleId) as { changes?: number }).changes || 0) > 0);
}

function readScheduleRun(value: unknown): UserScheduleRunRecord {
  const source = row(value); if (!source) throw new Error("SCHEDULE_RUN_RELATIONAL_ROW_INVALID");
  return { run_id: String(source.run_id), schedule_id: String(source.schedule_id), workspace_id: String(source.workspace_id), scheduled_for: String(source.scheduled_for), status: source.status as UserScheduleRunRecord["status"], session_id: source.session_id == null ? null : String(source.session_id), assistant_message_id: source.assistant_message_id == null ? null : String(source.assistant_message_id), error_code: source.error_code == null ? null : String(source.error_code), error_message: source.error_message == null ? null : String(source.error_message), started_at: String(source.started_at), finished_at: source.finished_at == null ? null : String(source.finished_at) };
}

export function writePrimaryScheduleRun(record: UserScheduleRunRecord): boolean {
  return withArtifactGovernanceRelationalPrimary((database) => {
    database.prepare(`INSERT INTO relational_schedule_runs(run_id,schedule_id,workspace_id,scheduled_for,status,session_id,assistant_message_id,error_code,error_message,started_at,finished_at,metadata_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET status=excluded.status,session_id=excluded.session_id,assistant_message_id=excluded.assistant_message_id,error_code=excluded.error_code,error_message=excluded.error_message,finished_at=excluded.finished_at`)
      .run(record.run_id, record.schedule_id, record.workspace_id, record.scheduled_for, record.status, record.session_id, record.assistant_message_id, record.error_code, record.error_message, record.started_at, record.finished_at, "{}");
    return true;
  }) === true;
}

export function listPrimaryScheduleRuns(workspaceId: string, scheduleId: string, limit: number): UserScheduleRunRecord[] | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => database.prepare("SELECT * FROM relational_schedule_runs WHERE workspace_id=? AND schedule_id=? ORDER BY started_at DESC,run_id DESC LIMIT ?").all(workspaceId, scheduleId, limit).map(readScheduleRun));
}

export function findPrimaryScheduleRun(workspaceId: string, scheduleId: string, scheduledFor: string): UserScheduleRunRecord | null | undefined {
  return withArtifactGovernanceRelationalPrimary(database => {
    const value = database.prepare("SELECT * FROM relational_schedule_runs WHERE workspace_id=? AND schedule_id=? AND scheduled_for=?")
      .get(workspaceId, scheduleId, scheduledFor);
    return value ? readScheduleRun(value) : null;
  });
}

function readNotification(value: unknown): NotificationRecord {
  const source = row(value); if (!source) throw new Error("NOTIFICATION_RELATIONAL_ROW_INVALID");
  return { notification_id: String(source.notification_id), workspace_id: String(source.workspace_id), kind: source.kind as NotificationRecord["kind"], title: String(source.title), body: String(source.body), severity: source.severity as NotificationRecord["severity"], schedule_id: source.schedule_id == null ? null : String(source.schedule_id), schedule_run_id: source.schedule_run_id == null ? null : String(source.schedule_run_id), session_id: source.session_id == null ? null : String(source.session_id), resource_type: source.resource_type == null ? null : String(source.resource_type), resource_id: source.resource_id == null ? null : String(source.resource_id), read_at: source.read_at == null ? null : String(source.read_at), dismissed_at: source.dismissed_at == null ? null : String(source.dismissed_at), created_at: String(source.created_at) };
}

export function writePrimaryNotification(record: NotificationRecord): boolean {
  return withArtifactGovernanceRelationalPrimary((database) => {
    database.prepare(`INSERT INTO relational_notifications(notification_id,workspace_id,kind,title,body,severity,schedule_id,schedule_run_id,session_id,resource_type,resource_id,read_at,dismissed_at,created_at,metadata_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(notification_id) DO UPDATE SET title=excluded.title,body=excluded.body,severity=excluded.severity,read_at=excluded.read_at,dismissed_at=excluded.dismissed_at`)
      .run(record.notification_id, record.workspace_id, record.kind, record.title, record.body, record.severity, record.schedule_id, record.schedule_run_id, record.session_id, record.resource_type, record.resource_id, record.read_at, record.dismissed_at, record.created_at, "{}");
    return true;
  }) === true;
}

export function readPrimaryNotification(workspaceId: string, notificationId: string): NotificationRecord | null | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => { const value = database.prepare("SELECT * FROM relational_notifications WHERE workspace_id=? AND notification_id=?").get(workspaceId, notificationId); return value ? readNotification(value) : null; });
}

export function listPrimaryNotifications(workspaceId: string, status: "active" | "unread" | "all"): NotificationRecord[] | undefined {
  return withArtifactGovernanceRelationalPrimary((database) => {
    const clause = status === "all" ? "" : status === "unread" ? " AND dismissed_at IS NULL AND read_at IS NULL" : " AND dismissed_at IS NULL";
    return database.prepare(`SELECT * FROM relational_notifications WHERE workspace_id=?${clause} ORDER BY created_at DESC,notification_id DESC`).all(workspaceId).map(readNotification);
  });
}
