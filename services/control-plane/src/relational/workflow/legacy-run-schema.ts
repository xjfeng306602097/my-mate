/** Additive schema for the historical `runs` and `events` JSON roots.
 *
 * The complete DTO is retained in record_json for lossless compatibility;
 * identity, ordering and workspace fields are indexed relationally.  Events
 * are immutable facts and are protected by append-only triggers.
 */
export const WORKFLOW_LEGACY_RUN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS relational_runs (
  run_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  last_event_id TEXT,
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relational_runs_workspace_created
  ON relational_runs(workspace_id, created_at DESC, run_id DESC);

CREATE TABLE IF NOT EXISTS relational_events (
  event_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES relational_runs(run_id) ON DELETE RESTRICT,
  run_sequence INTEGER NOT NULL CHECK(run_sequence > 0),
  idempotency_key TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  record_json TEXT NOT NULL,
  UNIQUE(run_id, run_sequence),
  UNIQUE(run_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS relational_events_run_sequence
  ON relational_events(run_id, run_sequence ASC, created_at ASC, event_id ASC);
CREATE TRIGGER IF NOT EXISTS relational_events_no_update
BEFORE UPDATE ON relational_events BEGIN SELECT RAISE(ABORT, 'run events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS relational_events_no_delete
BEFORE DELETE ON relational_events BEGIN SELECT RAISE(ABORT, 'run events are append-only'); END;
`;

export function installWorkflowLegacyRunSchema(database: { exec(sql: string): void }): void {
  database.exec(WORKFLOW_LEGACY_RUN_SCHEMA_SQL);
}
