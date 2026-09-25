/**
 * Append-only extension for workflow records that predate the core DAG/runtime
 * schema.  Core tables remain unchanged: this migration is intentionally
 * additive so an already-applied workflow:0003 checksum never changes.
 */
export const WORKFLOW_LEGACY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS relational_dag_proposals (
  proposal_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  mission_id TEXT,
  status TEXT NOT NULL,
  source_message_id TEXT,
  source_revision INTEGER,
  source_option TEXT,
  compiled_agent_dag_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  record_json TEXT NOT NULL,
  UNIQUE(session_id, proposal_id)
);
CREATE INDEX IF NOT EXISTS relational_dag_proposals_session_updated
  ON relational_dag_proposals(session_id, updated_at DESC, proposal_id DESC);

CREATE TABLE IF NOT EXISTS relational_run_plans (
  run_id TEXT PRIMARY KEY,
  workspace_id TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_run_plans_workspace_created
  ON relational_run_plans(workspace_id, created_at DESC, run_id DESC);

CREATE TABLE IF NOT EXISTS relational_run_plan_initial (
  run_id TEXT PRIMARY KEY,
  workspace_id TEXT,
  created_at TEXT NOT NULL,
  record_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS relational_run_routes (
  run_id TEXT PRIMARY KEY,
  route_kind TEXT,
  created_at TEXT NOT NULL,
  record_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS relational_run_initialization (
  run_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  record_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS relational_dag_patches (
  patch_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_dag_patches_session_created
  ON relational_dag_patches(session_id, created_at, patch_id);

CREATE TABLE IF NOT EXISTS relational_agent_dag_state_edits (
  edit_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  dag_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_agent_dag_state_edits_dag_created
  ON relational_agent_dag_state_edits(dag_id, created_at, edit_id);

CREATE TABLE IF NOT EXISTS relational_node_handoffs (
  handoff_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  node_run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_node_handoffs_run_created
  ON relational_node_handoffs(run_id, created_at, handoff_id);

CREATE TABLE IF NOT EXISTS relational_agent_teams (
  team_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_agent_teams_workspace_status
  ON relational_agent_teams(workspace_id, status, updated_at DESC, team_id);

CREATE TRIGGER IF NOT EXISTS relational_node_handoffs_no_update
BEFORE UPDATE ON relational_node_handoffs BEGIN SELECT RAISE(ABORT, 'node handoffs are append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_node_handoffs_no_delete
BEFORE DELETE ON relational_node_handoffs BEGIN SELECT RAISE(ABORT, 'node handoffs are append-only'); END;
`;

export function installWorkflowLegacySchema(database: { exec(sql: string): void }): void {
  database.exec(WORKFLOW_LEGACY_SCHEMA_SQL);
}
