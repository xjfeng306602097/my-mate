-- Relational storage kernel.  Domain tables are deliberately introduced by
-- later, append-only migrations; this migration is safe to apply to an
-- existing json_records database without changing any active store behavior.

CREATE TABLE IF NOT EXISTS schema_migrations (
  migration_id TEXT PRIMARY KEY NOT NULL,
  checksum TEXT NOT NULL CHECK(length(checksum) = 64),
  applied_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL CHECK(duration_ms >= 0),
  app_version TEXT
);

CREATE TABLE IF NOT EXISTS data_migration_runs (
  migration_run_id TEXT PRIMARY KEY NOT NULL,
  domain TEXT NOT NULL CHECK(length(domain) > 0),
  operation TEXT NOT NULL CHECK(operation IN ('backfill', 'shadow_compare', 'cutover', 'rollback', 'repair')),
  status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'rolled_back', 'cancelled')),
  source_digest TEXT CHECK(source_digest IS NULL OR length(source_digest) = 64),
  target_digest TEXT CHECK(target_digest IS NULL OR length(target_digest) = 64),
  source_count INTEGER NOT NULL DEFAULT 0 CHECK(source_count >= 0),
  target_count INTEGER NOT NULL DEFAULT 0 CHECK(target_count >= 0),
  reader_version TEXT,
  error_code TEXT,
  error_detail TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS data_migration_runs_domain_started_idx
  ON data_migration_runs(domain, started_at DESC);

CREATE TABLE IF NOT EXISTS data_migration_items (
  migration_run_id TEXT NOT NULL REFERENCES data_migration_runs(migration_run_id) ON DELETE CASCADE,
  entity_key TEXT NOT NULL,
  source_digest TEXT CHECK(source_digest IS NULL OR length(source_digest) = 64),
  target_digest TEXT CHECK(target_digest IS NULL OR length(target_digest) = 64),
  status TEXT NOT NULL CHECK(status IN ('pending', 'migrated', 'matched', 'mismatched', 'skipped', 'failed', 'quarantined')),
  mismatch_paths_json TEXT,
  error_code TEXT,
  error_detail TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1 CHECK(attempts >= 1),
  PRIMARY KEY (migration_run_id, entity_key)
);

CREATE INDEX IF NOT EXISTS data_migration_items_status_idx
  ON data_migration_items(migration_run_id, status, entity_key);

CREATE TABLE IF NOT EXISTS domain_cutovers (
  domain TEXT PRIMARY KEY NOT NULL CHECK(length(domain) > 0),
  phase TEXT NOT NULL CHECK(phase IN ('json_primary', 'backfill', 'shadow', 'relational_primary', 'relational_only', 'compatibility_removed')),
  primary_source TEXT NOT NULL CHECK(primary_source IN ('json_records', 'relational')),
  watermark TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  CHECK(
    (phase IN ('json_primary', 'backfill', 'shadow') AND primary_source = 'json_records') OR
    (phase IN ('relational_primary', 'relational_only', 'compatibility_removed') AND primary_source = 'relational')
  )
);

CREATE TABLE IF NOT EXISTS projection_checkpoints (
  projection_name TEXT NOT NULL,
  scope_key TEXT NOT NULL DEFAULT '',
  source_sequence TEXT NOT NULL,
  source_digest TEXT CHECK(source_digest IS NULL OR length(source_digest) = 64),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (projection_name, scope_key)
);

CREATE TABLE IF NOT EXISTS storage_health_samples (
  sample_id TEXT PRIMARY KEY NOT NULL,
  sampled_at TEXT NOT NULL,
  integrity_status TEXT NOT NULL CHECK(integrity_status IN ('ok', 'failed')),
  integrity_detail TEXT,
  foreign_key_violations INTEGER NOT NULL CHECK(foreign_key_violations >= 0),
  page_count INTEGER NOT NULL CHECK(page_count >= 0),
  page_size INTEGER NOT NULL CHECK(page_size >= 0),
  freelist_count INTEGER NOT NULL CHECK(freelist_count >= 0),
  wal_log_pages INTEGER,
  wal_checkpointed_pages INTEGER,
  migration_status TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS storage_health_samples_sampled_idx
  ON storage_health_samples(sampled_at DESC);

CREATE TABLE IF NOT EXISTS compatibility_usage (
  compatibility_key TEXT PRIMARY KEY NOT NULL,
  read_count INTEGER NOT NULL DEFAULT 0 CHECK(read_count >= 0),
  write_count INTEGER NOT NULL DEFAULT 0 CHECK(write_count >= 0),
  first_used_at TEXT,
  last_used_at TEXT,
  last_reader_version TEXT,
  last_writer_version TEXT
);
