import { createHash, randomUUID } from "node:crypto";
import type { AuthenticatedPrincipal, WorkspaceMemberRecord, WorkspaceRecord, WorkspaceRole } from "@my-mate/shared-types/identity";
import type {
  AgentBindingSnapshot,
  AgentDefinitionRecord,
  AgentVersionRecord,
  LocalProjectRecord,
  ProviderConnectionRecord,
  SkillRecord,
  SkillPackageCatalogRecord,
  WorkspaceBindingRecord,
} from "../../types.js";
import type { RelationalDatabase } from "../../db/sqlite-database.js";
import { ensureRegistrySchema } from "./schema.js";

type JsonObject = Record<string, unknown>;
const ISO = /^\d{4}-\d{2}-\d{2}T/iu;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as JsonObject).sort(([left], [right]) => left.localeCompare(right)).map(([key, nested]) => [key, canonicalize(nested)]));
  }
  return value;
}

export function canonicalDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalize(value)), "utf8").digest("hex");
}

function json(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function readRow<T extends object>(value: unknown): T | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as T : null;
}

function changes(result: unknown): number {
  return Number((result as { changes?: number } | null)?.changes || 0);
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`REGISTRY_${field.toUpperCase()}_REQUIRED`);
  return value.trim();
}

function checkIso(value: string, field: string): void {
  if (!ISO.test(value)) throw new Error(`REGISTRY_${field.toUpperCase()}_INVALID`);
}

function secretKey(key: string): boolean {
  return /(?:api[_-]?key|secret|password|authorization|access[_-]?token|refresh[_-]?token|credential)/iu.test(key);
}

function assertSecretFree(value: unknown, location: string): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSecretFree(item, `${location}[${index}]`));
    return;
  }
  for (const [key, nested] of Object.entries(value as JsonObject)) {
    if (secretKey(key)) throw new Error(`REGISTRY_SECRET_MATERIAL:${location}.${key}`);
    assertSecretFree(nested, `${location}.${key}`);
  }
}

function secretFreeMetadata(metadata: Record<string, unknown>): string {
  assertSecretFree(metadata, "metadata");
  return json(metadata);
}

function bool(value: boolean): number { return value ? 1 : 0; }

export interface RegistryQuarantineRecord {
  quarantine_id?: string;
  domain: string;
  entity_key: string;
  reason_code: string;
  source_digest?: string | null;
  payload: unknown;
  created_at?: string;
}

export class RegistryRepository {
  constructor(readonly database: RelationalDatabase) {
    ensureRegistrySchema(database);
  }

  upsertWorkspace(record: WorkspaceRecord): void {
    requiredText(record.workspace_id, "workspace_id"); requiredText(record.name, "workspace_name"); requiredText(record.created_by, "created_by");
    checkIso(record.created_at, "created_at"); checkIso(record.updated_at, "updated_at");
    this.database.prepare(`INSERT INTO workspaces(workspace_id,name,status,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(workspace_id) DO UPDATE SET name=excluded.name,status=excluded.status,updated_at=excluded.updated_at`)
      .run(record.workspace_id, record.name, record.status, record.created_by, record.created_at, record.updated_at);
  }

  upsertWorkspaceMember(record: WorkspaceMemberRecord): void {
    this.database.prepare(`INSERT INTO workspace_members(workspace_id,principal_id,display_name,principal_type,role,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,principal_id) DO UPDATE SET
      display_name=excluded.display_name,principal_type=excluded.principal_type,role=excluded.role,status=excluded.status,updated_at=excluded.updated_at`)
      .run(record.workspace_id, record.principal_id, record.display_name, record.principal_type, record.role, record.status, record.created_at, record.updated_at);
  }

  upsertProject(record: LocalProjectRecord): void {
    const metadata = secretFreeMetadata(record.metadata || {});
    this.database.prepare(`INSERT INTO local_projects(project_id,workspace_id,desktop_instance_id,capability_digest,root_path,root_fingerprint,name,description,status,default_output_relative_path,created_at,updated_at,archived_at,metadata_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET name=excluded.name,description=excluded.description,status=excluded.status,
      default_output_relative_path=excluded.default_output_relative_path,updated_at=excluded.updated_at,archived_at=excluded.archived_at,metadata_json=excluded.metadata_json`)
      .run(record.project_id, record.workspace_id, record.desktop_instance_id, record.capability_digest, record.root_path, record.root_fingerprint, record.name, record.description, record.status, record.default_output_relative_path, record.created_at, record.updated_at, record.archived_at, metadata);
  }

  upsertBinding(record: WorkspaceBindingRecord): void {
    const metadata = secretFreeMetadata(record.metadata || {});
    this.database.prepare(`INSERT INTO workspace_bindings(binding_id,workspace_id,session_id,desktop_instance_id,capability_digest,root_path,root_fingerprint,display_name,access,scope,status,created_at,updated_at,expires_at,revoked_at,last_validated_at,metadata_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(binding_id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,expires_at=excluded.expires_at,revoked_at=excluded.revoked_at,last_validated_at=excluded.last_validated_at,metadata_json=excluded.metadata_json`)
      .run(record.binding_id, record.workspace_id, record.session_id, record.desktop_instance_id, record.capability_digest, record.root_path, record.root_fingerprint, record.display_name, record.access, record.scope, record.status, record.created_at, record.updated_at, record.expires_at, record.revoked_at, record.last_validated_at, metadata);
  }

  upsertProviderConnection(record: ProviderConnectionRecord): void {
    // The type intentionally has no api_key field. Reject hand-built legacy
    // objects that smuggle credentials in unknown top-level properties.
    for (const key of Object.keys(record)) {
      if (secretKey(key) && key !== "credential_source" && key !== "credential_env") throw new Error(`REGISTRY_SECRET_MATERIAL:${key}`);
    }
    const metadata = secretFreeMetadata(record.metadata || {});
    const verification = record.verification ? json(record.verification) : null;
    this.database.prepare(`INSERT INTO provider_connections(connection_id,workspace_id,name,agent_runtime,provider,protocol,base_url,models_json,default_model,model_descriptors_json,max_input_tokens,max_output_tokens,context_compression_enabled,context_compression_threshold_percent,max_continuation_rounds,max_tool_rounds,credential_source,credential_env,secret_present,verification_json,status,metadata_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(connection_id) DO UPDATE SET name=excluded.name,agent_runtime=excluded.agent_runtime,provider=excluded.provider,protocol=excluded.protocol,base_url=excluded.base_url,models_json=excluded.models_json,default_model=excluded.default_model,model_descriptors_json=excluded.model_descriptors_json,max_input_tokens=excluded.max_input_tokens,max_output_tokens=excluded.max_output_tokens,context_compression_enabled=excluded.context_compression_enabled,context_compression_threshold_percent=excluded.context_compression_threshold_percent,max_continuation_rounds=excluded.max_continuation_rounds,max_tool_rounds=excluded.max_tool_rounds,credential_source=excluded.credential_source,credential_env=excluded.credential_env,secret_present=excluded.secret_present,verification_json=excluded.verification_json,status=excluded.status,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`)
      .run(record.connection_id, record.workspace_id, record.name, record.agent_runtime, record.provider, record.protocol, record.base_url, json(record.models), record.default_model, json(record.model_descriptors), record.max_input_tokens, record.max_output_tokens, bool(record.context_compression_enabled), record.context_compression_threshold_percent, record.max_continuation_rounds, record.max_tool_rounds, record.credential_source, record.credential_env, bool(record.credential_source === "managed"), verification, record.status, metadata, record.created_at, record.updated_at);
  }

  upsertProviderDefinition(record: import("../../types.js").ProviderDefinitionRecord): void {
    this.database.prepare(`INSERT INTO provider_definitions(provider_id,workspace_id,name,protocol,provider_family,capabilities_json,status,metadata_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(provider_id) DO UPDATE SET name=excluded.name,protocol=excluded.protocol,provider_family=excluded.provider_family,capabilities_json=excluded.capabilities_json,status=excluded.status,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`)
      .run(record.provider_id, record.workspace_id, record.name, record.protocol, record.provider_family, json(record.capabilities), record.status, secretFreeMetadata(record.metadata || {}), record.created_at, record.updated_at);
  }

  upsertModelDeployment(record: import("../../types.js").ModelDeploymentRecord): void {
    this.database.prepare(`INSERT INTO model_deployments(deployment_id,workspace_id,provider_id,connection_id,model,display_name,modalities_json,context_window,max_output_tokens,supports_tools,supports_streaming,status,connection_revision,metadata_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(deployment_id) DO UPDATE SET provider_id=excluded.provider_id,display_name=excluded.display_name,modalities_json=excluded.modalities_json,context_window=excluded.context_window,max_output_tokens=excluded.max_output_tokens,supports_tools=excluded.supports_tools,supports_streaming=excluded.supports_streaming,status=excluded.status,connection_revision=excluded.connection_revision,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`)
      .run(record.deployment_id, record.workspace_id, record.provider_id, record.connection_id, record.model, record.display_name, json(record.modalities), record.context_window, record.max_output_tokens, bool(record.supports_tools), bool(record.supports_streaming), record.status, record.connection_revision, secretFreeMetadata(record.metadata || {}), record.created_at, record.updated_at);
  }

  upsertProviderSecretEnvelope(record: { connection_id: string; workspace_id: string; algorithm: "aes-256-gcm"; iv: string; auth_tag: string; ciphertext: string; updated_at: string }): void {
    this.database.prepare(`INSERT INTO provider_secret_envelopes(connection_id,workspace_id,algorithm,iv,auth_tag,ciphertext,updated_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(connection_id) DO UPDATE SET workspace_id=excluded.workspace_id,algorithm=excluded.algorithm,iv=excluded.iv,auth_tag=excluded.auth_tag,ciphertext=excluded.ciphertext,updated_at=excluded.updated_at`)
      .run(record.connection_id, record.workspace_id, record.algorithm, record.iv, record.auth_tag, record.ciphertext, record.updated_at);
  }

  readProviderSecretEnvelope(connectionId: string): { connection_id: string; workspace_id: string; algorithm: "aes-256-gcm"; iv: string; auth_tag: string; ciphertext: string; updated_at: string } | null {
    return readRow(this.database.prepare("SELECT connection_id,workspace_id,algorithm,iv,auth_tag,ciphertext,updated_at FROM provider_secret_envelopes WHERE connection_id=?").get(connectionId));
  }

  deleteProviderSecretEnvelope(connectionId: string): boolean {
    return changes(this.database.prepare("DELETE FROM provider_secret_envelopes WHERE connection_id=?").run(connectionId)) > 0;
  }

  insertAgentDefinition(record: AgentDefinitionRecord): void {
    this.database.prepare(`INSERT INTO agent_definitions(agent_id,workspace_id,name,description,latest_version,published_version,status,metadata_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET name=excluded.name,description=excluded.description,latest_version=excluded.latest_version,published_version=excluded.published_version,status=excluded.status,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`)
      .run(record.agent_id, record.workspace_id, record.name, record.description, record.latest_version, record.published_version, record.status, secretFreeMetadata(record.metadata || {}), record.created_at, record.updated_at);
  }

  insertAgentVersion(record: AgentVersionRecord): void {
    const versionDigest = canonicalDigest(record);
    const existing = readRow<{ version_digest: string }>(this.database.prepare("SELECT version_digest FROM agent_versions WHERE agent_id=? AND version=?").get(record.agent_id, record.version));
    if (existing) {
      if (existing.version_digest !== versionDigest) throw new Error(`REGISTRY_IMMUTABLE_AGENT_VERSION:${record.agent_id}@${record.version}`);
      return;
    }
    const policy = record.model_policy;
    this.database.prepare(`INSERT INTO agent_versions(agent_id,workspace_id,version,status,role,responsibility,system_prompt,provider_connection_id,model,routing_mode,allow_model_runtime_override,model_policy_json,capability_policy_json,tool_policy_json,skill_policy_json,memory_policy_json,context_policy_json,runtime_policy_json,workspace_policy_json,autonomy_ceiling,artifact_policy_json,delivery_policy_json,metadata_json,created_by,created_at,published_at,version_digest)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(record.agent_id, record.workspace_id, record.version, record.status, record.role, record.responsibility || null, record.system_prompt, policy.provider_connection_id, policy.model, policy.routing_mode || null, bool(policy.allow_runtime_override), json(policy), record.capability_policy ? json(record.capability_policy) : null, json(record.tool_policy), json(record.skill_policy), json(record.memory_policy), json(record.context_policy), json(record.runtime_policy), json(record.workspace_policy), record.autonomy_ceiling, json(record.artifact_policy || {}), json(record.delivery_policy || {}), secretFreeMetadata(record.metadata || {}), record.created_by, record.created_at, record.published_at, versionDigest);
  }

  insertAgentBindingSnapshot(record: AgentBindingSnapshot): void {
    const contentDigest = canonicalDigest({ ...record, snapshot_digest: undefined });
    const existing = readRow<{ snapshot_digest: string; snapshot_content_digest: string }>(this.database.prepare("SELECT snapshot_digest, snapshot_content_digest FROM agent_binding_snapshots WHERE binding_id=?").get(record.binding_id));
    if (existing) {
      if (existing.snapshot_digest !== record.snapshot_digest || existing.snapshot_content_digest !== contentDigest) throw new Error(`REGISTRY_IMMUTABLE_BINDING_SNAPSHOT:${record.binding_id}`);
      return;
    }
    const version = readRow<{ workspace_id: string }>(this.database.prepare("SELECT workspace_id FROM agent_versions WHERE agent_id=? AND version=?").get(record.agent_id, record.agent_version));
    if (!version) throw new Error(`REGISTRY_AGENT_VERSION_NOT_FOUND:${record.agent_id}@${record.agent_version}`);
    this.database.prepare(`INSERT INTO agent_binding_snapshots(binding_id,workspace_id,binding_mode,agent_id,agent_version,agent_name,agent_role,provider_id,provider_connection_id,connection_revision,model_deployment_id,model,snapshot_json,snapshot_digest,snapshot_content_digest,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(record.binding_id, version.workspace_id, record.binding_mode, record.agent_id, record.agent_version, record.agent_name, record.agent_role, record.provider_id, record.provider_connection_id, record.connection_revision, record.model_deployment_id, record.model, json(record), record.snapshot_digest, contentDigest, record.created_at);
  }

  upsertSkill(record: SkillRecord): void {
    this.database.prepare(`INSERT INTO skills(skill_id,workspace_id,name,description,category,allowed_tools_json,input_schema_json,output_contract_json,tags_json,status,metadata_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(skill_id) DO UPDATE SET name=excluded.name,description=excluded.description,category=excluded.category,allowed_tools_json=excluded.allowed_tools_json,input_schema_json=excluded.input_schema_json,output_contract_json=excluded.output_contract_json,tags_json=excluded.tags_json,status=excluded.status,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`)
      .run(record.skill_id, record.workspace_id || "default", record.name, record.description, record.category, json(record.allowed_tools), json(record.input_schema), json(record.output_contract), json(record.tags), record.status, secretFreeMetadata(record.metadata || {}), record.created_at, record.updated_at);
  }

  upsertSkillPackageCatalog(record: SkillPackageCatalogRecord): void {
    this.database.prepare(`INSERT INTO skill_package_catalog(catalog_id,workspace_id,skill_id,version,instructions_digest,manifest_digest,package_digest,source,trust_level,root_path,manifest_path,resources_json,scripts_json,discovered_at,installed_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(workspace_id,skill_id,version,root_path) DO UPDATE SET catalog_id=excluded.catalog_id,instructions_digest=excluded.instructions_digest,manifest_digest=excluded.manifest_digest,package_digest=excluded.package_digest,source=excluded.source,trust_level=excluded.trust_level,manifest_path=excluded.manifest_path,resources_json=excluded.resources_json,scripts_json=excluded.scripts_json,discovered_at=skill_package_catalog.discovered_at,installed_at=COALESCE(skill_package_catalog.installed_at,excluded.installed_at),updated_at=excluded.updated_at`)
      .run(record.catalog_id, record.workspace_id, record.skill_id, record.version, record.instructions_digest, record.manifest_digest, record.package_digest, record.source, record.trust_level, record.root_path, record.manifest_path, json(record.resources), json(record.scripts), record.discovered_at, record.installed_at, record.updated_at);
  }

  upsertSkillWorkspaceProfile(record: import("../../types.js").SkillWorkspaceProfile): void {
    this.database.prepare(`INSERT INTO skill_workspace_profiles(workspace_id,auto_activation,enabled_categories_json,trusted_sources_json,update_policy,pinned_versions_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET auto_activation=excluded.auto_activation,enabled_categories_json=excluded.enabled_categories_json,trusted_sources_json=excluded.trusted_sources_json,update_policy=excluded.update_policy,pinned_versions_json=excluded.pinned_versions_json,updated_at=excluded.updated_at`)
      .run(record.workspace_id, bool(record.auto_activation), json(record.enabled_categories), json(record.trusted_sources), record.update_policy, json(record.pinned_versions), record.created_at, record.updated_at);
  }

  replaceSkillLockfile(record: import("../../types.js").SkillLockfileRecord): void {
    this.database.transaction(() => {
      this.database.prepare(`INSERT INTO skill_lockfiles(workspace_id,updated_at) VALUES(?,?) ON CONFLICT(workspace_id) DO UPDATE SET updated_at=excluded.updated_at`).run(record.workspace_id, record.updated_at);
      this.database.prepare("DELETE FROM skill_lock_entries WHERE workspace_id=?").run(record.workspace_id);
      for (const entry of record.entries) this.database.prepare("INSERT INTO skill_lock_entries(workspace_id,skill_id,version,source,trust_level,instructions_digest,manifest_digest,locked_at) VALUES(?,?,?,?,?,?,?,?)")
        .run(record.workspace_id, entry.skill_id, entry.version, entry.source, entry.trust_level, entry.instructions_digest, entry.manifest_digest, entry.locked_at);
    });
  }

  upsertSkillCatalogSource(record: import("../../types.js").SkillCatalogSourceRecord): void {
    this.database.prepare(`INSERT INTO skill_catalog_sources(source_id,name,kind,location,enabled,trust_level,public_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_id) DO UPDATE SET name=excluded.name,kind=excluded.kind,location=excluded.location,enabled=excluded.enabled,trust_level=excluded.trust_level,public_key=excluded.public_key,updated_at=excluded.updated_at`)
      .run(record.source_id, record.name, record.kind, record.location, bool(record.enabled), record.trust_level, record.public_key, record.created_at, record.updated_at);
  }

  upsertSkillEvaluation(record: import("../../types.js").SkillEvaluationRecord): void {
    this.database.prepare(`INSERT INTO skill_evaluations(evaluation_id,workspace_id,skill_id,skill_version,invocation_id,verdict,output_contract_passed,tool_policy_passed,latency_ms,tool_rounds,error_code,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(evaluation_id) DO UPDATE SET verdict=excluded.verdict,output_contract_passed=excluded.output_contract_passed,tool_policy_passed=excluded.tool_policy_passed,latency_ms=excluded.latency_ms,tool_rounds=excluded.tool_rounds,error_code=excluded.error_code`)
      .run(record.evaluation_id, record.workspace_id, record.skill_id, record.skill_version, record.invocation_id, record.verdict, bool(record.output_contract_passed), bool(record.tool_policy_passed), record.latency_ms, record.tool_rounds, record.error_code, record.created_at);
  }

  upsertSkillInvocation(record: import("../../types.js").SkillInvocationRecord): void {
    this.database.prepare(`INSERT INTO skill_invocations(invocation_id,workspace_id,session_id,skill_id,skill_version,instructions_digest,package_digest,action_id,activation_source,status,allowed_tools_json,required_capabilities_json,tool_action_ids_json,error_code,verification_status,output_contract_json,created_at,updated_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(invocation_id) DO UPDATE SET status=excluded.status,tool_action_ids_json=excluded.tool_action_ids_json,error_code=excluded.error_code,verification_status=excluded.verification_status,updated_at=excluded.updated_at,completed_at=excluded.completed_at`)
      .run(record.invocation_id, record.workspace_id, record.session_id, record.skill_id, record.skill_version, record.instructions_digest, record.package_digest, record.action_id, record.activation_source, record.status, json(record.allowed_tools), json(record.required_capabilities), json(record.tool_action_ids), record.error_code, record.verification_status, json(record.output_contract), record.created_at, record.updated_at, record.completed_at);
  }

  upsertWorkflowTemplate(record: { template_id: string; workspace_scope: string; version: number; name: string; status: string; created_at: string; updated_at: string; published_at: string | null } & Record<string, unknown>): void {
    this.database.prepare(`INSERT INTO workflow_templates(template_id,workspace_id,version,name,status,payload_json,created_at,updated_at,published_at) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(template_id) DO UPDATE SET version=excluded.version,name=excluded.name,status=excluded.status,payload_json=excluded.payload_json,updated_at=excluded.updated_at,published_at=excluded.published_at`)
      .run(record.template_id, record.workspace_scope, record.version, record.name, record.status, json(record), record.created_at, record.updated_at, record.published_at);
  }
  readWorkflowTemplate(templateId: string): Record<string, unknown> | null {
    const row = readRow<{ payload_json: string }>(this.database.prepare("SELECT payload_json FROM workflow_templates WHERE template_id=?").get(templateId));
    if (!row) return null; return JSON.parse(row.payload_json) as Record<string, unknown>;
  }
  listWorkflowTemplates(workspaceId?: string): Record<string, unknown>[] {
    const rows = workspaceId ? this.database.prepare("SELECT payload_json FROM workflow_templates WHERE workspace_id=? ORDER BY updated_at DESC").all(workspaceId) : this.database.prepare("SELECT payload_json FROM workflow_templates ORDER BY updated_at DESC").all();
    return rows.map((value) => JSON.parse(String((value as { payload_json: string }).payload_json)) as Record<string, unknown>);
  }
  upsertOrchestratorProfile(record: { orchestrator_id: string; workspace_id: string; name: string; provider: string; model: string; system_prompt: string; created_at: string; updated_at: string } & Record<string, unknown>): void {
    this.database.prepare(`INSERT INTO orchestrator_profiles(orchestrator_id,workspace_id,name,provider,model,system_prompt,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(orchestrator_id) DO UPDATE SET name=excluded.name,provider=excluded.provider,model=excluded.model,system_prompt=excluded.system_prompt,payload_json=excluded.payload_json,updated_at=excluded.updated_at`).run(record.orchestrator_id, record.workspace_id, record.name, record.provider, record.model, record.system_prompt, json(record), record.created_at, record.updated_at);
  }
  upsertLegacyAgentProfile(record: { profile_id: string; workspace_id: string; name: string; status: string; created_at: string; updated_at: string } & Record<string, unknown>): void {
    this.database.prepare(`INSERT INTO legacy_agent_profiles(profile_id,workspace_id,name,status,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(profile_id) DO UPDATE SET name=excluded.name,status=excluded.status,payload_json=excluded.payload_json,updated_at=excluded.updated_at`).run(record.profile_id, record.workspace_id, record.name, record.status, json(record), record.created_at, record.updated_at);
  }
  upsertAgentTeam(record: { team_id: string; workspace_id: string; name: string; status: string; orchestrator_member_id: string; reviewer_member_ids: string[]; policy: Record<string, unknown>; metadata: Record<string, unknown>; created_at: string; updated_at: string; members: Array<{ member_id: string; agent_id: string; agent_version: number | null; role: string; capability_tags: string[]; required: boolean }> } & Record<string, unknown>): void {
    this.database.transaction(() => {
      this.database.prepare(`INSERT INTO agent_teams(team_id,workspace_id,name,status,orchestrator_member_id,reviewer_member_ids_json,policy_json,metadata_json,created_at,updated_at,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(team_id) DO UPDATE SET name=excluded.name,status=excluded.status,orchestrator_member_id=excluded.orchestrator_member_id,reviewer_member_ids_json=excluded.reviewer_member_ids_json,policy_json=excluded.policy_json,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at,payload_json=excluded.payload_json`).run(record.team_id, record.workspace_id, record.name, record.status, record.orchestrator_member_id, json(record.reviewer_member_ids), json(record.policy), json(record.metadata), record.created_at, record.updated_at, json(record));
      this.database.prepare("DELETE FROM agent_team_members WHERE team_id=?").run(record.team_id);
      for (const member of record.members) this.database.prepare("INSERT INTO agent_team_members(team_id,member_id,agent_id,agent_version,role,capability_tags_json,required) VALUES(?,?,?,?,?,?,?)").run(record.team_id, member.member_id, member.agent_id, member.agent_version, member.role, json(member.capability_tags), bool(member.required));
    });
  }
  readAgentTeam(teamId: string): Record<string, unknown> | null { const row = readRow<{ payload_json: string }>(this.database.prepare("SELECT payload_json FROM agent_teams WHERE team_id=?").get(teamId)); return row ? JSON.parse(row.payload_json) as Record<string, unknown> : null; }
  listAgentTeams(workspaceId: string): Record<string, unknown>[] { return this.database.prepare("SELECT payload_json FROM agent_teams WHERE workspace_id=? ORDER BY name,team_id").all(workspaceId).map((value) => JSON.parse(String((value as { payload_json: string }).payload_json)) as Record<string, unknown>); }
  upsertMcpServer(record: { server_id: string; workspace_id: string; name: string; transport: string; enabled: boolean; status: string; created_at: string; updated_at: string } & Record<string, unknown>): void {
    this.database.prepare(`INSERT INTO mcp_servers(server_id,workspace_id,name,transport,enabled,status,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,server_id) DO UPDATE SET name=excluded.name,transport=excluded.transport,enabled=excluded.enabled,status=excluded.status,payload_json=excluded.payload_json,updated_at=excluded.updated_at`).run(record.server_id, record.workspace_id, record.name, record.transport, bool(record.enabled), record.status, json(record), record.created_at, record.updated_at);
  }
  readMcpServer(serverId: string, workspaceId: string): Record<string, unknown> | null { const row = readRow<{ payload_json: string }>(this.database.prepare("SELECT payload_json FROM mcp_servers WHERE server_id=? AND workspace_id=?").get(serverId, workspaceId)); return row ? JSON.parse(row.payload_json) as Record<string, unknown> : null; }
  listMcpServers(workspaceId?: string): Record<string, unknown>[] { const rows = workspaceId ? this.database.prepare("SELECT payload_json FROM mcp_servers WHERE workspace_id=? ORDER BY name").all(workspaceId) : this.database.prepare("SELECT payload_json FROM mcp_servers ORDER BY name").all(); return rows.map((value) => JSON.parse(String((value as { payload_json: string }).payload_json)) as Record<string, unknown>); }
  upsertMcpSecretEnvelope(record: { server_id: string; workspace_id: string; algorithm: string; iv: string; auth_tag: string; ciphertext: string; secret_names: string[]; updated_at: string }): void { this.database.prepare(`INSERT INTO mcp_secret_envelopes(server_id,workspace_id,algorithm,iv,auth_tag,ciphertext,secret_names_json,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,server_id) DO UPDATE SET algorithm=excluded.algorithm,iv=excluded.iv,auth_tag=excluded.auth_tag,ciphertext=excluded.ciphertext,secret_names_json=excluded.secret_names_json,updated_at=excluded.updated_at`).run(record.server_id, record.workspace_id, record.algorithm, record.iv, record.auth_tag, record.ciphertext, json(record.secret_names), record.updated_at); }
  readMcpSecretEnvelope(serverId: string, workspaceId: string): Record<string, unknown> | null { const row = readRow<Record<string, unknown>>(this.database.prepare("SELECT server_id,workspace_id,algorithm,iv,auth_tag,ciphertext,secret_names_json,updated_at FROM mcp_secret_envelopes WHERE server_id=? AND workspace_id=?").get(serverId, workspaceId)); if (!row) return null; return { ...row, schema_version: 1, secret_names: JSON.parse(String(row.secret_names_json || "[]")) }; }
  deleteMcpSecretEnvelope(serverId: string, workspaceId: string): boolean { return changes(this.database.prepare("DELETE FROM mcp_secret_envelopes WHERE server_id=? AND workspace_id=?").run(serverId, workspaceId)) > 0; }

  applyAgentSkillPolicies(input: { agentId: string; version: number; allowed: Array<{ skill_id: string; version: string | null }>; denied: string[] }): void {
    const allowed = Array.isArray(input.allowed) ? input.allowed : [];
    const denied = Array.isArray(input.denied) ? input.denied : [];
    const oldAllowed = new Set(this.database.prepare("SELECT skill_id FROM agent_skill_allowlist WHERE agent_id=? AND agent_version=?").all(input.agentId, input.version).map((row) => String((row as { skill_id: string }).skill_id)));
    const oldDenied = new Set(this.database.prepare("SELECT skill_id FROM agent_skill_denylist WHERE agent_id=? AND agent_version=?").all(input.agentId, input.version).map((row) => String((row as { skill_id: string }).skill_id)));
    const nextAllowed = new Set(allowed.map((item) => item.skill_id));
    const nextDenied = new Set(denied);
    if ([...oldDenied].some((skill) => !nextDenied.has(skill))) throw new Error(`REGISTRY_DENYLIST_WIDENING:${input.agentId}@${input.version}`);
    if ([...nextAllowed].some((skill) => oldAllowed.size > 0 && !oldAllowed.has(skill))) throw new Error(`REGISTRY_ALLOWLIST_WIDENING:${input.agentId}@${input.version}`);
    for (const item of allowed) this.database.prepare("INSERT OR IGNORE INTO agent_skill_allowlist(agent_id,agent_version,skill_id,skill_version) VALUES(?,?,?,?)").run(input.agentId, input.version, item.skill_id, item.version);
    for (const skill of denied) this.database.prepare("INSERT OR IGNORE INTO agent_skill_denylist(agent_id,agent_version,skill_id) VALUES(?,?,?)").run(input.agentId, input.version, skill);
  }

  recordEntityDigest(domain: string, entityKey: string, sourceDigest: string, targetDigest: string, recordedAt: string): void {
    this.database.prepare(`INSERT INTO registry_entity_digests(domain,entity_key,source_digest,target_digest,recorded_at) VALUES(?,?,?,?,?)
      ON CONFLICT(domain,entity_key) DO UPDATE SET source_digest=excluded.source_digest,target_digest=excluded.target_digest,recorded_at=excluded.recorded_at`)
      .run(domain, entityKey, sourceDigest, targetDigest, recordedAt);
  }

  quarantine(input: RegistryQuarantineRecord): string {
    const id = input.quarantine_id || `registry_quarantine_${randomUUID()}`;
    this.database.prepare("INSERT INTO registry_quarantine(quarantine_id,domain,entity_key,reason_code,source_digest,payload_json,created_at) VALUES(?,?,?,?,?,?,?)")
      .run(id, input.domain, input.entity_key, input.reason_code, input.source_digest || null, json(redactSecrets(input.payload)), input.created_at || new Date().toISOString());
    return id;
  }

  getEntityDigest(domain: string, entityKey: string): { source_digest: string; target_digest: string } | null {
    return readRow<{ source_digest: string; target_digest: string }>(this.database.prepare("SELECT source_digest,target_digest FROM registry_entity_digests WHERE domain=? AND entity_key=?").get(domain, entityKey));
  }
}

export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as JsonObject).map(([key, nested]) => [secretKey(key) ? "[REDACTED_KEY]" : key, secretKey(key) ? "[REDACTED]" : redactSecrets(nested)]));
}
