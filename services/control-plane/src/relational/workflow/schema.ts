/**
 * Isolated relational schema for the workflow/DAG/runtime migration slice.
 *
 * This module deliberately has no dependency on the current JSON stores.  It
 * is a Phase 3 preparation artifact: callers must opt in by constructing a
 * repository with their own DatabaseSync instance.  Integrating it with a
 * production migration/cutover is a separate, serialized change.
 */

export const WORKFLOW_RUNTIME_SCHEMA_VERSION = 1;

export const WORKFLOW_RUNTIME_SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS relational_workflow_runs (
  workflow_run_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL CHECK(length(trim(workspace_id)) > 0),
  session_id TEXT,
  status TEXT NOT NULL CHECK(length(trim(status)) > 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  metadata_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(metadata_schema_version > 0)
);
CREATE INDEX IF NOT EXISTS relational_workflow_runs_workspace_updated
  ON relational_workflow_runs(workspace_id, updated_at DESC, workflow_run_id DESC);

CREATE TABLE IF NOT EXISTS relational_agent_dags (
  dag_id TEXT PRIMARY KEY,
  workflow_run_id TEXT NOT NULL REFERENCES relational_workflow_runs(workflow_run_id) ON DELETE RESTRICT,
  workspace_id TEXT NOT NULL CHECK(length(trim(workspace_id)) > 0),
  status TEXT NOT NULL CHECK(length(trim(status)) > 0),
  revision INTEGER NOT NULL CHECK(revision > 0),
  state_json TEXT NOT NULL DEFAULT '{}',
  state_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(state_schema_version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  CHECK((finished_at IS NULL) OR status IN ('completed', 'failed', 'cancelled', 'rejected', 'superseded'))
);
CREATE INDEX IF NOT EXISTS relational_agent_dags_workflow ON relational_agent_dags(workflow_run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS relational_agent_dags_workspace_status ON relational_agent_dags(workspace_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS relational_agent_dag_nodes (
  dag_id TEXT NOT NULL REFERENCES relational_agent_dags(dag_id) ON DELETE CASCADE,
  node_id TEXT NOT NULL CHECK(length(trim(node_id)) > 0),
  ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
  status TEXT NOT NULL CHECK(length(trim(status)) > 0),
  agent_binding_snapshot_id TEXT,
  input_json TEXT NOT NULL DEFAULT '{}',
  input_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(input_schema_version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  PRIMARY KEY (dag_id, node_id),
  UNIQUE (dag_id, ordinal)
);
CREATE INDEX IF NOT EXISTS relational_agent_dag_nodes_status ON relational_agent_dag_nodes(dag_id, status, ordinal);

CREATE TABLE IF NOT EXISTS relational_agent_dag_edges (
  dag_id TEXT NOT NULL,
  from_node_id TEXT NOT NULL,
  to_node_id TEXT NOT NULL,
  edge_kind TEXT NOT NULL CHECK(length(trim(edge_kind)) > 0),
  join_policy TEXT,
  condition_json TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (dag_id, from_node_id, to_node_id, edge_kind),
  FOREIGN KEY (dag_id, from_node_id) REFERENCES relational_agent_dag_nodes(dag_id, node_id) ON DELETE CASCADE,
  FOREIGN KEY (dag_id, to_node_id) REFERENCES relational_agent_dag_nodes(dag_id, node_id) ON DELETE CASCADE,
  CHECK(from_node_id <> to_node_id)
);

CREATE TABLE IF NOT EXISTS relational_agent_dag_events (
  event_id TEXT PRIMARY KEY,
  dag_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence > 0),
  -- The existing append-only stream has legitimate initial events at
  -- state_revision = 0. Preserve that baseline; negative revisions remain
  -- invalid.
  state_revision INTEGER NOT NULL CHECK(state_revision >= 0),
  type TEXT NOT NULL CHECK(length(trim(type)) > 0),
  payload_json TEXT NOT NULL,
  payload_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(payload_schema_version > 0),
  idempotency_key TEXT NOT NULL CHECK(length(trim(idempotency_key)) > 0),
  lease_id TEXT,
  fencing_token INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE (dag_id, sequence),
  UNIQUE (dag_id, idempotency_key),
  FOREIGN KEY (dag_id, node_id) REFERENCES relational_agent_dag_nodes(dag_id, node_id) ON DELETE RESTRICT,
  CHECK((lease_id IS NULL AND fencing_token IS NULL) OR (lease_id IS NOT NULL AND fencing_token IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS relational_agent_dag_events_node ON relational_agent_dag_events(dag_id, node_id, sequence);

CREATE TABLE IF NOT EXISTS relational_agent_dag_leases (
  lease_id TEXT PRIMARY KEY,
  dag_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0),
  fencing_token INTEGER NOT NULL CHECK(fencing_token > 0),
  owner_id TEXT NOT NULL CHECK(length(trim(owner_id)) > 0),
  status TEXT NOT NULL CHECK(status IN ('active', 'released', 'expired')),
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT,
  UNIQUE (dag_id, node_id, generation),
  UNIQUE (dag_id, node_id, fencing_token),
  FOREIGN KEY (dag_id, node_id) REFERENCES relational_agent_dag_nodes(dag_id, node_id) ON DELETE RESTRICT
);

-- Production Agent DAG ownership is DAG-scoped (one runner owns the graph),
-- unlike node leases used by the runtime scheduler. Keep both semantics
-- explicit so an adapter never maps a graph lease to an arbitrary node.
CREATE TABLE IF NOT EXISTS relational_agent_dag_execution_leases (
  lease_id TEXT PRIMARY KEY,
  dag_id TEXT NOT NULL REFERENCES relational_agent_dags(dag_id) ON DELETE RESTRICT,
  workspace_id TEXT NOT NULL CHECK(length(trim(workspace_id)) > 0),
  fencing_token INTEGER NOT NULL CHECK(fencing_token > 0),
  owner_id TEXT NOT NULL CHECK(length(trim(owner_id)) > 0),
  status TEXT NOT NULL CHECK(status IN ('active', 'released')),
  cancel_requested_at TEXT,
  cancel_reason TEXT,
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS relational_one_active_agent_dag_execution_lease
  ON relational_agent_dag_execution_leases(dag_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS relational_agent_dag_execution_fence
  ON relational_agent_dag_execution_leases(dag_id, fencing_token);
CREATE INDEX IF NOT EXISTS relational_agent_dag_execution_expiry
  ON relational_agent_dag_execution_leases(status, expires_at);

-- Migration audit sidecar.  Runtime DTO columns remain the actual legacy
-- record/payload; this table is the only place that carries source path and
-- digest.  Keeping those concerns separate prevents a primary reader from
-- returning a backfill wrapper as a business DTO.
CREATE TABLE IF NOT EXISTS relational_workflow_legacy_sources (
  collection TEXT NOT NULL,
  source_path TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  record_json TEXT NOT NULL,
  PRIMARY KEY(collection, source_path),
  UNIQUE(collection, entity_key)
);

CREATE TABLE IF NOT EXISTS relational_agent_dag_evidence (
  evidence_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL CHECK(length(trim(workspace_id)) > 0),
  dag_id TEXT NOT NULL REFERENCES relational_agent_dags(dag_id) ON DELETE RESTRICT,
  node_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('input', 'output')),
  capture_status TEXT NOT NULL CHECK(capture_status IN ('captured', 'externalized', 'not_captured', 'corrupt')),
  content_digest TEXT,
  content_ref TEXT,
  serialized_value TEXT,
  inline_value_json TEXT,
  size_bytes INTEGER CHECK(size_bytes IS NULL OR size_bytes >= 0),
  redaction_status TEXT NOT NULL CHECK(redaction_status IN ('not_required', 'redacted', 'blocked')),
  captured_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(dag_id, content_digest),
  FOREIGN KEY (dag_id, node_id) REFERENCES relational_agent_dag_nodes(dag_id, node_id) ON DELETE RESTRICT,
  CHECK((capture_status IN ('not_captured', 'corrupt') AND content_digest IS NULL)
    OR (capture_status IN ('captured', 'externalized') AND content_digest IS NOT NULL)),
  CHECK((capture_status = 'externalized' AND serialized_value IS NOT NULL AND content_ref IS NOT NULL)
    OR (capture_status <> 'externalized'))
);
CREATE INDEX IF NOT EXISTS relational_agent_dag_evidence_node
  ON relational_agent_dag_evidence(dag_id, node_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS relational_one_active_dag_node_lease
  ON relational_agent_dag_leases(dag_id, node_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS relational_agent_dag_leases_expiry
  ON relational_agent_dag_leases(status, expires_at);

-- AgentTask and AgentMessage are orchestration facts, not runtime job
-- metadata. Keep frequently filtered identity/state fields relational and
-- preserve the complete DTO in record_json for lossless round-tripping of the
-- existing API contract during the migration period.
CREATE TABLE IF NOT EXISTS relational_agent_tasks (
  task_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL CHECK(length(trim(workspace_id)) > 0),
  dag_id TEXT NOT NULL REFERENCES relational_agent_dags(dag_id) ON DELETE RESTRICT,
  dag_run_id TEXT,
  node_id TEXT NOT NULL,
  parent_task_id TEXT REFERENCES relational_agent_tasks(task_id) ON DELETE RESTRICT,
  depth INTEGER NOT NULL CHECK(depth >= 0),
  status TEXT NOT NULL CHECK(length(trim(status)) > 0),
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  assigned_agent_run_id TEXT REFERENCES relational_agent_runs(agent_run_id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL,
  record_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS relational_agent_tasks_dag_status
  ON relational_agent_tasks(dag_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS relational_agent_messages (
  message_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL CHECK(length(trim(workspace_id)) > 0),
  dag_id TEXT NOT NULL REFERENCES relational_agent_dags(dag_id) ON DELETE RESTRICT,
  dag_run_id TEXT,
  task_id TEXT NOT NULL REFERENCES relational_agent_tasks(task_id) ON DELETE RESTRICT,
  message_type TEXT NOT NULL CHECK(length(trim(message_type)) > 0),
  from_agent_run_id TEXT REFERENCES relational_agent_runs(agent_run_id) ON DELETE RESTRICT,
  to_agent_run_id TEXT REFERENCES relational_agent_runs(agent_run_id) ON DELETE RESTRICT,
  correlation_id TEXT NOT NULL,
  causation_id TEXT,
  idempotency_key TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  artifact_refs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS relational_agent_messages_dag_created
  ON relational_agent_messages(dag_id, created_at, message_id);

CREATE TABLE IF NOT EXISTS relational_agent_results (
  result_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES relational_agent_tasks(task_id) ON DELETE RESTRICT,
  agent_run_id TEXT NOT NULL REFERENCES relational_agent_runs(agent_run_id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK(status IN ('completed', 'blocked', 'failed', 'cancelled')),
  summary TEXT NOT NULL,
  output_json TEXT NOT NULL DEFAULT '{}',
  artifact_refs_json TEXT NOT NULL DEFAULT '[]',
  verification_json TEXT NOT NULL DEFAULT '{}',
  error_code TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (task_id, agent_run_id)
);
CREATE INDEX IF NOT EXISTS relational_agent_results_task_created
  ON relational_agent_results(task_id, created_at DESC);

-- Human gate records carry richer orchestration fields than the compact
-- runtime gate projection. This side table keeps the existing gate table
-- stable while preserving the complete AgentDagGateRecord DTO.
CREATE TABLE IF NOT EXISTS relational_agent_dag_gate_context (
  gate_id TEXT PRIMARY KEY REFERENCES relational_agent_dag_gates(gate_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES relational_agent_tasks(task_id) ON DELETE RESTRICT,
  category TEXT,
  prompt TEXT NOT NULL,
  input_schema_json TEXT NOT NULL DEFAULT '{}',
  auto_resume INTEGER NOT NULL CHECK(auto_resume IN (0, 1)),
  record_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS relational_agent_dag_gates (
  gate_id TEXT PRIMARY KEY,
  dag_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  gate_type TEXT NOT NULL CHECK(length(trim(gate_type)) > 0),
  status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decision_json TEXT,
  idempotency_key TEXT NOT NULL CHECK(length(trim(idempotency_key)) > 0),
  requested_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  UNIQUE (dag_id, idempotency_key),
  FOREIGN KEY (dag_id, node_id) REFERENCES relational_agent_dag_nodes(dag_id, node_id) ON DELETE RESTRICT,
  CHECK((status = 'pending' AND resolved_at IS NULL) OR (status <> 'pending' AND resolved_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS relational_agent_dag_gates_pending ON relational_agent_dag_gates(dag_id, status, requested_at);

CREATE TABLE IF NOT EXISTS relational_agent_runs (
  agent_run_id TEXT PRIMARY KEY,
  workflow_run_id TEXT REFERENCES relational_workflow_runs(workflow_run_id) ON DELETE RESTRICT,
  dag_id TEXT,
  node_id TEXT,
  workspace_id TEXT NOT NULL CHECK(length(trim(workspace_id)) > 0),
  parent_agent_run_id TEXT REFERENCES relational_agent_runs(agent_run_id) ON DELETE RESTRICT,
  attempt INTEGER NOT NULL CHECK(attempt > 0),
  kind TEXT NOT NULL CHECK(length(trim(kind)) > 0),
  status TEXT NOT NULL CHECK(length(trim(status)) > 0),
  binding_snapshot_id TEXT,
  input_digest TEXT CHECK(input_digest IS NULL OR (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*')),
  output_digest TEXT CHECK(output_digest IS NULL OR (length(output_digest) = 64 AND output_digest NOT GLOB '*[^0-9a-f]*')),
  error_code TEXT,
  error_message TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE (workflow_run_id, dag_id, node_id, attempt),
  FOREIGN KEY (dag_id, node_id) REFERENCES relational_agent_dag_nodes(dag_id, node_id) ON DELETE RESTRICT,
  CHECK((dag_id IS NULL AND node_id IS NULL) OR (dag_id IS NOT NULL AND node_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS relational_agent_runs_workflow ON relational_agent_runs(workflow_run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS relational_agent_runs_status ON relational_agent_runs(workspace_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS relational_agent_run_events (
  event_id TEXT PRIMARY KEY,
  agent_run_id TEXT NOT NULL REFERENCES relational_agent_runs(agent_run_id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK(sequence > 0),
  type TEXT NOT NULL CHECK(length(trim(type)) > 0),
  payload_json TEXT NOT NULL,
  payload_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(payload_schema_version > 0),
  idempotency_key TEXT NOT NULL CHECK(length(trim(idempotency_key)) > 0),
  created_at TEXT NOT NULL,
  UNIQUE (agent_run_id, sequence),
  UNIQUE (agent_run_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS relational_node_runs (
  node_run_id TEXT PRIMARY KEY,
  workflow_run_id TEXT NOT NULL REFERENCES relational_workflow_runs(workflow_run_id) ON DELETE RESTRICT,
  dag_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK(attempt > 0),
  status TEXT NOT NULL CHECK(length(trim(status)) > 0),
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE (workflow_run_id, dag_id, node_id, attempt),
  FOREIGN KEY (dag_id, node_id) REFERENCES relational_agent_dag_nodes(dag_id, node_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS relational_runtime_workers (
  worker_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK(length(trim(status)) > 0),
  capacity INTEGER NOT NULL CHECK(capacity >= 0),
  last_heartbeat_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS relational_runtime_jobs (
  job_id TEXT PRIMARY KEY,
  node_run_id TEXT NOT NULL REFERENCES relational_node_runs(node_run_id) ON DELETE RESTRICT,
  workflow_run_id TEXT NOT NULL REFERENCES relational_workflow_runs(workflow_run_id) ON DELETE RESTRICT,
  dag_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  dispatch_sequence INTEGER NOT NULL CHECK(dispatch_sequence > 0),
  status TEXT NOT NULL CHECK(length(trim(status)) > 0),
  provider_request_id TEXT,
  external_idempotency_key TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  payload_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(payload_schema_version > 0),
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE (workflow_run_id, node_run_id, dispatch_sequence),
  UNIQUE (external_idempotency_key),
  FOREIGN KEY (dag_id, node_id) REFERENCES relational_agent_dag_nodes(dag_id, node_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS relational_runtime_jobs_dispatch ON relational_runtime_jobs(status, created_at);

CREATE TABLE IF NOT EXISTS relational_worker_leases (
  lease_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES relational_runtime_jobs(job_id) ON DELETE RESTRICT,
  worker_id TEXT NOT NULL REFERENCES relational_runtime_workers(worker_id) ON DELETE RESTRICT,
  generation INTEGER NOT NULL CHECK(generation > 0),
  fencing_token INTEGER NOT NULL CHECK(fencing_token > 0),
  status TEXT NOT NULL CHECK(status IN ('active', 'released', 'expired')),
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT,
  UNIQUE (job_id, generation),
  UNIQUE (job_id, fencing_token)
);
CREATE UNIQUE INDEX IF NOT EXISTS relational_one_active_worker_lease
  ON relational_worker_leases(job_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS relational_worker_leases_worker ON relational_worker_leases(worker_id, status, expires_at);

CREATE TABLE IF NOT EXISTS relational_worker_evidence (
  evidence_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES relational_runtime_jobs(job_id) ON DELETE RESTRICT,
  agent_run_id TEXT REFERENCES relational_agent_runs(agent_run_id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(length(trim(kind)) > 0),
  digest TEXT CHECK(digest IS NULL OR (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*')),
  payload_json TEXT NOT NULL DEFAULT '{}',
  payload_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(payload_schema_version > 0),
  idempotency_key TEXT NOT NULL CHECK(length(trim(idempotency_key)) > 0),
  created_at TEXT NOT NULL,
  UNIQUE (job_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS relational_worker_evidence_job ON relational_worker_evidence(job_id, created_at);

CREATE TABLE IF NOT EXISTS relational_runtime_event_cursors (
  cursor_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES relational_runtime_jobs(job_id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK(length(trim(source_kind)) > 0),
  source_event_id TEXT NOT NULL CHECK(length(trim(source_event_id)) > 0),
  source_sequence INTEGER,
  received_at TEXT NOT NULL,
  payload_digest TEXT,
  UNIQUE (job_id, source_kind, source_event_id)
);

CREATE TABLE IF NOT EXISTS relational_runtime_human_gates (
  gate_id TEXT PRIMARY KEY,
  job_id TEXT REFERENCES relational_runtime_jobs(job_id) ON DELETE RESTRICT,
  node_run_id TEXT REFERENCES relational_node_runs(node_run_id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decision_json TEXT,
  requested_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  CHECK(job_id IS NOT NULL OR node_run_id IS NOT NULL),
  CHECK((status = 'pending' AND resolved_at IS NULL) OR (status <> 'pending' AND resolved_at IS NOT NULL))
);

CREATE TRIGGER IF NOT EXISTS relational_agent_dag_events_no_update
BEFORE UPDATE ON relational_agent_dag_events BEGIN SELECT RAISE(ABORT, 'agent dag events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_agent_dag_events_no_delete
BEFORE DELETE ON relational_agent_dag_events BEGIN SELECT RAISE(ABORT, 'agent dag events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_agent_run_events_no_update
BEFORE UPDATE ON relational_agent_run_events BEGIN SELECT RAISE(ABORT, 'agent run events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_agent_run_events_no_delete
BEFORE DELETE ON relational_agent_run_events BEGIN SELECT RAISE(ABORT, 'agent run events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_worker_evidence_no_update
BEFORE UPDATE ON relational_worker_evidence BEGIN SELECT RAISE(ABORT, 'worker evidence is append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_worker_evidence_no_delete
BEFORE DELETE ON relational_worker_evidence BEGIN SELECT RAISE(ABORT, 'worker evidence is append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_agent_dag_evidence_no_update
BEFORE UPDATE ON relational_agent_dag_evidence BEGIN SELECT RAISE(ABORT, 'agent dag evidence is append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_agent_dag_evidence_no_delete
BEFORE DELETE ON relational_agent_dag_evidence BEGIN SELECT RAISE(ABORT, 'agent dag evidence is append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_agent_messages_no_update
BEFORE UPDATE ON relational_agent_messages BEGIN SELECT RAISE(ABORT, 'agent messages are append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_agent_messages_no_delete
BEFORE DELETE ON relational_agent_messages BEGIN SELECT RAISE(ABORT, 'agent messages are append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_agent_results_no_update
BEFORE UPDATE ON relational_agent_results BEGIN SELECT RAISE(ABORT, 'agent results are append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_agent_results_no_delete
BEFORE DELETE ON relational_agent_results BEGIN SELECT RAISE(ABORT, 'agent results are append-only'); END;
`;

/** Apply this isolated schema to a connection with FK enforcement enabled. */
export function installWorkflowRuntimeSchema(database: { exec(sql: string): void }): void {
  database.exec(WORKFLOW_RUNTIME_SCHEMA_SQL);
}

/**
 * Append-only extension for legacy runtime state whose lifecycle is richer
 * than the original Phase 3 projection tables.  The original workflow:0003
 * SQL must remain immutable because its checksum is already persisted.
 */
export const WORKFLOW_RUNTIME_PRIMARY_EXTENSION_SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS relational_worker_lease_records (
  lease_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL CHECK(length(trim(job_id)) > 0),
  worker_id TEXT NOT NULL CHECK(length(trim(worker_id)) > 0),
  run_id TEXT NOT NULL CHECK(length(trim(run_id)) > 0),
  node_run_id TEXT NOT NULL CHECK(length(trim(node_run_id)) > 0),
  target_kind TEXT NOT NULL CHECK(length(trim(target_kind)) > 0),
  status TEXT NOT NULL CHECK(length(trim(status)) > 0),
  container_id TEXT,
  acquired_at TEXT NOT NULL,
  last_heartbeat_at TEXT,
  expires_at TEXT,
  released_at TEXT,
  release_reason TEXT,
  last_error TEXT,
  execution_ref_json TEXT,
  cleanup_json TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version > 0),
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_worker_lease_records_run
  ON relational_worker_lease_records(run_id, acquired_at, lease_id);
CREATE INDEX IF NOT EXISTS relational_worker_lease_records_job_status
  ON relational_worker_lease_records(job_id, status);
CREATE INDEX IF NOT EXISTS relational_worker_lease_records_worker_status
  ON relational_worker_lease_records(worker_id, status);

CREATE TABLE IF NOT EXISTS relational_runtime_event_cursor_records (
  job_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL CHECK(length(trim(run_id)) > 0),
  node_run_id TEXT NOT NULL CHECK(length(trim(node_run_id)) > 0),
  last_sequence INTEGER NOT NULL CHECK(last_sequence >= 0),
  terminal_event_id TEXT,
  applied_idempotency_keys_json TEXT NOT NULL DEFAULT '[]',
  ignored_event_count INTEGER NOT NULL CHECK(ignored_event_count >= 0),
  updated_at TEXT NOT NULL,
  record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version > 0),
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_runtime_event_cursor_records_run
  ON relational_runtime_event_cursor_records(run_id, updated_at, job_id);

CREATE TABLE IF NOT EXISTS relational_runtime_human_gate_records (
  gate_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('approval', 'human_input')),
  lifecycle_status TEXT NOT NULL CHECK(length(trim(lifecycle_status)) > 0),
  transport TEXT NOT NULL CHECK(length(trim(transport)) > 0),
  run_id TEXT NOT NULL CHECK(length(trim(run_id)) > 0),
  node_run_id TEXT NOT NULL CHECK(length(trim(node_run_id)) > 0),
  job_id TEXT NOT NULL CHECK(length(trim(job_id)) > 0),
  worker_id TEXT,
  summary TEXT NOT NULL,
  input_schema_json TEXT,
  request_payload_json TEXT,
  response_payload_json TEXT,
  requested_at TEXT NOT NULL,
  suspended_at TEXT,
  resolved_at TEXT,
  control_id TEXT,
  last_error TEXT,
  record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version > 0),
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_runtime_human_gate_records_run
  ON relational_runtime_human_gate_records(run_id, requested_at, gate_id);
CREATE INDEX IF NOT EXISTS relational_runtime_human_gate_records_node_status
  ON relational_runtime_human_gate_records(node_run_id, lifecycle_status);
`;

export function installWorkflowRuntimePrimaryExtensionSchema(database: { exec(sql: string): void }): void {
  database.exec(WORKFLOW_RUNTIME_PRIMARY_EXTENSION_SCHEMA_SQL);
}

/**
 * Cross-scheduler authority is intentionally an additive migration.  DAG
 * execution leases protect one graph, while this table protects the logical
 * workflow (usually a root Session) from being claimed by both the canonical
 * AgentDagRunner and the legacy RuntimeEngine at the same time.
 */
export const WORKFLOW_AUTHORITY_CLAIM_SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS relational_workflow_authority_claims (
  claim_id TEXT PRIMARY KEY,
  workflow_key TEXT NOT NULL CHECK(length(trim(workflow_key)) > 0),
  workspace_id TEXT NOT NULL CHECK(length(trim(workspace_id)) > 0),
  authority TEXT NOT NULL CHECK(length(trim(authority)) > 0),
  target_id TEXT NOT NULL CHECK(length(trim(target_id)) > 0),
  owner_id TEXT NOT NULL CHECK(length(trim(owner_id)) > 0),
  fencing_token INTEGER NOT NULL CHECK(fencing_token > 0),
  status TEXT NOT NULL CHECK(status IN ('active', 'released', 'expired')),
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT,
  release_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS relational_workflow_authority_one_active
  ON relational_workflow_authority_claims(workspace_id, workflow_key) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS relational_workflow_authority_fence
  ON relational_workflow_authority_claims(workspace_id, workflow_key, fencing_token);
CREATE INDEX IF NOT EXISTS relational_workflow_authority_expiry
  ON relational_workflow_authority_claims(status, expires_at);
`;

export function installWorkflowAuthorityClaimSchema(database: { exec(sql: string): void }): void {
  database.exec(WORKFLOW_AUTHORITY_CLAIM_SCHEMA_SQL);
}

/**
 * Agent results are immutable once produced, except that a downstream
 * Reviewer may authoritatively attach its verification envelope.  This is a
 * separate migration because the workflow:0003 checksum is already durable.
 */
export const WORKFLOW_AGENT_RESULT_VERIFICATION_SCHEMA_SQL = `
DROP TRIGGER IF EXISTS relational_agent_results_no_update;
CREATE TRIGGER relational_agent_results_no_update
BEFORE UPDATE ON relational_agent_results
WHEN NEW.result_id IS NOT OLD.result_id
  OR NEW.task_id IS NOT OLD.task_id
  OR NEW.agent_run_id IS NOT OLD.agent_run_id
  OR NEW.status IS NOT OLD.status
  OR NEW.summary IS NOT OLD.summary
  OR NEW.output_json IS NOT OLD.output_json
  OR NEW.artifact_refs_json IS NOT OLD.artifact_refs_json
  OR NEW.error_code IS NOT OLD.error_code
  OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'agent results are immutable except verification'); END;
`;

export function installWorkflowAgentResultVerificationSchema(database: { exec(sql: string): void }): void {
  database.exec(WORKFLOW_AGENT_RESULT_VERIFICATION_SCHEMA_SQL);
}

export const WORKFLOW_AGENT_RESULT_PARTIAL_SCHEMA_DESCRIPTOR =
  "workflow agent result partial status v1";

export function installWorkflowAgentResultPartialSchema(database: {
  exec(sql: string): void;
  prepare(sql: string): { get(...parameters: unknown[]): unknown };
}): void {
  const row = database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='relational_agent_results'").get();
  const tableSql = row && typeof row === "object" && !Array.isArray(row)
    ? String((row as { sql?: unknown }).sql || "")
    : "";
  if (!tableSql || /'partial'/u.test(tableSql)) return;
  database.exec(`
DROP TRIGGER IF EXISTS relational_agent_results_no_update;
DROP TRIGGER IF EXISTS relational_agent_results_no_delete;
DROP INDEX IF EXISTS relational_agent_results_task_created;
ALTER TABLE relational_agent_results RENAME TO relational_agent_results_partial_upgrade;
CREATE TABLE relational_agent_results (
  result_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES relational_agent_tasks(task_id) ON DELETE RESTRICT,
  agent_run_id TEXT NOT NULL REFERENCES relational_agent_runs(agent_run_id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK(status IN ('completed', 'partial', 'blocked', 'failed', 'cancelled')),
  summary TEXT NOT NULL,
  output_json TEXT NOT NULL DEFAULT '{}',
  artifact_refs_json TEXT NOT NULL DEFAULT '[]',
  verification_json TEXT NOT NULL DEFAULT '{}',
  error_code TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (task_id, agent_run_id)
);
INSERT INTO relational_agent_results(result_id,task_id,agent_run_id,status,summary,output_json,artifact_refs_json,verification_json,error_code,created_at)
  SELECT result_id,task_id,agent_run_id,status,summary,output_json,artifact_refs_json,verification_json,error_code,created_at
  FROM relational_agent_results_partial_upgrade;
DROP TABLE relational_agent_results_partial_upgrade;
CREATE INDEX relational_agent_results_task_created
  ON relational_agent_results(task_id, created_at DESC);
CREATE TRIGGER relational_agent_results_no_delete
BEFORE DELETE ON relational_agent_results BEGIN SELECT RAISE(ABORT, 'agent results are append-only'); END;
`);
  installWorkflowAgentResultVerificationSchema(database);
}

/**
 * Durable in-flight DAG budget reservations.  `reserved_*` protects admission
 * while a node is running; `actual_*` is an audit projection written when the
 * reservation is committed.  Committed rows are deliberately not counted as
 * active capacity: the DAG's budget_usage remains the canonical consumed
 * counter and is updated by the runner from provider evidence.
 */
export const WORKFLOW_AGENT_DAG_BUDGET_RESERVATION_SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS relational_agent_dag_budget_reservations (
  reservation_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL CHECK(length(trim(workspace_id)) > 0),
  dag_id TEXT NOT NULL REFERENCES relational_agent_dags(dag_id) ON DELETE RESTRICT,
  owner_id TEXT NOT NULL CHECK(length(trim(owner_id)) > 0),
  idempotency_key TEXT NOT NULL CHECK(length(trim(idempotency_key)) > 0),
  node_id TEXT,
  execution_generation INTEGER,
  claimed_at TEXT,
  dispatched_at TEXT,
  dispatch_binding_json TEXT,
  status TEXT NOT NULL CHECK(status IN ('reserved', 'committed', 'released', 'expired')),
  reserved_agent_runs INTEGER NOT NULL CHECK(reserved_agent_runs >= 0),
  reserved_tool_rounds INTEGER NOT NULL CHECK(reserved_tool_rounds >= 0),
  reserved_runtime_seconds INTEGER NOT NULL CHECK(reserved_runtime_seconds >= 0),
  reserved_tokens INTEGER NOT NULL CHECK(reserved_tokens >= 0),
  reserved_cost_usd REAL NOT NULL DEFAULT 0 CHECK(reserved_cost_usd >= 0),
  actual_agent_runs INTEGER,
  actual_tool_rounds INTEGER,
  actual_runtime_seconds INTEGER,
  actual_tokens INTEGER,
  actual_cost_usd REAL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  committed_at TEXT,
  released_at TEXT,
  release_reason TEXT,
  UNIQUE(dag_id, idempotency_key),
  CHECK(actual_agent_runs IS NULL OR actual_agent_runs >= 0),
  CHECK(actual_tool_rounds IS NULL OR actual_tool_rounds >= 0),
  CHECK(actual_runtime_seconds IS NULL OR actual_runtime_seconds >= 0),
  CHECK(actual_tokens IS NULL OR actual_tokens >= 0),
  CHECK(actual_cost_usd IS NULL OR actual_cost_usd >= 0),
  CHECK((status = 'reserved' AND committed_at IS NULL AND released_at IS NULL)
    OR (status = 'committed' AND committed_at IS NOT NULL)
    OR (status IN ('released', 'expired') AND released_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS relational_agent_dag_budget_reservations_active
  ON relational_agent_dag_budget_reservations(dag_id, status, expires_at);
CREATE INDEX IF NOT EXISTS relational_agent_dag_budget_reservations_expiry
  ON relational_agent_dag_budget_reservations(status, expires_at);
`;

// Keep the existing workflow:0021 ledger checksum stable for deployed
// relational-primary profiles. New columns belong in a new migration entry.
export const WORKFLOW_AGENT_DAG_BUDGET_RESERVATION_SCHEMA_V1_SQL =
  WORKFLOW_AGENT_DAG_BUDGET_RESERVATION_SCHEMA_SQL
    .replace("  dispatch_binding_json TEXT,\n", "")
    .replace("  reserved_cost_usd REAL NOT NULL DEFAULT 0 CHECK(reserved_cost_usd >= 0),\n", "")
    .replace("  actual_cost_usd REAL,\n", "")
    .replace("  CHECK(actual_cost_usd IS NULL OR actual_cost_usd >= 0),\n", "");
export const WORKFLOW_AGENT_DAG_DISPATCH_BINDING_SCHEMA_DESCRIPTOR =
  "workflow agent DAG dispatch binding column v1";
export const WORKFLOW_AGENT_DAG_BUDGET_COST_SCHEMA_DESCRIPTOR =
  "workflow agent DAG budget cost reservation v1";

export function installWorkflowAgentDagBudgetReservationSchema(database: { exec(sql: string): void }): void {
  database.exec(WORKFLOW_AGENT_DAG_BUDGET_RESERVATION_SCHEMA_SQL);
  const columns = new Set((database as unknown as { prepare(sql: string): { all(...parameters: unknown[]): unknown[] } })
    .prepare("PRAGMA table_info(relational_agent_dag_budget_reservations)").all()
    .map((row) => String((row as { name?: unknown }).name)));
  for (const [name, definition] of [
    ["node_id", "TEXT"],
    ["execution_generation", "INTEGER"],
    ["claimed_at", "TEXT"],
    ["dispatched_at", "TEXT"],
    ["dispatch_binding_json", "TEXT"],
    ["reserved_cost_usd", "REAL NOT NULL DEFAULT 0"],
    ["actual_cost_usd", "REAL"],
  ] as const) {
    if (!columns.has(name)) database.exec(`ALTER TABLE relational_agent_dag_budget_reservations ADD COLUMN ${name} ${definition}`);
  }
}

/** Keep immutable after workflow:0018 is applied. */
export const WORKFLOW_INTERNAL_DAG_PLACEHOLDER_REPAIR_DESCRIPTOR =
  "workflow retained event parent placeholder marker repair v1";

/**
 * The first retention backfill marked the parent workflow row but omitted the
 * same marker from its minimal DAG envelope. Add the marker only when both
 * sides match that exact historical shape; unrelated malformed DAG envelopes
 * remain visible to the runtime compatibility gate.
 */
export function repairWorkflowInternalDagPlaceholderMarkers(database: {
  prepare(sql: string): {
    all(...parameters: readonly unknown[]): readonly unknown[];
    run(...parameters: readonly unknown[]): unknown;
  };
}): number {
  const rows = database.prepare(`SELECT d.dag_id, d.state_json, w.metadata_json
    FROM relational_agent_dags d
    JOIN relational_workflow_runs w ON w.workflow_run_id = d.workflow_run_id
    ORDER BY d.dag_id`).all();
  const update = database.prepare("UPDATE relational_agent_dags SET state_json=? WHERE dag_id=? AND state_json=?");
  let repaired = 0;
  for (const value of rows) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    if (typeof row.state_json !== "string" || typeof row.metadata_json !== "string") continue;
    let state: Record<string, unknown> | null = null;
    let metadata: Record<string, unknown> | null = null;
    try {
      const parsedState = JSON.parse(row.state_json) as unknown;
      const parsedMetadata = JSON.parse(row.metadata_json) as unknown;
      state = parsedState && typeof parsedState === "object" && !Array.isArray(parsedState) ? parsedState as Record<string, unknown> : null;
      metadata = parsedMetadata && typeof parsedMetadata === "object" && !Array.isArray(parsedMetadata) ? parsedMetadata as Record<string, unknown> : null;
    } catch {
      continue;
    }
    if (!state || metadata?.legacy_placeholder !== true || state.legacy_placeholder === true ||
        state.dag_id !== row.dag_id || typeof state.status === "string" || typeof state.workspace_id === "string" ||
        !Array.isArray(state.nodes) || !Array.isArray(state.edges)) continue;
    const next = JSON.stringify({ legacy_placeholder: true, ...state });
    const result = update.run(next, row.dag_id, row.state_json) as { changes?: number | bigint };
    repaired += Number(result.changes || 0);
  }
  return repaired;
}
