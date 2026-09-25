import type { WorkspaceMemberRecord, WorkspaceRecord } from "@my-mate/shared-types/identity";
import type { RelationalDatabase } from "../../db/sqlite-database.js";
import {
  canonicalDigest,
  redactSecrets,
  RegistryRepository,
} from "../../relational/registry/repository.js";
import type {
  AgentBindingSnapshot,
  AgentDefinitionRecord,
  AgentVersionRecord,
  LocalProjectRecord,
  ModelDeploymentRecord,
  ProviderDefinitionRecord,
  ProviderConnectionRecord,
  SkillCatalogSourceRecord,
  SkillEvaluationRecord,
  SkillInvocationRecord,
  SkillLockfileRecord,
  SkillWorkspaceProfile,
  SkillRecord,
  WorkspaceBindingRecord,
} from "../../types.js";
import {
  runRegisteredDomainBackfill,
  type RegisteredBackfillItemResult,
  type RegisteredDomainBackfill,
  type RegisteredBackfillResult,
} from "../migration-runner.js";

export type RegistryBackfillRecord =
  | { kind: "workspace"; record: WorkspaceRecord }
  | { kind: "workspace_member"; record: WorkspaceMemberRecord }
  | { kind: "project"; record: LocalProjectRecord }
  | { kind: "binding"; record: WorkspaceBindingRecord }
  | { kind: "provider_connection"; record: ProviderConnectionRecord }
  | { kind: "provider_definition"; record: ProviderDefinitionRecord }
  | { kind: "model_deployment"; record: ModelDeploymentRecord }
  | { kind: "provider_secret_envelope"; record: { connection_id: string; workspace_id: string; algorithm: "aes-256-gcm"; iv: string; auth_tag: string; ciphertext: string; updated_at: string } }
  | { kind: "skill"; record: SkillRecord }
  | { kind: "agent_definition"; record: AgentDefinitionRecord }
  | { kind: "agent_version"; record: AgentVersionRecord }
  | { kind: "agent_binding_snapshot"; record: AgentBindingSnapshot }
  | { kind: "skill_workspace_profile"; record: SkillWorkspaceProfile }
  | { kind: "skill_lockfile"; record: SkillLockfileRecord }
  | { kind: "skill_catalog_source"; record: SkillCatalogSourceRecord }
  | { kind: "skill_evaluation"; record: SkillEvaluationRecord }
  | { kind: "skill_invocation"; record: SkillInvocationRecord }
  | { kind: "template"; record: Record<string, unknown> }
  | { kind: "orchestrator_profile"; record: Record<string, unknown> }
  | { kind: "legacy_agent_profile"; record: Record<string, unknown> }
  | { kind: "agent_team"; record: Record<string, unknown> }
  | { kind: "mcp_server"; record: Record<string, unknown> }
  | { kind: "mcp_secret_envelope"; record: Record<string, unknown> };

export interface RegistryBackfillInput {
  database: RelationalDatabase;
  sourceDigest?: string;
  readerVersion: string;
  workspaces?: readonly WorkspaceRecord[];
  workspaceMembers?: readonly WorkspaceMemberRecord[];
  projects?: readonly LocalProjectRecord[];
  bindings?: readonly WorkspaceBindingRecord[];
  providerConnections?: readonly ProviderConnectionRecord[];
  providerDefinitions?: readonly ProviderDefinitionRecord[];
  modelDeployments?: readonly ModelDeploymentRecord[];
  providerSecretEnvelopes?: ReadonlyArray<{ connection_id: string; workspace_id: string; algorithm: "aes-256-gcm"; iv: string; auth_tag: string; ciphertext: string; updated_at: string }>;
  skills?: readonly SkillRecord[];
  agentDefinitions?: readonly AgentDefinitionRecord[];
  agentVersions?: readonly AgentVersionRecord[];
  bindingSnapshots?: readonly AgentBindingSnapshot[];
  skillWorkspaceProfiles?: readonly SkillWorkspaceProfile[];
  skillLockfiles?: readonly SkillLockfileRecord[];
  skillCatalogSources?: readonly SkillCatalogSourceRecord[];
  skillEvaluations?: readonly SkillEvaluationRecord[];
  skillInvocations?: readonly SkillInvocationRecord[];
  templates?: readonly Record<string, unknown>[];
  orchestratorProfiles?: readonly Record<string, unknown>[];
  legacyAgentProfiles?: readonly Record<string, unknown>[];
  agentTeams?: readonly Record<string, unknown>[];
  mcpServers?: readonly Record<string, unknown>[];
  mcpSecretEnvelopes?: readonly Record<string, unknown>[];
  now?: () => Date;
}

export interface RegistryParityReport {
  checked: number;
  matched: number;
  mismatches: Array<{ kind: RegistryBackfillRecord["kind"]; entityKey: string; expectedDigest: string; actualDigest: string | null }>;
  quarantined: number;
}

export interface RegistryKvReader {
  listJsonFiles(directory: string): string[];
  listDirs?(directory: string): string[];
  readJson<T>(filePath: string): T;
}

function listJsonFilesRecursively(reader: RegistryKvReader, directory: string): string[] {
  const files = [...reader.listJsonFiles(directory)];
  if (!reader.listDirs) return files;
  for (const child of reader.listDirs(directory)) files.push(...listJsonFilesRecursively(reader, child));
  return files;
}

/**
 * Reads an already-selected KV directory without importing any active domain
 * store. Callers provide paths from their config; this keeps migration code
 * usable for both file-json and json_records-backed storage implementations.
 */
export function collectRegistryBackfillItems(input: {
  reader: RegistryKvReader;
  directories: ReadonlyArray<{ kind: RegistryBackfillRecord["kind"]; directory: string }>;
}): RegistryBackfillRecord[] {
  const items: RegistryBackfillRecord[] = [];
  for (const directory of input.directories) {
    for (const file of listJsonFilesRecursively(input.reader, directory.directory)) {
      const record = input.reader.readJson<unknown>(file);
      items.push({ kind: directory.kind, record } as RegistryBackfillRecord);
    }
  }
  return items;
}

function itemKey(item: RegistryBackfillRecord): string {
  const record = item.record && typeof item.record === "object" ? item.record as unknown as Record<string, unknown> : {};
  const safe = (value: unknown): string => typeof value === "string" && value.trim() ? value.trim() : `invalid:${canonicalDigest(item.record).slice(0, 24)}`;
  switch (item.kind) {
    // Entity digests share one table; namespace keys by kind so a provider
    // connection named `quya-kimi` cannot collide with a generated deployment
    // or a workspace-scoped profile using the same identifier.
    case "workspace": return `workspace:${safe(record.workspace_id)}`;
    case "workspace_member": return `workspace_member:${safe(record.workspace_id)}/${safe(record.principal_id)}`;
    case "project": return `project:${safe(record.project_id)}`;
    case "binding": return `binding:${safe(record.binding_id)}`;
    case "provider_connection": return `provider_connection:${safe(record.connection_id)}`;
    case "provider_definition": return `provider_definition:${safe(record.provider_id)}`;
    case "model_deployment": return `model_deployment:${safe(record.deployment_id)}`;
    case "provider_secret_envelope": return `provider_secret_envelope:${safe(record.connection_id)}`;
    case "skill": return safe(record.skill_id);
    case "agent_definition": return safe(record.agent_id);
    case "agent_version": return `${safe(record.agent_id)}@${String(record.version || "invalid")}`;
    case "agent_binding_snapshot": return `agent_binding_snapshot:${safe(record.binding_id)}`;
    case "skill_workspace_profile": return `skill_workspace_profile:${safe(record.workspace_id)}`;
    case "skill_lockfile": return `skill_lockfile:${safe(record.workspace_id)}`;
    case "skill_catalog_source": return safe(record.source_id);
    case "skill_evaluation": return safe(record.evaluation_id);
    case "skill_invocation": return safe(record.invocation_id);
    case "template": return `template:${safe(record.template_id)}`;
    case "orchestrator_profile": return `orchestrator_profile:${safe(record.orchestrator_id)}`;
    case "legacy_agent_profile": return `legacy_agent_profile:${safe(record.profile_id)}`;
    case "agent_team": return `agent_team:${safe(record.workspace_id)}/${safe(record.team_id)}`;
    case "mcp_server": return `mcp_server:${safe(record.workspace_id)}/${safe(record.server_id)}`;
    case "mcp_secret_envelope": return `mcp_secret:${safe(record.workspace_id)}/${safe(record.server_id)}`;
  }
}

function orderedRecords(input: RegistryBackfillInput): RegistryBackfillRecord[] {
  return [
    ...(input.workspaces || []).map((record) => ({ kind: "workspace", record } as const)),
    ...(input.workspaceMembers || []).map((record) => ({ kind: "workspace_member", record } as const)),
    ...(input.projects || []).map((record) => ({ kind: "project", record } as const)),
    ...(input.bindings || []).map((record) => ({ kind: "binding", record } as const)),
    ...(input.providerConnections || []).map((record) => ({ kind: "provider_connection", record } as const)),
    ...(input.providerDefinitions || []).map((record) => ({ kind: "provider_definition", record } as const)),
    ...(input.modelDeployments || []).map((record) => ({ kind: "model_deployment", record } as const)),
    ...(input.providerSecretEnvelopes || []).map((record) => ({ kind: "provider_secret_envelope", record } as const)),
    ...(input.skills || []).map((record) => ({ kind: "skill", record } as const)),
    ...(input.agentDefinitions || []).map((record) => ({ kind: "agent_definition", record } as const)),
    ...(input.agentVersions || []).map((record) => ({ kind: "agent_version", record } as const)),
    ...(input.bindingSnapshots || []).map((record) => ({ kind: "agent_binding_snapshot", record } as const)),
    ...(input.skillWorkspaceProfiles || []).map((record) => ({ kind: "skill_workspace_profile", record } as const)),
    ...(input.skillLockfiles || []).map((record) => ({ kind: "skill_lockfile", record } as const)),
    ...(input.skillCatalogSources || []).map((record) => ({ kind: "skill_catalog_source", record } as const)),
    ...(input.skillEvaluations || []).map((record) => ({ kind: "skill_evaluation", record } as const)),
    ...(input.skillInvocations || []).map((record) => ({ kind: "skill_invocation", record } as const)),
    ...(input.templates || []).map((record) => ({ kind: "template", record } as const)),
    ...(input.orchestratorProfiles || []).map((record) => ({ kind: "orchestrator_profile", record } as const)),
    ...(input.legacyAgentProfiles || []).map((record) => ({ kind: "legacy_agent_profile", record } as const)),
    ...(input.agentTeams || []).map((record) => ({ kind: "agent_team", record } as const)),
    ...(input.mcpServers || []).map((record) => ({ kind: "mcp_server", record } as const)),
    ...(input.mcpSecretEnvelopes || []).map((record) => ({ kind: "mcp_secret_envelope", record } as const)),
  ];
}

function mapRegistryItem(repository: RegistryRepository, item: RegistryBackfillRecord): void {
  switch (item.kind) {
    case "workspace": repository.upsertWorkspace(item.record); return;
    case "workspace_member": repository.upsertWorkspaceMember(item.record); return;
    case "project": repository.upsertProject(item.record); return;
    case "binding": repository.upsertBinding(item.record); return;
    case "provider_connection": repository.upsertProviderConnection(item.record); return;
    case "provider_definition": repository.upsertProviderDefinition(item.record); return;
    case "model_deployment": repository.upsertModelDeployment(item.record); return;
    case "provider_secret_envelope": repository.upsertProviderSecretEnvelope(item.record); return;
    case "skill": repository.upsertSkill(item.record); return;
    case "agent_definition": repository.insertAgentDefinition(item.record); return;
    case "agent_version":
      repository.insertAgentVersion(item.record);
      repository.applyAgentSkillPolicies({ agentId: item.record.agent_id, version: item.record.version, allowed: item.record.skill_policy.locked_skills, denied: item.record.skill_policy.denied_skills });
      return;
    case "agent_binding_snapshot": repository.insertAgentBindingSnapshot(item.record); return;
    case "skill_workspace_profile": repository.upsertSkillWorkspaceProfile(item.record); return;
    case "skill_lockfile": repository.replaceSkillLockfile(item.record); return;
    case "skill_catalog_source": repository.upsertSkillCatalogSource(item.record); return;
    case "skill_evaluation": repository.upsertSkillEvaluation(item.record); return;
    case "skill_invocation": repository.upsertSkillInvocation(item.record); return;
    case "template": repository.upsertWorkflowTemplate(item.record as never); return;
    case "orchestrator_profile": repository.upsertOrchestratorProfile(item.record as never); return;
    case "legacy_agent_profile": repository.upsertLegacyAgentProfile(item.record as never); return;
    case "agent_team": repository.upsertAgentTeam(item.record as never); return;
    case "mcp_server": repository.upsertMcpServer(item.record as never); return;
    case "mcp_secret_envelope": repository.upsertMcpSecretEnvelope(item.record as never); return;
  }
}

function quarantinedResult(repository: RegistryRepository, item: RegistryBackfillRecord, error: unknown, sourceDigest: string, now: () => Date): RegisteredBackfillItemResult {
  const reason = error instanceof Error ? error.message : String(error);
  repository.quarantine({
    domain: "registry", entity_key: itemKey(item), reason_code: reason.split(":", 1)[0] || "unsupported_registry_record",
    source_digest: sourceDigest, payload: redactSecrets(item.record), created_at: now().toISOString(),
  });
  return { status: "quarantined", targetDigest: null };
}

export function backfillRegistryDomain(input: RegistryBackfillInput): RegisteredBackfillResult {
  const records = orderedRecords(input);
  const sourceDigest = input.sourceDigest || canonicalDigest(records);
  const now = input.now || (() => new Date());
  const repository = new RegistryRepository(input.database);
  const registration: RegisteredDomainBackfill<RegistryBackfillRecord> = {
    domain: "registry",
    readerVersion: input.readerVersion,
    sourceDigest,
    items: records,
    entityKey: itemKey,
    sourceDigestForItem: (item) => canonicalDigest(item.record),
    migrateItem: ({ item }) => {
      try {
        mapRegistryItem(repository, item);
        const targetDigest = canonicalDigest(item.record);
        repository.recordEntityDigest("registry", itemKey(item), canonicalDigest(item.record), targetDigest, now().toISOString());
        return { status: "migrated", targetDigest };
      } catch (error) {
        return quarantinedResult(repository, item, error, canonicalDigest(item.record), now);
      }
    },
    targetDigest: sourceDigest,
    now,
  };
  return runRegisteredDomainBackfill(input.database, registration);
}

export function compareRegistryParity(database: RelationalDatabase, records: readonly RegistryBackfillRecord[]): RegistryParityReport {
  const repository = new RegistryRepository(database);
  const report: RegistryParityReport = { checked: 0, matched: 0, mismatches: [], quarantined: 0 };
  for (const item of records) {
    const expectedDigest = canonicalDigest(item.record);
    const stored = repository.getEntityDigest("registry", itemKey(item));
    if (!stored) {
      report.quarantined += 1;
      continue;
    }
    report.checked += 1;
    if (stored.source_digest === expectedDigest && stored.target_digest === expectedDigest) report.matched += 1;
    else report.mismatches.push({ kind: item.kind, entityKey: itemKey(item), expectedDigest, actualDigest: stored.target_digest });
  }
  return report;
}
