import type { RegistrySchemaDatabase } from "./schema.js";

/** Append-only extension for registry roots that were historically file records. */
export const REGISTRY_EXTRA_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workflow_templates (
  template_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('draft','published','archived')),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT
);
CREATE INDEX IF NOT EXISTS workflow_templates_workspace_status_idx ON workflow_templates(workspace_id,status,updated_at DESC);
CREATE TABLE IF NOT EXISTS orchestrator_profiles (
  orchestrator_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  system_prompt TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS legacy_agent_profiles (
  profile_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','disabled')),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_teams (
  team_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','disabled')),
  orchestrator_member_id TEXT NOT NULL,
  reviewer_member_ids_json TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_teams_workspace_idx ON agent_teams(workspace_id,status,name);
CREATE TABLE IF NOT EXISTS agent_team_members (
  team_id TEXT NOT NULL REFERENCES agent_teams(team_id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_version INTEGER,
  role TEXT NOT NULL,
  capability_tags_json TEXT NOT NULL,
  required INTEGER NOT NULL CHECK(required IN (0,1)),
  PRIMARY KEY(team_id,member_id)
);
CREATE TABLE IF NOT EXISTS mcp_servers (
  server_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  transport TEXT NOT NULL CHECK(transport IN ('stdio','streamable-http')),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,server_id)
);
CREATE INDEX IF NOT EXISTS mcp_servers_workspace_status_idx ON mcp_servers(workspace_id,enabled,status,name);
CREATE TABLE IF NOT EXISTS mcp_secret_envelopes (
  server_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  algorithm TEXT NOT NULL CHECK(algorithm='aes-256-gcm'),
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  secret_names_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,server_id),
  FOREIGN KEY(workspace_id,server_id) REFERENCES mcp_servers(workspace_id,server_id) ON DELETE CASCADE
);
`;

export function installRegistryExtraSchema(database: RegistrySchemaDatabase): void {
  database.exec(REGISTRY_EXTRA_SCHEMA_SQL);
}
