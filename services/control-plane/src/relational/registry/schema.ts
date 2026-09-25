import type { RelationalDatabase } from "../../db/sqlite-database.js";

export interface RegistrySchemaDatabase {
  exec(sql: string): void;
  prepare(sql: string): { run(...parameters: readonly unknown[]): unknown; get(...parameters: readonly unknown[]): unknown; all(...parameters: readonly unknown[]): readonly unknown[] };
}

/** Registry schema is intentionally independent from the core 0001 migration. */
export const REGISTRY_SCHEMA_VERSION = 2;

export const REGISTRY_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS registry_schema_meta (
      schema_version INTEGER PRIMARY KEY NOT NULL,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspaces (
      workspace_id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_members (
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      principal_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      principal_type TEXT NOT NULL CHECK(principal_type IN ('user', 'service', 'development')),
      role TEXT NOT NULL CHECK(role IN ('owner', 'admin', 'operator', 'viewer')),
      status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, principal_id)
    );
    CREATE TABLE IF NOT EXISTS local_projects (
      project_id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
      desktop_instance_id TEXT NOT NULL,
      capability_digest TEXT NOT NULL CHECK(length(capability_digest) = 64),
      root_path TEXT NOT NULL,
      root_fingerprint TEXT NOT NULL CHECK(length(root_fingerprint) = 64),
      name TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL CHECK(status IN ('active', 'archived', 'unavailable')),
      default_output_relative_path TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      metadata_schema_version INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS local_projects_workspace_updated_idx ON local_projects(workspace_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS workspace_bindings (
      binding_id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
      session_id TEXT NOT NULL,
      desktop_instance_id TEXT NOT NULL,
      capability_digest TEXT NOT NULL CHECK(length(capability_digest) = 64),
      root_path TEXT NOT NULL,
      root_fingerprint TEXT NOT NULL CHECK(length(root_fingerprint) = 64),
      display_name TEXT NOT NULL,
      access TEXT NOT NULL CHECK(access IN ('snapshot-read', 'sandbox-write')),
      scope TEXT NOT NULL CHECK(scope IN ('run', 'session', 'persistent')),
      status TEXT NOT NULL CHECK(status IN ('active', 'expired', 'revoked', 'invalid')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT,
      last_validated_at TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      metadata_schema_version INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS workspace_bindings_session_status_idx ON workspace_bindings(session_id, status, updated_at DESC);
    CREATE TABLE IF NOT EXISTS provider_connections (
      connection_id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      agent_runtime TEXT NOT NULL,
      provider TEXT NOT NULL,
      protocol TEXT NOT NULL CHECK(protocol IN ('codex-appserver', 'anthropic-messages', 'openai-compatible', 'openai-responses')),
      base_url TEXT,
      models_json TEXT NOT NULL,
      default_model TEXT,
      model_descriptors_json TEXT NOT NULL,
      max_input_tokens INTEGER NOT NULL,
      max_output_tokens INTEGER NOT NULL,
      context_compression_enabled INTEGER NOT NULL CHECK(context_compression_enabled IN (0,1)),
      context_compression_threshold_percent INTEGER NOT NULL,
      max_continuation_rounds INTEGER NOT NULL,
      max_tool_rounds INTEGER NOT NULL,
      credential_source TEXT NOT NULL CHECK(credential_source IN ('managed', 'environment')),
      credential_env TEXT NOT NULL,
      secret_present INTEGER NOT NULL CHECK(secret_present IN (0,1)),
      verification_json TEXT,
      status TEXT NOT NULL CHECK(status IN ('active', 'disabled')),
      metadata_json TEXT NOT NULL DEFAULT '{}',
      metadata_schema_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS provider_connections_workspace_status_idx ON provider_connections(workspace_id, status, connection_id);
    CREATE TABLE IF NOT EXISTS provider_definitions (
      provider_id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL,
      provider_family TEXT NOT NULL,
      capabilities_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'disabled')),
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_deployments (
      deployment_id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
      provider_id TEXT,
      connection_id TEXT NOT NULL REFERENCES provider_connections(connection_id) ON DELETE RESTRICT,
      model TEXT NOT NULL,
      display_name TEXT NOT NULL,
      modalities_json TEXT NOT NULL DEFAULT '[]',
      context_window INTEGER NOT NULL,
      max_output_tokens INTEGER NOT NULL,
      supports_tools INTEGER NOT NULL CHECK(supports_tools IN (0,1)),
      supports_streaming INTEGER NOT NULL CHECK(supports_streaming IN (0,1)),
      status TEXT NOT NULL CHECK(status IN ('active', 'disabled')),
      connection_revision TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(connection_id, model)
    );
    CREATE TABLE IF NOT EXISTS provider_secret_envelopes (
      connection_id TEXT PRIMARY KEY NOT NULL REFERENCES provider_connections(connection_id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
      algorithm TEXT NOT NULL CHECK(algorithm = 'aes-256-gcm'),
      iv TEXT NOT NULL,
      auth_tag TEXT NOT NULL,
      ciphertext TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_definitions (
      agent_id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      latest_version INTEGER NOT NULL CHECK(latest_version >= 1),
      published_version INTEGER CHECK(published_version IS NULL OR published_version >= 1),
      status TEXT NOT NULL CHECK(status IN ('active', 'disabled')),
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(agent_id, workspace_id)
    );
    CREATE INDEX IF NOT EXISTS agent_definitions_workspace_idx ON agent_definitions(workspace_id, status, agent_id);
    CREATE TABLE IF NOT EXISTS agent_versions (
      agent_id TEXT NOT NULL REFERENCES agent_definitions(agent_id) ON DELETE RESTRICT,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
      version INTEGER NOT NULL CHECK(version >= 1),
      status TEXT NOT NULL CHECK(status IN ('draft', 'published', 'retired')),
      role TEXT NOT NULL CHECK(role IN ('orchestrator', 'supervisor', 'worker', 'reviewer', 'specialist')),
      responsibility TEXT,
      system_prompt TEXT NOT NULL,
      provider_connection_id TEXT REFERENCES provider_connections(connection_id) ON DELETE RESTRICT,
      model TEXT,
      routing_mode TEXT CHECK(routing_mode IS NULL OR routing_mode IN ('inherit', 'preferred', 'pinned')),
      allow_model_runtime_override INTEGER NOT NULL CHECK(allow_model_runtime_override IN (0,1)),
      model_policy_json TEXT NOT NULL,
      capability_policy_json TEXT,
      tool_policy_json TEXT NOT NULL,
      skill_policy_json TEXT NOT NULL,
      memory_policy_json TEXT NOT NULL,
      context_policy_json TEXT NOT NULL,
      runtime_policy_json TEXT NOT NULL,
      workspace_policy_json TEXT NOT NULL,
      autonomy_ceiling TEXT NOT NULL CHECK(autonomy_ceiling IN ('review_first', 'assisted', 'autopilot')),
      artifact_policy_json TEXT NOT NULL,
      delivery_policy_json TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      published_at TEXT,
      version_digest TEXT NOT NULL CHECK(length(version_digest) = 64),
      PRIMARY KEY (agent_id, version),
      FOREIGN KEY (agent_id, workspace_id) REFERENCES agent_definitions(agent_id, workspace_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS agent_definitions_workspace_unique ON agent_definitions(agent_id, workspace_id);
    CREATE TABLE IF NOT EXISTS skills (
      skill_id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      allowed_tools_json TEXT NOT NULL,
      input_schema_json TEXT NOT NULL,
      output_contract_json TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'disabled')),
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS skill_package_catalog (
      catalog_id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      version TEXT NOT NULL,
      instructions_digest TEXT NOT NULL CHECK(length(instructions_digest) = 64),
      manifest_digest TEXT NOT NULL CHECK(length(manifest_digest) = 64),
      source TEXT NOT NULL,
      trust_level TEXT NOT NULL,
      root_path TEXT NOT NULL,
      manifest_path TEXT NOT NULL,
      resources_json TEXT NOT NULL,
      scripts_json TEXT NOT NULL,
      discovered_at TEXT NOT NULL,
      installed_at TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(workspace_id, skill_id, version, root_path)
    );
    CREATE INDEX IF NOT EXISTS skill_package_catalog_lookup
      ON skill_package_catalog(workspace_id, skill_id, version);
    CREATE TABLE IF NOT EXISTS agent_skill_allowlist (
      agent_id TEXT NOT NULL,
      agent_version INTEGER NOT NULL,
      skill_id TEXT NOT NULL REFERENCES skills(skill_id) ON DELETE RESTRICT,
      skill_version TEXT,
      PRIMARY KEY (agent_id, agent_version, skill_id),
      FOREIGN KEY (agent_id, agent_version) REFERENCES agent_versions(agent_id, version) ON DELETE RESTRICT
    );
    CREATE TABLE IF NOT EXISTS agent_skill_denylist (
      agent_id TEXT NOT NULL,
      agent_version INTEGER NOT NULL,
      skill_id TEXT NOT NULL,
      PRIMARY KEY (agent_id, agent_version, skill_id),
      FOREIGN KEY (agent_id, agent_version) REFERENCES agent_versions(agent_id, version) ON DELETE RESTRICT
    );
    CREATE TABLE IF NOT EXISTS agent_binding_snapshots (
      binding_id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
      binding_mode TEXT NOT NULL CHECK(binding_mode IN ('pinned', 'follow_latest')),
      agent_id TEXT NOT NULL,
      agent_version INTEGER NOT NULL,
      agent_name TEXT NOT NULL,
      agent_role TEXT NOT NULL CHECK(agent_role IN ('orchestrator', 'supervisor', 'worker', 'reviewer', 'specialist')),
      provider_id TEXT NOT NULL,
      provider_connection_id TEXT NOT NULL REFERENCES provider_connections(connection_id) ON DELETE RESTRICT,
      connection_revision TEXT NOT NULL,
      model_deployment_id TEXT NOT NULL,
      model TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      snapshot_digest TEXT NOT NULL CHECK(length(snapshot_digest) = 64),
      snapshot_content_digest TEXT NOT NULL CHECK(length(snapshot_content_digest) = 64),
      created_at TEXT NOT NULL,
      UNIQUE(binding_id, agent_id, agent_version),
      FOREIGN KEY (agent_id, agent_version) REFERENCES agent_versions(agent_id, version) ON DELETE RESTRICT
    );
    CREATE TABLE IF NOT EXISTS skill_workspace_profiles (
      workspace_id TEXT PRIMARY KEY NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      auto_activation INTEGER NOT NULL CHECK(auto_activation IN (0,1)),
      enabled_categories_json TEXT NOT NULL,
      trusted_sources_json TEXT NOT NULL,
      update_policy TEXT NOT NULL CHECK(update_policy IN ('manual','notify','automatic_official')),
      pinned_versions_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS skill_lock_entries (
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      skill_id TEXT NOT NULL,
      version TEXT NOT NULL,
      source TEXT NOT NULL,
      trust_level TEXT NOT NULL,
      instructions_digest TEXT NOT NULL,
      manifest_digest TEXT NOT NULL,
      locked_at TEXT NOT NULL,
      PRIMARY KEY(workspace_id, skill_id)
    );
    CREATE TABLE IF NOT EXISTS skill_lockfiles (
      workspace_id TEXT PRIMARY KEY NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS skill_catalog_sources (
      source_id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      location TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
      trust_level TEXT NOT NULL,
      public_key TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS skill_evaluations (
      evaluation_id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      skill_id TEXT NOT NULL,
      skill_version TEXT NOT NULL,
      invocation_id TEXT,
      verdict TEXT NOT NULL CHECK(verdict IN ('passed','failed','partial')),
      output_contract_passed INTEGER NOT NULL CHECK(output_contract_passed IN (0,1)),
      tool_policy_passed INTEGER NOT NULL CHECK(tool_policy_passed IN (0,1)),
      latency_ms INTEGER,
      tool_rounds INTEGER NOT NULL,
      error_code TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS skill_invocations (
      invocation_id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      skill_version TEXT NOT NULL,
      instructions_digest TEXT NOT NULL,
      action_id TEXT,
      activation_source TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('loaded','completed','failed')),
      allowed_tools_json TEXT NOT NULL,
      required_capabilities_json TEXT NOT NULL,
      tool_action_ids_json TEXT NOT NULL,
      error_code TEXT,
      verification_status TEXT NOT NULL CHECK(verification_status IN ('pending','passed','failed','not_applicable')),
      output_contract_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS registry_entity_digests (
      domain TEXT NOT NULL,
      entity_key TEXT NOT NULL,
      source_digest TEXT NOT NULL CHECK(length(source_digest) = 64),
      target_digest TEXT NOT NULL CHECK(length(target_digest) = 64),
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (domain, entity_key)
    );
    CREATE TABLE IF NOT EXISTS registry_quarantine (
      quarantine_id TEXT PRIMARY KEY NOT NULL,
      domain TEXT NOT NULL,
      entity_key TEXT NOT NULL,
      reason_code TEXT NOT NULL,
      source_digest TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT OR IGNORE INTO registry_schema_meta(schema_version, applied_at)
      VALUES (${REGISTRY_SCHEMA_VERSION}, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
`;

export function ensureRegistrySchema(database: RegistrySchemaDatabase): void {
  database.exec(REGISTRY_SCHEMA_SQL);
  // Existing installations were created before provider identity/modality were
  // normalized. These are additive migrations, safe after the CREATE script.
  const columns = database.prepare("PRAGMA table_info(model_deployments)").all() as Array<{ name?: string }>;
  if (!columns.some((column) => column.name === "provider_id")) database.exec("ALTER TABLE model_deployments ADD COLUMN provider_id TEXT");
  if (!columns.some((column) => column.name === "modalities_json")) database.exec("ALTER TABLE model_deployments ADD COLUMN modalities_json TEXT NOT NULL DEFAULT '[]'");
}
