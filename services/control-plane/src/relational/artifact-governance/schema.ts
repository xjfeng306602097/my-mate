/** Isolated Phase-6 metadata schema. Blob/content stays on the filesystem. */
export const ARTIFACT_GOVERNANCE_SCHEMA_VERSION = 1;

export const ARTIFACT_GOVERNANCE_SCHEMA_SQL = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS relational_artifacts (
  artifact_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_run_id TEXT, type TEXT NOT NULL,
  name TEXT NOT NULL, storage_uri TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
  publication_status TEXT NOT NULL DEFAULT 'published' CHECK(publication_status IN ('published','unpublished','failed')),
  published_relative_path TEXT, publication_error TEXT, created_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS relational_artifacts_run ON relational_artifacts(run_id, created_at DESC);
CREATE TABLE IF NOT EXISTS relational_artifact_versions (
  artifact_id TEXT NOT NULL REFERENCES relational_artifacts(artifact_id) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK(version > 0), digest TEXT NOT NULL,
  storage_uri TEXT NOT NULL, size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0), created_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(artifact_id, version), UNIQUE(artifact_id, digest)
);
CREATE TABLE IF NOT EXISTS relational_change_sets (
  change_set_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_run_id TEXT NOT NULL, job_id TEXT NOT NULL,
  origin TEXT NOT NULL, batch_id TEXT, session_id TEXT, workspace_binding_id TEXT,
  source_root TEXT NOT NULL, sandbox_root TEXT NOT NULL, status TEXT NOT NULL,
  blocked_reason TEXT, created_at TEXT NOT NULL, resolved_at TEXT, resolved_by TEXT, resolution_comment TEXT,
  apply_idempotency_key TEXT, apply_request_digest TEXT, apply_status TEXT,
  apply_terminal_json TEXT, apply_updated_at TEXT, metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS relational_change_sets_session ON relational_change_sets(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS relational_change_sets_status ON relational_change_sets(status, created_at DESC);
CREATE TABLE IF NOT EXISTS relational_change_set_files (
  change_set_id TEXT NOT NULL REFERENCES relational_change_sets(change_set_id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL CHECK(relative_path <> '' AND relative_path NOT GLOB '/*' AND relative_path NOT GLOB '*..*'),
  operation TEXT NOT NULL CHECK(operation IN ('added','modified','deleted')),
  before_digest TEXT, after_digest TEXT, before_size_bytes INTEGER, after_size_bytes INTEGER,
  mode INTEGER, diff_json TEXT, metadata_json TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(change_set_id, relative_path)
);
CREATE TABLE IF NOT EXISTS relational_apply_attempts (
  apply_attempt_id TEXT PRIMARY KEY, change_set_id TEXT NOT NULL REFERENCES relational_change_sets(change_set_id) ON DELETE RESTRICT,
  actor TEXT NOT NULL, status TEXT NOT NULL, idempotency_key TEXT, request_digest TEXT,
  approval_id TEXT, fence_token INTEGER, result_json TEXT, error_code TEXT, error_message TEXT,
  created_at TEXT NOT NULL, finished_at TEXT, UNIQUE(change_set_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS relational_browser_previews (
  preview_session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, owner_session_id TEXT,
  allowed_origin TEXT NOT NULL, entry_relative_path TEXT, root_relative_path TEXT, workspace_binding_id TEXT,
  preview_root_fingerprint TEXT, desktop_instance_id TEXT, desktop_runtime_id TEXT, workspace_capability_digest TEXT NOT NULL,
  status TEXT NOT NULL, lifecycle_status TEXT, mount_status TEXT, state_revision INTEGER NOT NULL DEFAULT 0,
  last_heartbeat_at TEXT, close_reason TEXT, console_error_count INTEGER NOT NULL DEFAULT 0,
  console_warning_count INTEGER NOT NULL DEFAULT 0, network_failure_count INTEGER NOT NULL DEFAULT 0,
  viewport TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT, metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS relational_browser_previews_session ON relational_browser_previews(session_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS relational_approvals (
  approval_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_run_id TEXT, kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','cancelled')), summary TEXT NOT NULL,
  requested_at TEXT NOT NULL, resolved_at TEXT, gate_id TEXT, source TEXT, session_id TEXT, action_id TEXT,
  desktop_required INTEGER NOT NULL DEFAULT 0 CHECK(desktop_required IN (0,1)), capability_id TEXT, executor TEXT,
  risk_level TEXT, arguments_json TEXT NOT NULL DEFAULT '{}', metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS relational_approvals_status ON relational_approvals(status, requested_at DESC);
CREATE TABLE IF NOT EXISTS relational_audit_events (
  audit_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence > 0),
  principal_id TEXT NOT NULL, principal_type TEXT NOT NULL, action TEXT NOT NULL, permission_json TEXT,
  method TEXT NOT NULL, path TEXT NOT NULL, resource_type TEXT, resource_id TEXT,
  outcome TEXT NOT NULL, status_code INTEGER NOT NULL, request_id TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}',
  previous_hash TEXT, event_hash TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(workspace_id, sequence), UNIQUE(workspace_id, event_hash)
);
CREATE INDEX IF NOT EXISTS relational_audit_events_workspace_time ON relational_audit_events(workspace_id, created_at DESC);
CREATE TABLE IF NOT EXISTS relational_schedules (
  schedule_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL,
  task_mode TEXT NOT NULL, session_id TEXT, task_title TEXT, autonomy_mode TEXT NOT NULL,
  provider_connection_id TEXT, model TEXT, timezone TEXT NOT NULL, recurrence_json TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  next_run_at TEXT, last_run_at TEXT, last_run_status TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  deleted_at TEXT,
  trigger_spec_json TEXT NOT NULL, agent_binding_snapshot_json TEXT, permission_snapshot_json TEXT NOT NULL,
  source_session_id TEXT, source_message_id TEXT, retry_policy_json TEXT NOT NULL, concurrency_policy_json TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS relational_schedules_workspace_enabled ON relational_schedules(workspace_id, deleted_at, enabled, next_run_at);
CREATE TABLE IF NOT EXISTS relational_schedule_runs (
  run_id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES relational_schedules(schedule_id) ON DELETE RESTRICT,
  workspace_id TEXT NOT NULL, scheduled_for TEXT NOT NULL, status TEXT NOT NULL,
  session_id TEXT, assistant_message_id TEXT, error_code TEXT, error_message TEXT,
  started_at TEXT NOT NULL, finished_at TEXT, metadata_json TEXT NOT NULL DEFAULT '{}', UNIQUE(schedule_id, scheduled_for)
);
CREATE TABLE IF NOT EXISTS relational_notifications (
  notification_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  severity TEXT NOT NULL, schedule_id TEXT, schedule_run_id TEXT, session_id TEXT, resource_type TEXT, resource_id TEXT,
  read_at TEXT, dismissed_at TEXT, created_at TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS relational_notifications_workspace ON relational_notifications(workspace_id, dismissed_at, created_at DESC);

-- Remaining control-plane business facts. Stable identity/scope/status/time are
-- relational columns; provider-specific or evolving detail stays in payload_json.
CREATE TABLE IF NOT EXISTS relational_human_inputs (
  input_request_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_run_id TEXT,
  gate_id TEXT, status TEXT NOT NULL, summary TEXT NOT NULL, input_schema_json TEXT NOT NULL,
  requested_at TEXT NOT NULL, submitted_at TEXT, payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS relational_human_inputs_run_status ON relational_human_inputs(run_id, status, requested_at DESC);
CREATE TABLE IF NOT EXISTS relational_governance_policies (
  workspace_id TEXT PRIMARY KEY, mode TEXT NOT NULL, required_approvals INTEGER NOT NULL CHECK(required_approvals BETWEEN 1 AND 5),
  allow_self_approval INTEGER NOT NULL CHECK(allow_self_approval IN (0,1)), protected_actions_json TEXT NOT NULL,
  updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS relational_governance_changes (
  change_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, action TEXT NOT NULL, resource_type TEXT NOT NULL, resource_id TEXT NOT NULL,
  status TEXT NOT NULL, required_approvals INTEGER NOT NULL, proposed_by TEXT NOT NULL, proposed_at TEXT NOT NULL,
  approved_at TEXT, applied_by TEXT, applied_at TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_governance_changes_workspace ON relational_governance_changes(workspace_id, status, proposed_at DESC);
CREATE TABLE IF NOT EXISTS relational_governance_approval_decisions (
  change_id TEXT NOT NULL REFERENCES relational_governance_changes(change_id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL, decision TEXT NOT NULL, comment TEXT, decided_at TEXT NOT NULL,
  PRIMARY KEY(change_id, principal_id)
);
CREATE TABLE IF NOT EXISTS relational_evaluations (
  evaluation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, evidence_digest TEXT NOT NULL, evaluator_id TEXT NOT NULL,
  evaluator_version TEXT NOT NULL, prompt_version TEXT, provider TEXT, model TEXT, created_at TEXT NOT NULL, payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_evaluations_run ON relational_evaluations(run_id, created_at DESC);
CREATE TABLE IF NOT EXISTS relational_evidence_snapshots (
  run_id TEXT NOT NULL, evidence_digest TEXT NOT NULL, generated_at TEXT NOT NULL, payload_json TEXT NOT NULL,
  PRIMARY KEY(run_id, evidence_digest)
);
CREATE TABLE IF NOT EXISTS relational_scorecards (
  scorecard_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, evidence_digest TEXT NOT NULL, profile TEXT NOT NULL,
  policy_version INTEGER NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_scorecards_run ON relational_scorecards(run_id, created_at DESC);
CREATE TABLE IF NOT EXISTS relational_replays (
  replay_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS relational_replay_plans (
  replay_plan_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS relational_execution_replays (
  replay_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_run_id TEXT NOT NULL, status TEXT NOT NULL,
  created_at TEXT NOT NULL, payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS relational_supervision_alerts (
  alert_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT,
  category TEXT NOT NULL, severity TEXT NOT NULL, status TEXT NOT NULL, fingerprint TEXT NOT NULL,
  first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, resolved_at TEXT, occurrence_count INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_supervision_alerts_workspace ON relational_supervision_alerts(workspace_id, status, last_seen_at DESC);
CREATE TABLE IF NOT EXISTS relational_autopilot_controllers (
  session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL,
  phase TEXT NOT NULL, iteration INTEGER NOT NULL, max_iterations INTEGER NOT NULL, max_runtime_minutes INTEGER NOT NULL,
  started_at TEXT, paused_at TEXT, completed_at TEXT, last_tick_at TEXT, next_tick_at TEXT, updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS relational_mission_materializer_events (
  session_id TEXT NOT NULL, sequence INTEGER NOT NULL, event_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
  source_key TEXT NOT NULL, occurred_at TEXT NOT NULL, appended_at TEXT NOT NULL, payload_json TEXT NOT NULL,
  PRIMARY KEY(session_id, sequence)
);
CREATE TABLE IF NOT EXISTS relational_mission_materializer_checkpoints (
  session_id TEXT PRIMARY KEY, last_sequence INTEGER NOT NULL, event_count INTEGER NOT NULL, source_digest TEXT NOT NULL,
  projection_digest TEXT NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS relational_mission_materializer_projections (
  session_id TEXT PRIMARY KEY, last_sequence INTEGER NOT NULL, event_count INTEGER NOT NULL, source_digest TEXT NOT NULL,
  projection_digest TEXT NOT NULL, checkpoint_sequence INTEGER, materialized_at TEXT NOT NULL, payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS relational_orchestration_facts (
  fact_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, fact_kind TEXT NOT NULL, revision INTEGER, created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_orchestration_facts_session ON relational_orchestration_facts(session_id, fact_kind, created_at);
CREATE TABLE IF NOT EXISTS relational_runtime_compensations (
  compensation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_run_id TEXT NOT NULL, job_id TEXT NOT NULL,
  status TEXT NOT NULL, reason TEXT NOT NULL, detected_at TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_runtime_compensations_job ON relational_runtime_compensations(job_id, status);
CREATE TABLE IF NOT EXISTS relational_compatibility_telemetry (
  workspace_id TEXT PRIMARY KEY, fallback_reads INTEGER NOT NULL, first_observed_at TEXT, last_observed_at TEXT,
  observation_started_at TEXT, observation_last_read_at TEXT, observation_reads INTEGER NOT NULL, updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS relational_notification_projection_cursors (
  workspace_id TEXT NOT NULL, projection TEXT NOT NULL, cursor_at TEXT NOT NULL, cursor_id TEXT NOT NULL,
  initialized_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(workspace_id, projection)
);
CREATE TRIGGER IF NOT EXISTS relational_audit_no_update BEFORE UPDATE ON relational_audit_events BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_audit_no_delete BEFORE DELETE ON relational_audit_events BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_artifact_versions_no_update BEFORE UPDATE ON relational_artifact_versions BEGIN SELECT RAISE(ABORT, 'artifact versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS relational_artifact_versions_no_delete BEFORE DELETE ON relational_artifact_versions BEGIN SELECT RAISE(ABORT, 'artifact versions are immutable'); END;
`;

// `artifact:0006` is already installed on deployed SQLite databases. Keep its
// checksum immutable and register the subsequent fact tables separately.
const PRIMARY_EXTENSION_MATCH = /-- Remaining control-plane business facts[\s\S]*?(?=CREATE TRIGGER IF NOT EXISTS relational_audit_no_update)/;
export const ARTIFACT_GOVERNANCE_PRIMARY_EXTENSION_SCHEMA_SQL = ARTIFACT_GOVERNANCE_SCHEMA_SQL.match(PRIMARY_EXTENSION_MATCH)?.[0] || "";
export const ARTIFACT_GOVERNANCE_BASE_SCHEMA_SQL = ARTIFACT_GOVERNANCE_SCHEMA_SQL
  .replace(PRIMARY_EXTENSION_MATCH, "")
  .replace(/\n{2}CREATE TRIGGER IF NOT EXISTS relational_audit_no_update/, "\nCREATE TRIGGER IF NOT EXISTS relational_audit_no_update");

export function installArtifactGovernanceSchema(database: { exec(sql: string): void }): void {
  database.exec(ARTIFACT_GOVERNANCE_SCHEMA_SQL);
}

export function installArtifactGovernancePrimaryExtensionSchema(database: { exec(sql: string): void }): void {
  database.exec(ARTIFACT_GOVERNANCE_PRIMARY_EXTENSION_SCHEMA_SQL);
}
