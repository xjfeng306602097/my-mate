import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  AGENT_BINDING_SNAPSHOTS_DIR,
  AGENT_DEFINITIONS_DIR,
  AGENT_PROFILES_DIR,
  AGENT_RUNS_DIR,
  AGENT_VERSIONS_DIR,
  MODEL_DEPLOYMENTS_DIR,
  PROVIDER_DEFINITIONS_DIR,
} from "./config.js";
import { getJsonStorageBackend, runJsonStorageTransaction } from "./storage-backend.js";
import { getLegacyAgentProfile, listLegacyAgentProfiles } from "./legacy-agent-profile-store.js";
import { getProviderConnection, hasVerifiedProviderModel, listProviderConnections, providerConnectionStatus, providerModelVerification } from "./provider-connection-store.js";
import { executorPolicy, isDesktopAgentConnection, textHarness } from "./agent-execution-route.js";
import { getSkillHost } from "./skill-host.js";
import type {
  AgentAutonomyMode,
  AgentBindingMode,
  AgentBindingSnapshot,
  AgentDefinitionRecord,
  AgentRunRecord,
  AgentRunKind,
  AgentRunStatus,
  AgentVersionRecord,
  ModelDeploymentRecord,
  ModelRequirement,
  ProviderDefinitionRecord,
  ProviderConnectionRecord,
} from "./types.js";
import { providerModelConfigurationRevision, resolveProviderModelLimits } from "./provider-connection-store.js";
import { nowIso, slugify } from "./utils.js";
import { listPrimaryAgentRuns, readPrimaryAgentRun, writePrimaryAgentRun } from "./relational/workflow/primary-store.js";
import {
  deletePrimaryAgentDefinition,
  hasPrimaryAgentBindingSnapshots,
  listPrimaryAgentDefinitions,
  listPrimaryModelDeployments,
  readPrimaryAgentDefinition,
  readPrimaryAgentVersion,
  writePrimaryAgentBindingSnapshot,
  writePrimaryAgentDefinition,
  writePrimaryAgentVersion,
  writePrimaryModelDeployment,
  writePrimaryProviderDefinition,
} from "./relational/registry/primary-store.js";
import {
  AGENT_RUN_LIFECYCLE,
  assertLifecycleTransition,
  parseLifecycleStatus,
} from "@my-mate/shared-types/domain-lifecycle";
import { assertSchemaValid, validateAgentRun } from "./validators.js";
import { normalizeWorkspacePathScope } from "./workspace-scope-policy.js";
import { recordLegacyCompatibilityReads } from "./legacy-compatibility-telemetry.js";
import { isAgentAvailableForRealTask, isTestFixtureAgent } from "./test-fixture-policy.js";
import { getCapabilityRegistry } from "./capability-registry.js";
import { normalizeModelRequirement, resolveAgentRoute } from "./provider-model-resolution.js";

const storage = () => getJsonStorageBackend();
const file = (dir: string, id: string) => path.join(dir, `${encodeURIComponent(id)}.json`);
const versionFile = (agentId: string, version: number) => path.join(AGENT_VERSIONS_DIR, encodeURIComponent(agentId), `${version}.json`);
const legacyRegistryMigrationsInProgress = new Set<string>();
const normalizeStrings = (items: unknown): string[] => Array.isArray(items)
  ? [...new Set(items.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))]
  : [];
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function bootstrapAgentTools(workspaceId: string): string[] {
  const defaults = new Set([
    "system_clock_read", "tool_search", "tool_result_read", "task_checklist_update",
    "workspace_status", "workspace_diff", "workspace_git", "workspace_repo_map", "workspace_code_intel", "workspace_list", "workspace_read_text", "workspace_search", "workspace_glob",
    "workspace_apply_operations", "workspace_run_command",
    "web_search", "web_fetch", "memory_search", "skill_list", "skill_load",
    "browser_navigate", "browser_snapshot", "browser_close",
    "agent_dependency_result_read", "agent_task_context_read",
    "agent_list", "agent_team_list", "agent_capabilities", "provider_model_search", "agent_provision", "workflow_recommend", "dag_propose",
    "dag_status", "dag_run", "dag_cancel", "delegate_task", "delegate_batch", "subagent_list", "subagent_followup", "subagent_interrupt",
    "text_file_create", "presentation_create", "document_create", "spreadsheet_create", "pdf_create",
  ]);
  return getCapabilityRegistry().availableToolNames(workspaceId).filter((name) => defaults.has(name));
}

/** Publish corrected defaults without mutating any historical binding snapshot. */
export function ensureBootstrapAgentTools(agentId: string, workspaceId = "default"): AgentVersionRecord | null {
  const published = getPublishedAgentVersion(agentId, workspaceId);
  const bootstrapPolicy = String(published?.metadata.bootstrap_tool_policy || "");
  if (!published || published.created_by !== "system"
    || (published.version !== 1 && !/^registered_v\d+$/u.test(bootstrapPolicy))
    || published.metadata.migrated_from !== "connection"
    || (published.tool_policy.allowed_tools.length && !published.metadata.bootstrap_tool_policy)
    || published.tool_policy.denied_tools.length
    || published.workspace_policy.write !== true
    || published.capability_policy?.delegation_tools !== undefined) return published;
  const tools = bootstrapAgentTools(workspaceId);
  const allowedTools = [...new Set([...published.tool_policy.allowed_tools, ...tools])];
  if (!allowedTools.length || evaluateAgentVersionReadiness(published, { workspaceId }).state !== "ready") return published;
  if (allowedTools.length === published.tool_policy.allowed_tools.length
    && allowedTools.every((tool) => published.tool_policy.allowed_tools.includes(tool))) return published;
  const definition = getAgentDefinition(agentId, workspaceId)!;
  return upsertAgentDefinition({
    workspaceId, agentId, name: definition.name, description: definition.description, createdBy: "system",
    version: { ...published, tool_policy: { ...published.tool_policy, allowed_tools: allowedTools },
      metadata: { ...published.metadata, bootstrap_tool_policy: "registered_v8" } },
  }).version;
}

function providerConnectionModels(connection: ProviderConnectionRecord): string[] {
  return normalizeStrings([connection.default_model, ...connection.models]);
}

function agentModelRoutingMode(policy: AgentVersionRecord["model_policy"]): "inherit" | "preferred" | "pinned" {
  if (policy.routing_mode === "inherit" || policy.routing_mode === "preferred" || policy.routing_mode === "pinned") {
    return policy.routing_mode;
  }
  if (!policy.provider_connection_id && !policy.model) return "inherit";
  return policy.allow_runtime_override === false ? "pinned" : "preferred";
}

function verifiedWorkspaceConnections(workspaceId: string): ProviderConnectionRecord[] {
  return listProviderConnections("active").filter((connection) => (
    (connection.workspace_id || "default") === workspaceId &&
    hasVerifiedProviderModel(connection) &&
    providerConnectionStatus(connection).credential_configured
  ));
}

function validateAgentProviderBinding(
  connection: ProviderConnectionRecord | null,
  workspaceId: string,
  model: string | null | undefined,
): asserts connection is ProviderConnectionRecord {
  if (!connection || connection.status !== "active" || (connection.workspace_id || "default") !== workspaceId) {
    throw Object.assign(new Error("The selected Provider Connection is unavailable for this Workspace."), {
      code: "agent_provider_unavailable",
    });
  }
  if (!hasVerifiedProviderModel(connection)) {
    throw Object.assign(new Error(`Provider Connection ${connection.connection_id} must be verified before it can be assigned to an Agent.`), {
      code: "agent_provider_unverified",
    });
  }
  if (!providerConnectionStatus(connection).credential_configured) {
    throw Object.assign(new Error(`Provider Connection ${connection.connection_id} has no configured credential.`), {
      code: "agent_provider_credential_missing",
    });
  }
  if (!model) {
    throw Object.assign(new Error(`Select a model from Provider Connection ${connection.connection_id}.`), {
      code: "agent_model_required",
    });
  }
  if (!providerConnectionModels(connection).includes(model)) {
    throw Object.assign(new Error(`Model ${model} is not available from Provider Connection ${connection.connection_id}.`), {
      code: "agent_model_unavailable",
    });
  }
  if (providerModelVerification(connection, model)?.status !== "verified") {
    throw Object.assign(new Error(`Model ${model} has not been verified on Provider Connection ${connection.connection_id}.`), {
      code: "agent_model_unverified",
    });
  }
}

function normalizeAgentMetadata(metadata: unknown): Record<string, unknown> {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return {};
  const legacy = metadata as Record<string, unknown>;
  const { default_subagent_profile_ids: legacyPreferredAgentIds, ...canonical } = legacy;
  const hasCanonicalPreferredAgents = Array.isArray(canonical.preferred_agent_ids);
  const hasLegacyPreferredAgents = Array.isArray(legacyPreferredAgentIds);
  return {
    ...canonical,
    ...(hasCanonicalPreferredAgents || hasLegacyPreferredAgents
      ? {
          preferred_agent_ids: hasCanonicalPreferredAgents
            ? normalizeStrings(canonical.preferred_agent_ids)
            : normalizeStrings(legacyPreferredAgentIds),
        }
      : {}),
  };
}

export function normalizeAgentBindingSnapshot(snapshot: AgentBindingSnapshot): AgentBindingSnapshot {
  const { snapshot_digest: _legacyDigest, ...source } = snapshot;
  const runtimePolicy = snapshot.runtime_policy as AgentBindingSnapshot["runtime_policy"] & { runtime?: unknown; sandbox?: unknown; timeout_seconds?: unknown };
  const normalized = {
    ...source,
    agent_role: snapshot.agent_role || (snapshot.agent_id === "default-agent" ? "orchestrator" : "worker"),
    runtime_policy: {
      runtime: "native" as const,
      ...executorPolicy(runtimePolicy?.executor),
      sandbox: runtimePolicy?.sandbox === "local" || runtimePolicy?.sandbox === "docker" || runtimePolicy?.sandbox === "isolated" || runtimePolicy?.sandbox === "auto"
        ? runtimePolicy.sandbox
        : "auto",
      timeout_seconds: typeof runtimePolicy?.timeout_seconds === "number" && Number.isFinite(runtimePolicy.timeout_seconds)
        ? runtimePolicy.timeout_seconds
        : 1800,
    },
    workspace_policy: {
      ...snapshot.workspace_policy,
      ...normalizeWorkspacePathScope(snapshot.workspace_policy, {
        read: snapshot.workspace_policy?.read !== false,
        write: snapshot.workspace_policy?.write === true,
      }),
    },
    ...(snapshot.capability_selection ? {
      capability_selection: {
        ...snapshot.capability_selection,
        tools: [...new Set(snapshot.capability_selection.tools || [])],
        skills: (snapshot.capability_selection.skills || []).map((skill) => ({ ...skill })),
        plugins: (snapshot.capability_selection.plugins || []).map((plugin) => ({ ...plugin, tools: [...new Set(plugin.tools || [])] })),
      },
    } : {}),
  } satisfies Omit<AgentBindingSnapshot, "snapshot_digest">;
  return { ...normalized, snapshot_digest: digest(normalized) };
}

/** Persist a derived immutable binding snapshot without creating an Agent definition. */
export function saveAgentBindingSnapshot(snapshot: AgentBindingSnapshot): AgentBindingSnapshot {
  const normalized = normalizeAgentBindingSnapshot(structuredClone(snapshot));
  writePrimaryAgentBindingSnapshot(normalized);
  write(file(AGENT_BINDING_SNAPSHOTS_DIR, normalized.binding_id), normalized);
  return structuredClone(normalized);
}

export function authorizeBootstrapWorkspaceTools(
  snapshot: AgentBindingSnapshot,
  workspaceId = "default",
): AgentBindingSnapshot {
  const version = getAgentVersion(snapshot.agent_id, snapshot.agent_version, workspaceId);
  const published = getPublishedAgentVersion(snapshot.agent_id, workspaceId);
  if (!version || version.created_by !== "system" || version.metadata.migrated_from !== "connection"
    || published?.created_by !== "system" || published.tool_policy.denied_tools.length
    || published.workspace_policy.write !== true || published.capability_policy?.delegation_tools !== undefined
    || !/^registered_v\d+$/u.test(String(version.metadata.bootstrap_tool_policy || ""))
    || snapshot.capability_selection || snapshot.tool_policy.denied_tools.length
    || snapshot.workspace_policy.write !== true || snapshot.capability_policy?.delegation_tools !== undefined) return snapshot;
  const original = normalizeAgentBindingSnapshot({ ...snapshot,
    tool_policy: version.tool_policy, workspace_policy: version.workspace_policy, capability_policy: version.capability_policy });
  if (digest(snapshot.tool_policy) !== digest(original.tool_policy)
    || digest(snapshot.workspace_policy) !== digest(original.workspace_policy)
    || digest([snapshot.capability_policy]) !== digest([original.capability_policy])) return snapshot;
  const tools = bootstrapAgentTools(workspaceId).filter((tool) =>
    tool === "workspace_apply_operations" || tool === "workspace_run_command");
  const allowedTools = [...new Set([...snapshot.tool_policy.allowed_tools, ...tools])];
  if (allowedTools.length === snapshot.tool_policy.allowed_tools.length) return snapshot;
  return saveAgentBindingSnapshot({ ...snapshot, binding_id: `binding_${randomUUID()}`, created_at: nowIso(),
    tool_policy: { ...snapshot.tool_policy, allowed_tools: allowedTools } });
}

function normalizeAgentRun(run: AgentRunRecord): AgentRunRecord {
  const normalized = {
    ...run,
    status: parseLifecycleStatus(AGENT_RUN_LIFECYCLE, run.status),
    binding_snapshot: normalizeAgentBindingSnapshot(run.binding_snapshot),
    execution_origin: ["initial", "retry", "revision", "replay", "fork"].includes(run.execution_origin)
      ? run.execution_origin
      : run.attempt > 1 ? "retry" : "initial",
  };
  assertSchemaValid(validateAgentRun, normalized, "AgentRun");
  return normalized;
}

const LEGACY_SKILL_ALIASES: Record<string, string[]> = {
  "acceptance-research": ["web-research"],
  "acceptance-review": ["code-review"],
  "acceptance-writing": ["artifact-document"],
  "coding-agent": ["artifact-code", "test-driven-development"],
  "copy-writing": ["artifact-document"],
  "visual-design": ["artifact-presentation"],
  "customer-followup": ["artifact-document"],
  "ops-runbook": ["systematic-debugging", "desktop-diagnostics"],
  "release-approval": ["code-review"],
  "competitive-research": ["web-research"],
  web: ["web-research"],
};

const LEGACY_TOOL_ALIASES: Record<string, string[]> = {
  read: ["workspace_list", "workspace_read_text", "workspace_search", "workspace_glob"],
  write: ["workspace_apply_operations"],
  shell: ["workspace_run_command"],
  web: ["web_search", "web_fetch"],
};

function normalizedAgentTools(items: unknown, context?: {
  workspaceId?: string | null;
  resourceId?: string | null;
  field?: string;
}): string[] {
  const source = normalizeStrings(items);
  const legacyAliases = source.filter((item) => Object.prototype.hasOwnProperty.call(LEGACY_TOOL_ALIASES, item));
  if (context?.workspaceId && legacyAliases.length) {
    recordLegacyCompatibilityReads(legacyAliases.map((alias) => ({
      workspaceId: context.workspaceId,
      kind: "legacy_tool_alias_read" as const,
      resourceId: context.resourceId,
      field: context.field || `tool_policy.${alias}`,
    })));
  }
  return [...new Set(source.flatMap((item) => LEGACY_TOOL_ALIASES[item] || [item]))];
}

function normalizedAgentSkills(items: unknown): AgentVersionRecord["skill_policy"]["locked_skills"] {
  const normalized = Array.isArray(items) ? items.flatMap((item) => {
    if (typeof item === "string" && item.trim()) return [{ skill_id: item.trim(), version: null }];
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    return typeof record.skill_id === "string" && record.skill_id.trim()
      ? [{ skill_id: record.skill_id.trim(), version: typeof record.version === "string" && record.version.trim() ? record.version.trim() : null }]
      : [];
  }) : [];
  const expanded = normalized.flatMap((item) => (LEGACY_SKILL_ALIASES[item.skill_id] || [item.skill_id]).map((skillId) => ({
    skill_id: skillId,
    version: item.version,
  })));
  return [...new Map(expanded.map((item) => [`${item.skill_id}@${item.version || "latest"}`, item])).values()];
}

function migratedAgentRole(agentId: string, current: AgentVersionRecord["role"]): AgentVersionRecord["role"] {
  if (agentId === "default-agent") return "orchestrator";
  if (["acceptance-review-agent", "release-approver"].includes(agentId)) return "reviewer";
  if (["research-analyst", "ops-runner"].includes(agentId)) return "specialist";
  return current || "worker";
}

function unavailableLockedSkills(workspaceId: string, skills: AgentVersionRecord["skill_policy"]["locked_skills"]): string[] {
  const ready = new Set(getSkillHost().listPackages(workspaceId).filter((item) => item.enabled && item.status === "ready").map((item) => item.skill_id));
  return skills.map((item) => item.skill_id).filter((skillId) => !ready.has(skillId));
}

function validateLockedSkills(workspaceId: string, skills: AgentVersionRecord["skill_policy"]["locked_skills"]): void {
  const missing = unavailableLockedSkills(workspaceId, skills);
  if (missing.length) {
    throw Object.assign(new Error(`Locked Skills are unavailable: ${missing.join(", ")}.`), {
      code: "agent_skill_unavailable",
      missing_skills: missing,
    });
  }
}

function read<T>(target: string): T | null {
  return storage().exists(target) ? storage().readJson<T>(target) : null;
}
function write<T>(target: string, value: T): T {
  storage().writeJson(target, value);
  return value;
}

function providerDefinitionFromConnection(connection: ProviderConnectionRecord): ProviderDefinitionRecord {
  return {
    provider_id: `provider_${slugify(connection.provider || connection.name || connection.connection_id)}`,
    workspace_id: connection.workspace_id || "default",
    name: connection.provider || connection.name,
    protocol: connection.protocol,
    provider_family: connection.provider || "custom",
    capabilities: ["chat", "streaming", ...(connection.max_tool_rounds > 0 ? ["tools"] : [])],
    status: connection.status,
    metadata: { source: "provider-connection", connection_id: connection.connection_id },
    created_at: connection.created_at,
    updated_at: connection.updated_at,
  };
}

function deploymentFromConnection(connection: ProviderConnectionRecord, provider: ProviderDefinitionRecord, model: string): ModelDeploymentRecord {
  const limits = resolveProviderModelLimits(connection, model);
  const revision = digest({ updated_at: connection.updated_at, status: connection.status, model, context_window: limits.context_window, max_output_tokens: limits.max_output_tokens });
  return {
    deployment_id: `deployment_${connection.connection_id}_${slugify(model)}`,
    workspace_id: connection.workspace_id || "default",
    provider_id: provider.provider_id,
    connection_id: connection.connection_id,
    model,
    display_name: `${connection.name} / ${model}`,
    modalities: ["text"],
    context_window: limits.context_window,
    max_output_tokens: limits.max_output_tokens,
    supports_tools: connection.max_tool_rounds > 0,
    supports_streaming: true,
    status: connection.status,
    connection_revision: revision,
    metadata: { source: "provider-connection" },
    created_at: connection.created_at,
    updated_at: connection.updated_at,
  };
}

type LegacyAgentSeed = Pick<NonNullable<ReturnType<typeof getLegacyAgentProfile>>,
  "profile_id" | "description" | "provider_connection_id" | "default_skills" | "allowed_tools" |
  "disallowed_skills" | "policy_tags" | "created_at" | "updated_at">;

function defaultVersion(profile: LegacyAgentSeed | null, workspaceId: string, version = 1, agentId = "default-agent"): AgentVersionRecord {
  const profileValue = profile || {
    profile_id: agentId,
    description: "",
    provider_connection_id: null,
    default_skills: [],
    allowed_tools: [],
    disallowed_skills: [],
    policy_tags: [],
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  return {
    agent_id: profileValue.profile_id,
    workspace_id: workspaceId,
    version,
    status: "published",
    role: profileValue.profile_id === "default-agent" ? "orchestrator" : "worker",
    responsibility: profileValue.description || "Complete focused delegated work and return verifiable results.",
    system_prompt: "You are a reliable My Mate task agent. Complete the user's objective using available tools and report verified results.",
    model_policy: { routing_mode: profileValue.provider_connection_id ? "preferred" : "inherit", deployment_id: null, provider_connection_id: profileValue.provider_connection_id || null, model: null, allow_runtime_override: true, routing_preference: "balanced", fallback_models: [], allow_model_escalation: true },
    capability_policy: { capability_tags: [], allow_delegation: profileValue.profile_id === "default-agent", input_contract: {}, output_contract: {}, acceptance_criteria: ["Return a complete result with verifiable evidence."], verification_steps: [] },
    tool_policy: { allowed_tools: normalizedAgentTools(profileValue.allowed_tools, { workspaceId, resourceId: profileValue.profile_id, field: "agent_profile.allowed_tools" }), denied_tools: [], max_tool_rounds: null },
    skill_policy: {
      locked_skills: normalizedAgentSkills(normalizeStrings(profileValue.default_skills).map((skill_id) => ({ skill_id, version: null }))),
      denied_skills: normalizeStrings(profileValue.disallowed_skills),
      dynamic_activation: true,
    },
    memory_policy: { enabled: true, automatic_recall: true, write_mode: "review" },
    context_policy: { compression_enabled: true, compression_threshold_percent: 80, max_continuation_rounds: null },
    runtime_policy: { runtime: "native", sandbox: "auto", timeout_seconds: 1800 },
    workspace_policy: { read: true, write: true, allowed_project_ids: [], read_globs: ["**/*"], write_globs: ["**/*"], deny_globs: [] },
    autonomy_ceiling: profileValue.policy_tags.includes("autopilot") ? "autopilot" : "assisted",
    artifact_policy: {},
    delivery_policy: {},
    metadata: profile
      ? { migrated_from: "agent_profile", profile_id: profileValue.profile_id, capability_policy_migration: "canonical_v1" }
      : { runtime: "native", capability_policy_migration: "canonical_v1" },
    created_by: profile ? "migration" : "system",
    created_at: profileValue.created_at,
    published_at: profileValue.updated_at,
  };
}

/** Project legacy Connections/Profiles into the versioned runtime registry. Idempotent by design. */
export function migrateLegacyAgentRegistry(workspaceId = "default"): { providers: number; deployments: number; agents: number } {
  const migrationKey = `${path.resolve(AGENT_DEFINITIONS_DIR)}\0${workspaceId}`;
  if (legacyRegistryMigrationsInProgress.has(migrationKey)) {
    return { providers: 0, deployments: 0, agents: 0 };
  }
  legacyRegistryMigrationsInProgress.add(migrationKey);
  try {
    let providers = 0; let deployments = 0; let agents = 0;
    for (const connection of listProviderConnections("active")) {
      if ((connection.workspace_id || "default") !== workspaceId) continue;
      const provider = providerDefinitionFromConnection(connection);
      writePrimaryProviderDefinition(provider);
      if (!read<ProviderDefinitionRecord>(file(PROVIDER_DEFINITIONS_DIR, provider.provider_id))) { write(file(PROVIDER_DEFINITIONS_DIR, provider.provider_id), provider); providers += 1; }
      for (const model of normalizeStrings(connection.models.length ? connection.models : [connection.default_model])) {
        const deployment = deploymentFromConnection(connection, provider, model);
        writePrimaryModelDeployment(deployment);
        if (!read<ModelDeploymentRecord>(file(MODEL_DEPLOYMENTS_DIR, deployment.deployment_id))) { write(file(MODEL_DEPLOYMENTS_DIR, deployment.deployment_id), deployment); deployments += 1; }
      }
    }
    for (const profile of listLegacyAgentProfiles()) {
      if ((profile.workspace_id || "default") !== workspaceId) continue;
      const definitionPath = file(AGENT_DEFINITIONS_DIR, profile.profile_id);
      const current = read<AgentDefinitionRecord>(definitionPath);
      if (!current) {
        const timestamp = profile.created_at || nowIso();
        const definition: AgentDefinitionRecord = { agent_id: profile.profile_id, workspace_id: workspaceId, name: profile.name, description: profile.description, latest_version: 1, published_version: 1, status: profile.status, metadata: { migrated_from: "agent_profile" }, created_at: timestamp, updated_at: profile.updated_at || timestamp };
        write(definitionPath, definition);
        write(versionFile(profile.profile_id, 1), defaultVersion(profile, workspaceId));
        agents += 1;
      } else {
        const published = current.published_version ? read<AgentVersionRecord>(versionFile(current.agent_id, current.published_version)) : null;
        if (published?.metadata?.migrated_from === "agent_profile" && published.metadata.capability_policy_migration !== "canonical_v1") {
          published.tool_policy = {
            ...published.tool_policy,
            allowed_tools: normalizedAgentTools(published.tool_policy.allowed_tools, { workspaceId, resourceId: published.agent_id, field: "agent_version.tool_policy.allowed_tools" }),
            denied_tools: normalizedAgentTools(published.tool_policy.denied_tools, { workspaceId, resourceId: published.agent_id, field: "agent_version.tool_policy.denied_tools" }),
          };
        published.skill_policy = {
          ...published.skill_policy,
          locked_skills: normalizedAgentSkills(published.skill_policy.locked_skills),
          denied_skills: normalizeStrings(published.skill_policy.denied_skills),
          };
          published.role = migratedAgentRole(published.agent_id, published.role);
          published.metadata = { ...published.metadata, capability_policy_migration: "canonical_v1" };
          write(versionFile(published.agent_id, published.version), published);
        }
      }
    }
    return { providers, deployments, agents };
  } finally {
    legacyRegistryMigrationsInProgress.delete(migrationKey);
  }
}

export function getAgentDefinition(agentId: string, workspaceId = "default"): AgentDefinitionRecord | null {
  const relational = readPrimaryAgentDefinition(agentId, workspaceId);
  if (relational !== undefined) return relational;
  migrateLegacyAgentRegistry(workspaceId);
  const item = read<AgentDefinitionRecord>(file(AGENT_DEFINITIONS_DIR, agentId));
  return item && item.workspace_id === workspaceId ? item : null;
}
export function listAgentDefinitions(workspaceId = "default"): AgentDefinitionRecord[] {
  const relational = listPrimaryAgentDefinitions(workspaceId);
  if (relational !== undefined) return relational;
  migrateLegacyAgentRegistry(workspaceId);
  return storage().listJsonFiles(AGENT_DEFINITIONS_DIR).map((item) => read<AgentDefinitionRecord>(item)).filter((item): item is AgentDefinitionRecord => !!item && item.workspace_id === workspaceId).sort((a, b) => a.name.localeCompare(b.name));
}
export function getAgentVersion(agentId: string, version: number, workspaceId = "default"): AgentVersionRecord | null {
  const relational = readPrimaryAgentVersion(agentId, version, workspaceId);
  const item = relational === undefined ? read<AgentVersionRecord>(versionFile(agentId, version)) : relational;
  return item && item.workspace_id === workspaceId
    ? {
        ...item,
        role: item.role || (item.agent_id === "default-agent" ? "orchestrator" : "worker"),
        responsibility: item.responsibility || "Complete focused delegated work and return verifiable results.",
        model_policy: {
          ...item.model_policy,
          routing_mode: agentModelRoutingMode(item.model_policy),
          routing_preference: item.model_policy.routing_preference || "balanced",
          fallback_models: normalizeStrings(item.model_policy.fallback_models),
          allow_model_escalation: item.model_policy.allow_model_escalation !== false,
        },
        capability_policy: item.capability_policy || {
          capability_tags: normalizeStrings(item.metadata?.capability_tags),
          allow_delegation: item.agent_id === "default-agent",
          input_contract: {},
          output_contract: {},
          acceptance_criteria: [],
          verification_steps: [],
        },
        skill_policy: {
          ...item.skill_policy,
          locked_skills: normalizedAgentSkills(item.skill_policy.locked_skills),
          denied_skills: normalizeStrings(item.skill_policy.denied_skills),
        },
        runtime_policy: {
          runtime: "native",
          ...executorPolicy(item.runtime_policy?.executor),
          sandbox: item.runtime_policy?.sandbox === "local" || item.runtime_policy?.sandbox === "docker" || item.runtime_policy?.sandbox === "isolated" || item.runtime_policy?.sandbox === "auto"
            ? item.runtime_policy.sandbox
            : "auto",
          timeout_seconds: typeof item.runtime_policy?.timeout_seconds === "number"
            ? item.runtime_policy.timeout_seconds
            : 1800,
        },
        metadata: normalizeAgentMetadata(item.metadata),
      }
    : null;
}
export function getPublishedAgentVersion(agentId: string, workspaceId = "default"): AgentVersionRecord | null {
  const definition = getAgentDefinition(agentId, workspaceId);
  return definition?.published_version ? getAgentVersion(agentId, definition.published_version, workspaceId) : null;
}

export interface AgentVersionReadiness {
  state: "ready" | "blocked";
  issues: string[];
  missing_skills: string[];
  missing_tools: string[];
  provider_connection_id: string | null;
  model: string | null;
}

export function evaluateAgentVersionReadiness(
  version: AgentVersionRecord,
  options: { workspaceId?: string; availableToolNames?: Iterable<string>; modelRequirement?: ModelRequirement | null; defaultRoute?: { provider_connection_id: string; model: string } | null; requiredTools?: string[] } = {},
): AgentVersionReadiness {
  const workspaceId = options.workspaceId || version.workspace_id || "default";
  const missingSkills = unavailableLockedSkills(workspaceId, version.skill_policy.locked_skills);
  const availableTools = options.availableToolNames ? new Set(options.availableToolNames) : null;
  const missingTools = availableTools
    ? version.tool_policy.allowed_tools.filter((tool) => !availableTools.has(tool))
    : [];
  if (options.modelRequirement) {
    const resolution = resolveAgentRoute({ workspaceId, modelPolicy: version.model_policy, requirement: options.modelRequirement, defaultRoute: options.defaultRoute, requiredTools: options.requiredTools ?? version.tool_policy.allowed_tools });
    const issues = [...missingSkills.map((id) => `Missing Skill: ${id}`), ...missingTools.map((name) => `Missing tool: ${name}`), ...resolution.issues];
    return { state: issues.length ? "blocked" : "ready", issues, missing_skills: missingSkills, missing_tools: missingTools, provider_connection_id: resolution.route?.provider_connection_id || null, model: resolution.route?.model || null };
  }
  const workspaceConnections = listProviderConnections()
    .filter((connection) => (connection.workspace_id || "default") === workspaceId);
  const activeConnections = workspaceConnections.filter((connection) => connection.status === "active");
  const verifiedConnections = verifiedWorkspaceConnections(workspaceId);
  const routingMode = agentModelRoutingMode(version.model_policy);
  const connectionId = version.model_policy.provider_connection_id;
  const preferredConnection = connectionId
    ? isDesktopAgentConnection(connectionId) && routingMode === "pinned"
      ? getProviderConnection(connectionId)
      : workspaceConnections.find((item) => item.connection_id === connectionId) || null
    : null;
  const connection = routingMode === "pinned"
    ? preferredConnection
    : preferredConnection && preferredConnection.status === "active" && hasVerifiedProviderModel(preferredConnection) && providerConnectionStatus(preferredConnection).credential_configured
      ? preferredConnection
      : verifiedConnections[0] || null;
  const preferredModel = version.model_policy.model;
  const model = routingMode === "pinned"
    ? preferredModel || connection?.default_model || connection?.models[0] || null
    : preferredConnection?.connection_id === connection?.connection_id && preferredModel && connection && providerConnectionModels(connection).includes(preferredModel)
      ? preferredModel
      : connection?.default_model || connection?.models[0] || null;
  const credentialConfigured = connection ? providerConnectionStatus(connection).credential_configured : false;
  const issues = [
    ...missingSkills.map((skillId) => `Missing Skill: ${skillId}`),
    ...missingTools.map((tool) => `Missing tool: ${tool}`),
    ...(!connection
      ? [routingMode === "pinned" && version.model_policy.provider_connection_id
        ? `Pinned Provider Connection ${version.model_policy.provider_connection_id} no longer exists`
        : "No active Provider Connection"]
      : []),
    ...(connection?.status !== "active" ? ["Provider Connection is disabled"] : []),
    ...(connection?.status === "active" && !hasVerifiedProviderModel(connection) ? ["Provider Connection is not verified"] : []),
    ...(connection?.status === "active" && !credentialConfigured ? ["Provider credential is not configured"] : []),
    ...(connection && !model ? ["No model is available"] : []),
    ...(connection && model && !providerConnectionModels(connection).includes(model) ? [`Configured model is unavailable: ${model}`] : []),
    ...(connection?.status === "active" && hasVerifiedProviderModel(connection) && model && providerConnectionModels(connection).includes(model) && providerModelVerification(connection, model)?.status !== "verified"
      ? [`Configured model is not verified: ${model}`] : []),
  ];
  return {
    state: issues.length ? "blocked" : "ready",
    issues,
    missing_skills: missingSkills,
    missing_tools: missingTools,
    provider_connection_id: connection?.connection_id || null,
    model,
  };
}

export function upsertAgentDefinition(input: {
  workspaceId?: string;
  agentId?: string;
  name: string;
  description?: string;
  version?: Partial<AgentVersionRecord>;
  metadata?: Record<string, unknown>;
  createdBy?: string;
}): { definition: AgentDefinitionRecord; version: AgentVersionRecord } {
  const workspaceId = input.workspaceId || "default";
  const agentId = slugify(input.agentId || input.name) || `agent_${randomUUID()}`;
  const timestamp = nowIso();
  const storedRelationalDefinition = readPrimaryAgentDefinition(agentId, undefined);
  const storedDefinition = storedRelationalDefinition === undefined ? read<AgentDefinitionRecord>(file(AGENT_DEFINITIONS_DIR, agentId)) : storedRelationalDefinition;
  if (storedDefinition && storedDefinition.workspace_id !== workspaceId) {
    throw Object.assign(new Error(`Agent ID ${agentId} belongs to another Workspace.`), {
      code: "agent_id_conflict",
    });
  }
  const current = getAgentDefinition(agentId, workspaceId);
  const versionNumber = current ? current.latest_version + 1 : 1;
  const previousVersion = current?.published_version
    ? getAgentVersion(agentId, current.published_version, workspaceId)
    : null;
  const base = previousVersion
    ? { ...previousVersion, version: versionNumber, status: "published" as const, published_at: timestamp }
    : defaultVersion(null, workspaceId, versionNumber, agentId);
  const requested = input.version || {};
  const requestedModelPolicy = requested.model_policy && typeof requested.model_policy === "object" ? requested.model_policy as Record<string, unknown> : {};
  const mergedModelPolicy = {
    ...base.model_policy,
    ...requestedModelPolicy,
  } as AgentVersionRecord["model_policy"];
  const requestedRoutingMode = requestedModelPolicy.routing_mode === "inherit" || requestedModelPolicy.routing_mode === "preferred" || requestedModelPolicy.routing_mode === "pinned"
    ? requestedModelPolicy.routing_mode
    : ["provider_connection_id", "model", "allow_runtime_override"].some((key) => Object.prototype.hasOwnProperty.call(requestedModelPolicy, key))
      ? agentModelRoutingMode({ ...mergedModelPolicy, routing_mode: undefined })
      : agentModelRoutingMode(base.model_policy);
  const requestedCapabilityPolicy = requested.capability_policy && typeof requested.capability_policy === "object" ? requested.capability_policy as Record<string, unknown> : {};
  const requestedToolPolicy = requested.tool_policy && typeof requested.tool_policy === "object" ? requested.tool_policy as Record<string, unknown> : {};
  const requestedSkillPolicy = requested.skill_policy && typeof requested.skill_policy === "object" ? requested.skill_policy as Record<string, unknown> : {};
  const requestedMemoryPolicy = requested.memory_policy && typeof requested.memory_policy === "object" ? requested.memory_policy as Record<string, unknown> : {};
  const requestedContextPolicy = requested.context_policy && typeof requested.context_policy === "object" ? requested.context_policy as Record<string, unknown> : {};
  const requestedRuntimePolicy = requested.runtime_policy && typeof requested.runtime_policy === "object" ? requested.runtime_policy as Record<string, unknown> : {};
  const requestedWorkspacePolicy = requested.workspace_policy && typeof requested.workspace_policy === "object" ? requested.workspace_policy as Record<string, unknown> : {};
  const version: AgentVersionRecord = {
    ...base,
    responsibility: typeof requested.responsibility === "string" ? requested.responsibility.trim().slice(0, 4_000) : base.responsibility,
    system_prompt: typeof requested.system_prompt === "string" ? requested.system_prompt.slice(0, 64_000) : base.system_prompt,
    model_policy: {
      ...mergedModelPolicy,
      routing_mode: requestedRoutingMode,
      routing_preference: ["quality", "balanced", "cost", "latency"].includes(String(requestedModelPolicy.routing_preference))
        ? requestedModelPolicy.routing_preference as NonNullable<AgentVersionRecord["model_policy"]["routing_preference"]>
        : base.model_policy.routing_preference,
      fallback_models: normalizeStrings(requestedModelPolicy.fallback_models),
      fallback_routes: normalizeFallbackRoutes(requestedModelPolicy.fallback_routes),
      allow_model_escalation: requestedModelPolicy.allow_model_escalation !== false,
    },
    capability_policy: {
      ...(base.capability_policy || { capability_tags: [], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] }),
      ...requestedCapabilityPolicy,
      capability_tags: normalizeStrings(requestedCapabilityPolicy.capability_tags),
      allow_delegation: requestedCapabilityPolicy.allow_delegation === true,
      input_contract: requestedCapabilityPolicy.input_contract && typeof requestedCapabilityPolicy.input_contract === "object" && !Array.isArray(requestedCapabilityPolicy.input_contract) ? requestedCapabilityPolicy.input_contract as Record<string, unknown> : {},
      output_contract: requestedCapabilityPolicy.output_contract && typeof requestedCapabilityPolicy.output_contract === "object" && !Array.isArray(requestedCapabilityPolicy.output_contract) ? requestedCapabilityPolicy.output_contract as Record<string, unknown> : {},
      acceptance_criteria: normalizeStrings(requestedCapabilityPolicy.acceptance_criteria),
      verification_steps: normalizeStrings(requestedCapabilityPolicy.verification_steps),
    },
    tool_policy: {
      ...base.tool_policy,
      ...requestedToolPolicy,
      allowed_tools: normalizedAgentTools(requestedToolPolicy.allowed_tools, { workspaceId, resourceId: agentId, field: "agent_version.tool_policy.allowed_tools" }),
      denied_tools: normalizedAgentTools(requestedToolPolicy.denied_tools, { workspaceId, resourceId: agentId, field: "agent_version.tool_policy.denied_tools" }),
    },
    skill_policy: {
      ...base.skill_policy,
      ...requestedSkillPolicy,
      locked_skills: normalizedAgentSkills(Array.isArray(requestedSkillPolicy.locked_skills) ? requestedSkillPolicy.locked_skills as AgentVersionRecord["skill_policy"]["locked_skills"] : base.skill_policy.locked_skills),
      denied_skills: normalizeStrings(requestedSkillPolicy.denied_skills ?? base.skill_policy.denied_skills),
    },
    memory_policy: {
      ...base.memory_policy,
      ...requestedMemoryPolicy,
      // Only the two declared access modes persist; anything else falls back to read_write.
      access: requestedMemoryPolicy.access === "read_only" ? "read_only" : requestedMemoryPolicy.access === "read_write" ? "read_write" : base.memory_policy.access,
    },
    context_policy: { ...base.context_policy, ...requestedContextPolicy },
    runtime_policy: {
      runtime: "native",
      ...executorPolicy(requestedRuntimePolicy.executor === undefined ? base.runtime_policy.executor : requestedRuntimePolicy.executor),
      sandbox: requestedRuntimePolicy.sandbox === "local" || requestedRuntimePolicy.sandbox === "docker" || requestedRuntimePolicy.sandbox === "isolated" || requestedRuntimePolicy.sandbox === "auto"
        ? requestedRuntimePolicy.sandbox
        : base.runtime_policy.sandbox,
      timeout_seconds: typeof requestedRuntimePolicy.timeout_seconds === "number"
        ? requestedRuntimePolicy.timeout_seconds
        : base.runtime_policy.timeout_seconds,
    },
    workspace_policy: (() => {
      const merged = {
        ...base.workspace_policy,
        ...requestedWorkspacePolicy,
        allowed_project_ids: normalizeStrings(requestedWorkspacePolicy.allowed_project_ids ?? base.workspace_policy.allowed_project_ids),
      } as AgentVersionRecord["workspace_policy"];
      return {
        ...merged,
        ...normalizeWorkspacePathScope(merged, { read: merged.read !== false, write: merged.write === true }),
      };
    })(),
    autonomy_ceiling: requested.autonomy_ceiling === "review_first" || requested.autonomy_ceiling === "assisted" || requested.autonomy_ceiling === "autopilot" ? requested.autonomy_ceiling : base.autonomy_ceiling,
    metadata: requested.metadata && typeof requested.metadata === "object" && !Array.isArray(requested.metadata)
      ? { ...normalizeAgentMetadata(base.metadata), ...normalizeAgentMetadata(requested.metadata) }
      : normalizeAgentMetadata(base.metadata),
    agent_id: agentId,
    workspace_id: workspaceId,
    version: versionNumber,
    status: "published",
    role: requested.role === "orchestrator" || requested.role === "supervisor" || requested.role === "reviewer" || requested.role === "specialist" ? requested.role : requested.role === "worker" ? "worker" : base.role,
    created_by: input.createdBy || "user",
    created_at: timestamp,
    published_at: timestamp,
  };
  const definition: AgentDefinitionRecord = {
    agent_id: agentId,
    workspace_id: workspaceId,
    name: input.name.trim().slice(0, 160),
    description: input.description?.trim().slice(0, 2_000) || "",
    latest_version: versionNumber,
    published_version: versionNumber,
    status: "active",
    metadata: input.metadata && typeof input.metadata === "object" && !Array.isArray(input.metadata)
      ? { ...(current?.metadata || {}), ...input.metadata }
      : current?.metadata || {},
    created_at: current?.created_at || timestamp,
    updated_at: timestamp,
  };
  validateLockedSkills(workspaceId, version.skill_policy.locked_skills);
  const routingMode = agentModelRoutingMode(version.model_policy);
  const harness = textHarness({ ...version.model_policy, runtime_policy: version.runtime_policy });
  if (harness) {
    if (harness === "deepseek-harness" && version.runtime_policy.sandbox === "local") {
      throw Object.assign(new Error("DeepSeek Harness requires an isolated Linux Worker."), { code: "deepseek_harness_isolation_required" });
    }
    if (harness === "deepseek-harness" && getProviderConnection(version.model_policy.provider_connection_id || "")?.protocol !== "openai-compatible") {
      throw Object.assign(new Error("DeepSeek Harness requires a pinned Chat Completions connection."), { code: "deepseek_harness_connection_unsupported" });
    }
    if (routingMode !== "pinned" || version.tool_policy.allowed_tools.length ||
        version.workspace_policy.read || version.workspace_policy.write ||
        version.skill_policy.dynamic_activation || version.skill_policy.locked_skills.length ||
        version.capability_policy?.allow_delegation || version.role === "orchestrator") {
      throw Object.assign(new Error("This harness requires a pinned text analysis or review Agent with workspace access, tools, Skills, and delegation disabled."), {
        code: harness === "deepseek-harness" ? "deepseek_harness_text_workflow_required" : "desktop_agent_text_workflow_required",
      });
    }
    version.model_policy.fallback_models = [];
    version.model_policy.fallback_routes = [];
    version.model_policy.allow_model_escalation = false;
    version.capability_policy = { ...version.capability_policy!, delegation_tools: [] };
  }
  if (routingMode === "inherit") {
    version.model_policy.provider_connection_id = null;
    version.model_policy.model = null;
    version.model_policy.allow_runtime_override = true;
  } else {
    if (!version.model_policy.provider_connection_id) {
      throw Object.assign(new Error(`${routingMode === "pinned" ? "Pinned" : "Preferred"} model routing requires a Provider Connection.`), {
        code: "agent_provider_required",
      });
    }
    const connection = getProviderConnection(version.model_policy.provider_connection_id);
    if (connection && !version.model_policy.model) {
      version.model_policy.model = connection.default_model || connection.models[0] || null;
    }
    version.model_policy.allow_runtime_override = routingMode !== "pinned";
    validateAgentProviderBinding(connection, workspaceId, version.model_policy.model);
  }
  writePrimaryAgentDefinition(definition);
  writePrimaryAgentVersion(version);
  write(file(AGENT_DEFINITIONS_DIR, agentId), definition);
  write(versionFile(agentId, versionNumber), version);
  return { definition, version };
}

function hasAgentBindingSnapshots(agentId: string, workspaceId: string): boolean {
  if (hasPrimaryAgentBindingSnapshots(agentId, workspaceId)) return true;
  return storage().listJsonFiles(AGENT_BINDING_SNAPSHOTS_DIR).some((filePath) => {
    const snapshot = read<AgentBindingSnapshot>(filePath);
    return snapshot?.agent_id === agentId && (snapshot.workspace_id || "default") === workspaceId;
  });
}

export function pruneTaskScopedAgents(input: {
  workspaceId?: string;
  activeSessionIds: ReadonlySet<string>;
  referencedAgentIds: ReadonlySet<string>;
  archiveAfterMs?: number;
  deleteAfterMs?: number;
  nowMs?: number;
}): { archived: string[]; deleted: string[] } {
  const workspaceId = input.workspaceId || "default";
  const archiveAfterMs = input.archiveAfterMs ?? 24 * 60 * 60 * 1000;
  const deleteAfterMs = input.deleteAfterMs ?? 7 * 24 * 60 * 60 * 1000;
  const nowMs = input.nowMs ?? Date.now();
  const archived: string[] = [];
  const deleted: string[] = [];

  for (const definition of listAgentDefinitions(workspaceId)) {
    if (definition.metadata?.task_scoped !== true) continue;
    const taskSessionId = typeof definition.metadata.task_session_id === "string"
      ? definition.metadata.task_session_id
      : null;
    if (taskSessionId && input.activeSessionIds.has(taskSessionId)) continue;
    if (input.referencedAgentIds.has(definition.agent_id)) continue;

    const referenceTimestamp = Date.parse(definition.updated_at || definition.created_at);
    if (!Number.isFinite(referenceTimestamp)) continue;
    const ageMs = nowMs - referenceTimestamp;

    if (ageMs >= deleteAfterMs && !hasAgentBindingSnapshots(definition.agent_id, workspaceId)) {
      deletePrimaryAgentDefinition(definition.agent_id, workspaceId, { preserveBindingSnapshots: true });
      const versionDir = path.join(AGENT_VERSIONS_DIR, encodeURIComponent(definition.agent_id));
      const versionFiles = new Set<string>(storage().listJsonFiles(versionDir));
      for (let v = 1; v <= Math.max(definition.latest_version, 1); v += 1) {
        versionFiles.add(versionFile(definition.agent_id, v));
      }
      for (const targetVersionFile of versionFiles) {
        storage().removeJson(targetVersionFile);
      }
      storage().removeJson(file(AGENT_DEFINITIONS_DIR, definition.agent_id));
      deleted.push(definition.agent_id);
      continue;
    }

    if (ageMs >= archiveAfterMs && definition.status === "active") {
      const updatedDefinition: AgentDefinitionRecord = {
        ...definition,
        status: "disabled",
        metadata: {
          ...definition.metadata,
          archived_at: new Date(nowMs).toISOString(),
        },
      };
      writePrimaryAgentDefinition(updatedDefinition);
      write(file(AGENT_DEFINITIONS_DIR, definition.agent_id), updatedDefinition);
      archived.push(definition.agent_id);
    }
  }

  return { archived, deleted };
}

export function repairAgentProviderBindings(input: {
  workspaceId?: string;
  sourceConnectionId: string;
  targetConnectionId: string;
  targetModel?: string | null;
  agentIds?: string[];
  actorId?: string;
}): {
  source_connection_id: string;
  target_connection_id: string;
  target_model: string;
  repaired_agents: number;
  agent_ids: string[];
} {
  const workspaceId = input.workspaceId || "default";
  const sourceConnectionId = input.sourceConnectionId.trim();
  const targetConnectionId = input.targetConnectionId.trim();
  if (!sourceConnectionId || !targetConnectionId || sourceConnectionId === targetConnectionId) {
    throw Object.assign(new Error("Choose a different replacement Provider Connection."), {
      code: "agent_repair_target_invalid",
    });
  }
  const target = getProviderConnection(targetConnectionId);
  const targetModel = input.targetModel?.trim() || target?.default_model || target?.models[0] || "";
  validateAgentProviderBinding(target, workspaceId, targetModel);

  const requestedIds = new Set(normalizeStrings(input.agentIds));
  const candidates = listAgentDefinitions(workspaceId).flatMap((definition) => {
    if (definition.status !== "active" || definition.metadata.task_scoped === true || (requestedIds.size && !requestedIds.has(definition.agent_id))) return [];
    const version = getPublishedAgentVersion(definition.agent_id, workspaceId);
    if (!version || version.model_policy.provider_connection_id !== sourceConnectionId) return [];
    return [{ definition, version }];
  });
  if (requestedIds.size && candidates.length !== requestedIds.size) {
    throw Object.assign(new Error("One or more selected Agents no longer use the blocked Provider Connection."), {
      code: "agent_repair_selection_stale",
    });
  }

  const repairedAgentIds: string[] = [];
  runJsonStorageTransaction(() => {
    for (const { definition, version } of candidates) {
      upsertAgentDefinition({
        workspaceId,
        agentId: definition.agent_id,
        name: definition.name,
        description: definition.description,
        metadata: definition.metadata,
        createdBy: input.actorId || "user",
        version: {
          ...version,
          model_policy: {
            ...version.model_policy,
            deployment_id: null,
            provider_connection_id: target!.connection_id,
            model: targetModel,
            fallback_models: (version.model_policy.fallback_models || []).filter((model) => target!.models.includes(model)),
          },
          metadata: {
            ...version.metadata,
            provider_binding_repair: {
              source_connection_id: sourceConnectionId,
              target_connection_id: target!.connection_id,
              repaired_at: nowIso(),
            },
          },
        },
      });
      repairedAgentIds.push(definition.agent_id);
    }
  });
  return {
    source_connection_id: sourceConnectionId,
    target_connection_id: target!.connection_id,
    target_model: targetModel,
    repaired_agents: repairedAgentIds.length,
    agent_ids: repairedAgentIds,
  };
}

export function disableAgentDefinition(
  agentId: string,
  workspaceId = "default",
): AgentDefinitionRecord {
  const current = getAgentDefinition(agentId, workspaceId);
  if (!current) {
    throw Object.assign(new Error(`Agent ${agentId} was not found.`), {
      code: "agent_not_found",
    });
  }
  const next: AgentDefinitionRecord = {
    ...current,
    status: "disabled",
    updated_at: nowIso(),
  };
  writePrimaryAgentDefinition(next);
  write(file(AGENT_DEFINITIONS_DIR, agentId), next);
  return next;
}

export function listModelDeployments(workspaceId = "default"): ModelDeploymentRecord[] {
  const relational = listPrimaryModelDeployments(workspaceId);
  if (relational !== undefined) return relational;
  migrateLegacyAgentRegistry(workspaceId);
  return storage().listJsonFiles(MODEL_DEPLOYMENTS_DIR).map((item) => read<ModelDeploymentRecord>(item)).filter((item): item is ModelDeploymentRecord => !!item && item.workspace_id === workspaceId);
}

export function createAgentBindingSnapshot(input: {
  workspaceId?: string;
  agentId?: string | null;
  agentVersion?: number | null;
  bindingMode?: AgentBindingMode;
  /**
   * A user-selected Conversation Provider is an explicit per-Session route.
   * It may override a legacy/pinned default Agent binding, while Workflow and
   * Sub Agent callers continue to use the fail-closed pinned contract.
   */
  allowProviderOverride?: boolean;
  providerConnectionId?: string | null;
  model?: string | null;
  modelRequirement?: ModelRequirement | null;
  defaultRoute?: { provider_connection_id: string; model: string } | null;
  requiredTools?: string[];
  autonomyMode?: AgentAutonomyMode;
  /** Internal test fixture escape hatch; never exposed through model tools. */
  includeTestFixtures?: boolean;
}): AgentBindingSnapshot {
  const workspaceId = input.workspaceId || "default";
  migrateLegacyAgentRegistry(workspaceId);
  const explicitAgentId = typeof input.agentId === "string" && input.agentId.trim().length > 0;
  const agentId = input.agentId || "default-agent";
  let definition = getAgentDefinition(agentId, workspaceId);
  // Legacy tests and installations may only have a verified Connection. Materialize
  // a compatibility Agent so the new binding contract does not make those Sessions unusable.
  if (!definition) {
    if (explicitAgentId && agentId !== "default-agent") {
      throw Object.assign(new Error(`Agent ${agentId} is not configured.`), { code: "agent_not_found" });
    }
    const connection = input.providerConnectionId
      ? getProviderConnection(input.providerConnectionId)
      : listProviderConnections("active").find((item) => (item.workspace_id || "default") === workspaceId);
    if (!connection) throw Object.assign(new Error(`Agent ${agentId} is not configured.`), { code: "agent_not_found" });
    const timestamp = nowIso();
    definition = { agent_id: agentId, workspace_id: workspaceId, name: "My Mate Agent", description: "Compatibility Agent generated from the existing Provider Connection.", latest_version: 1, published_version: 1, status: "active", metadata: { migrated_from: "connection" }, created_at: timestamp, updated_at: timestamp };
    writePrimaryAgentDefinition(definition);
    write(file(AGENT_DEFINITIONS_DIR, agentId), definition);
    const compatibilityVersion = defaultVersion(null, workspaceId, 1, agentId);
    compatibilityVersion.model_policy.routing_mode = "preferred";
    compatibilityVersion.model_policy.provider_connection_id = connection.connection_id;
    compatibilityVersion.tool_policy.allowed_tools = bootstrapAgentTools(workspaceId);
    compatibilityVersion.metadata = { migrated_from: "connection", capability_policy_migration: "canonical_v1", bootstrap_tool_policy: "registered_v7" };
    writePrimaryAgentVersion(compatibilityVersion);
    write(versionFile(agentId, 1), compatibilityVersion);
  }
  if (isTestFixtureAgent(definition) && !input.includeTestFixtures) {
    throw Object.assign(new Error(`Agent ${definition.agent_id} is a test fixture and is unavailable for real task execution.`), {
      code: "agent_test_fixture_excluded",
    });
  }
  if (definition.status !== "active") {
    throw Object.assign(new Error(`Agent ${definition.agent_id} is disabled.`), {
      code: "agent_unavailable",
    });
  }
  // Upgrade only the untouched system-generated default. Published user policies
  // and explicitly pinned historical versions must never acquire new permissions.
  if (!input.agentVersion) {
    ensureBootstrapAgentTools(definition.agent_id, workspaceId);
    definition = getAgentDefinition(definition.agent_id, workspaceId)!;
  }
  const version = input.agentVersion || definition.published_version || definition.latest_version;
  const agent = getAgentVersion(definition.agent_id, version, workspaceId);
  if (!agent || agent.status === "retired") throw Object.assign(new Error(`Agent version ${definition.agent_id}@${version} is unavailable.`), { code: "agent_version_not_found" });
  validateLockedSkills(workspaceId, agent.skill_policy.locked_skills);
  const routingMode = agentModelRoutingMode(agent.model_policy);
  const requirement = input.modelRequirement != null ? normalizeModelRequirement(input.modelRequirement, input.model) : null;
  if (requirement && input.providerConnectionId) {
    if (requirement.provider_connection_id && requirement.provider_connection_id !== input.providerConnectionId) {
      throw Object.assign(new Error("Provider Connection conflicts with model_requirement."), { code: "model_requirement_invalid" });
    }
    requirement.provider_connection_id = input.providerConnectionId;
  }
  const resolution = requirement ? resolveAgentRoute({ workspaceId, modelPolicy: agent.model_policy, requirement, defaultRoute: input.defaultRoute, requiredTools: input.requiredTools ?? agent.tool_policy.allowed_tools.filter(tool => !agent.tool_policy.denied_tools.includes(tool)) }) : null;
  if (resolution && resolution.status !== "resolved") {
    throw Object.assign(new Error(resolution.issues.join(" ")), { code: resolution.status === "ambiguous" ? "agent_model_route_ambiguous" : "agent_model_route_blocked", issues: resolution.issues });
  }
  const resolvedRoute = resolution?.route || null;
  const explicitRuntimeRoute = input.allowProviderOverride === true && Boolean(input.providerConnectionId || input.model);
  const pinnedConnectionId = agent.model_policy.provider_connection_id;
  const pinnedModel = agent.model_policy.model;
  const runtimeOverrideAllowed = routingMode !== "pinned" || (input.allowProviderOverride === true && !agent.runtime_policy.executor);
  if (!runtimeOverrideAllowed && input.providerConnectionId && pinnedConnectionId && input.providerConnectionId !== pinnedConnectionId) {
    throw Object.assign(new Error(`Agent ${definition.agent_id}@${agent.version} is pinned to Provider Connection ${pinnedConnectionId}.`), {
      code: "agent_provider_override_forbidden",
    });
  }
  if (!runtimeOverrideAllowed && input.model && pinnedModel && input.model !== pinnedModel) {
    throw Object.assign(new Error(`Agent ${definition.agent_id}@${agent.version} is pinned to model ${pinnedModel}.`), {
      code: "agent_model_override_forbidden",
    });
  }
  const preferredConnection = pinnedConnectionId ? getProviderConnection(pinnedConnectionId) : null;
  const preferredConnectionUsable = Boolean(
    preferredConnection &&
    preferredConnection.status === "active" &&
    (preferredConnection.workspace_id || "default") === workspaceId &&
    hasVerifiedProviderModel(preferredConnection) &&
    providerConnectionStatus(preferredConnection).credential_configured,
  );
  const explicitConnectionOverride = input.allowProviderOverride === true && Boolean(input.providerConnectionId);
  const connectionId = resolvedRoute ? resolvedRoute.provider_connection_id : explicitConnectionOverride
    ? input.providerConnectionId
    : routingMode === "pinned"
      ? pinnedConnectionId
      : input.providerConnectionId || (preferredConnectionUsable ? pinnedConnectionId : null);
  const connection = connectionId ? getProviderConnection(connectionId) : verifiedWorkspaceConnections(workspaceId)[0] || null;
  if (!connection) throw Object.assign(new Error("No Provider Connection is available for the Agent."), { code: "agent_provider_unavailable" });
  const preferredModelAvailable = Boolean(pinnedModel && providerConnectionModels(connection).includes(pinnedModel));
  const explicitModelOverride = input.allowProviderOverride === true && Boolean(input.model);
  const model = resolvedRoute ? resolvedRoute.model : explicitModelOverride
    ? input.model
    : routingMode === "pinned"
      ? pinnedModel
      : input.model || (preferredModelAvailable ? pinnedModel : null) || connection.default_model || connection.models[0];
  if (!model) {
    throw Object.assign(new Error(`Provider Connection ${connection.connection_id} does not expose a model for this Agent.`), {
      code: "agent_model_required",
    });
  }
  validateAgentProviderBinding(connection, workspaceId, model);
  const provider = providerDefinitionFromConnection(connection);
  const deployment = deploymentFromConnection(connection, provider, model);
  const snapshotBase = {
    schema_version: 2 as const,
    binding_id: `binding_${randomUUID()}`,
    binding_mode: input.bindingMode || "pinned" as AgentBindingMode,
    agent_id: definition.agent_id,
    agent_version: agent.version,
    agent_name: definition.name,
    agent_role: agent.role,
    responsibility: agent.responsibility || definition.description,
    provider_id: provider.provider_id,
    provider_connection_id: connection.connection_id,
    connection_revision: agent.runtime_policy.executor === "deepseek-harness"
      ? providerModelConfigurationRevision(connection, deployment.model)
      : resolvedRoute?.connection_revision || deployment.connection_revision,
    model_deployment_id: deployment.deployment_id,
    model: deployment.model,
    ...(resolvedRoute ? { resolved_route: resolvedRoute } : {}),
    model_routing_policy: {
      routing_mode: resolvedRoute || explicitRuntimeRoute ? "pinned" as const : routingMode,
      routing_preference: agent.model_policy.routing_preference || "balanced",
      fallback_models: resolvedRoute || explicitRuntimeRoute ? [] : normalizeStrings(agent.model_policy.fallback_models),
      fallback_routes: resolvedRoute || explicitRuntimeRoute ? [] : normalizeFallbackRoutes(agent.model_policy.fallback_routes),
      allow_model_escalation: resolvedRoute || explicitRuntimeRoute ? false : agent.model_policy.allow_model_escalation !== false,
    },
    system_prompt: agent.system_prompt,
    tool_policy: agent.tool_policy,
    skill_policy: agent.skill_policy,
    capability_policy: agent.capability_policy || { capability_tags: [], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] },
    memory_policy: agent.memory_policy,
    context_policy: agent.context_policy,
    runtime_policy: agent.runtime_policy,
    workspace_policy: agent.workspace_policy,
    autonomy_ceiling: agent.autonomy_ceiling,
    artifact_policy: agent.artifact_policy,
    delivery_policy: agent.delivery_policy,
    created_at: nowIso(),
  } satisfies Omit<AgentBindingSnapshot, "snapshot_digest">;
  const snapshot = normalizeAgentBindingSnapshot({ ...snapshotBase, snapshot_digest: digest(snapshotBase) });
  return saveAgentBindingSnapshot(snapshot);
}

export function rebindAgentBindingSnapshot(
  inputSnapshot: AgentBindingSnapshot,
  input: { providerConnectionId: string; model?: string | null; agentVersion?: number | null },
): AgentBindingSnapshot {
  const source = normalizeAgentBindingSnapshot(inputSnapshot);
  const connection = getProviderConnection(input.providerConnectionId);
  const workspaceId = connection?.workspace_id || "default";
  const model = input.model?.trim() || connection?.default_model || connection?.models[0] || null;
  if (!model) throw new Error("Provider Connection migration requires a target model.");
  validateAgentProviderBinding(connection, workspaceId, model);
  // This entry point is an explicit connection migration, not runtime fallback.
  if (source.runtime_policy.executor === "deepseek-harness" && connection.protocol !== "openai-compatible") {
    throw Object.assign(new Error("DeepSeek Harness requires a Chat Completions connection."), { code: "deepseek_harness_connection_unsupported" });
  }
  // Preserve capability requirements but record and validate the new chosen route.
  const resolution = source.resolved_route ? resolveAgentRoute({
    workspaceId,
    requirement: { ...source.resolved_route.requirement, mode: "exact", model, provider_connection_id: input.providerConnectionId },
    requiredTools: source.tool_policy.allowed_tools.filter(tool => !source.tool_policy.denied_tools.includes(tool)),
  }) : null;
  if (resolution && resolution.status !== "resolved") {
    throw Object.assign(new Error(resolution.issues.join(" ")), { code: "agent_model_route_blocked", issues: resolution.issues });
  }
  const provider = providerDefinitionFromConnection(connection);
  const deployment = deploymentFromConnection(connection, provider, model);
  const { snapshot_digest: _sourceDigest, ...sourceWithoutDigest } = source;
  const snapshotBase = {
    ...sourceWithoutDigest,
    binding_id: `binding_${randomUUID()}`,
    agent_version: input.agentVersion || source.agent_version,
    provider_id: provider.provider_id,
    provider_connection_id: connection.connection_id,
    connection_revision: source.runtime_policy.executor === "deepseek-harness"
      ? providerModelConfigurationRevision(connection, model)
      : resolution?.route?.connection_revision || deployment.connection_revision,
    model_deployment_id: deployment.deployment_id,
    model: deployment.model,
    ...(resolution?.route ? { resolved_route: resolution.route } : {}),
    created_at: nowIso(),
  } satisfies Omit<AgentBindingSnapshot, "snapshot_digest">;
  const snapshot = normalizeAgentBindingSnapshot({ ...snapshotBase, snapshot_digest: digest(snapshotBase) });
  writePrimaryAgentBindingSnapshot(snapshot);
  write(file(AGENT_BINDING_SNAPSHOTS_DIR, snapshot.binding_id), snapshot);
  return snapshot;
}

export function resolveSessionAgentBinding(session: { workspace_id?: string; metadata?: Record<string, unknown> }): AgentBindingSnapshot {
  const metadata = session.metadata || {};
  const existing = metadata.agent_binding_snapshot;
  const requestedConnection = typeof metadata.conversation_provider_connection_id === "string" ? metadata.conversation_provider_connection_id : null;
  const requestedModel = typeof metadata.conversation_model === "string" ? metadata.conversation_model : null;
  const existingPolicy = existing && typeof existing === "object"
    ? (existing as AgentBindingSnapshot).model_routing_policy
    : null;
  const existingHasExplicitFallbackPolicy = Boolean(
    existingPolicy && (
      existingPolicy.fallback_models.length > 0 ||
      existingPolicy.allow_model_escalation === false
    ),
  );
  const legacyExplicitSessionRoute = Boolean(
    (requestedConnection || requestedModel) &&
    !metadata.agent_task_id &&
    metadata.subagent !== true &&
    existing &&
    typeof existing === "object" &&
    (existing as AgentBindingSnapshot).schema_version === 2 &&
    existingPolicy?.routing_mode !== "pinned" &&
    !existingHasExplicitFallbackPolicy,
  );
  if (existing && typeof existing === "object" && (existing as AgentBindingSnapshot).schema_version === 2 &&
      (!requestedConnection || (existing as AgentBindingSnapshot).provider_connection_id === requestedConnection) &&
      (!requestedModel || (existing as AgentBindingSnapshot).model === requestedModel)) {
    const existingAgent = getAgentDefinition((existing as AgentBindingSnapshot).agent_id, session.workspace_id || "default");
    if (!isAgentAvailableForRealTask(existingAgent)) {
      throw Object.assign(new Error(`Agent ${(existing as AgentBindingSnapshot).agent_id} is a test fixture and is unavailable for real task execution.`), {
        code: "agent_test_fixture_excluded",
      });
    }
    const snapshot = normalizeAgentBindingSnapshot(existing as AgentBindingSnapshot);
    return legacyExplicitSessionRoute
      ? normalizeAgentBindingSnapshot({ ...snapshot, model_routing_policy: {
          ...snapshot.model_routing_policy!, routing_mode: "pinned", fallback_models: [], fallback_routes: [], allow_model_escalation: false,
        } })
      : snapshot;
  }
  const snapshot = createAgentBindingSnapshot({
    workspaceId: session.workspace_id || "default",
    agentId: typeof metadata.agent_id === "string" ? metadata.agent_id : null,
    agentVersion: typeof metadata.agent_version === "number" ? metadata.agent_version : null,
    bindingMode: metadata.agent_binding_mode === "follow_latest" ? "follow_latest" : "pinned",
    allowProviderOverride: Boolean(requestedConnection || requestedModel),
    providerConnectionId: typeof metadata.conversation_provider_connection_id === "string" ? metadata.conversation_provider_connection_id : null,
    model: typeof metadata.conversation_model === "string" ? metadata.conversation_model : null,
  });
  return snapshot;
}

// Workspace-keyed path index for agent runs. Agent runs live in a flat
// directory keyed by run id (workspace is only a JSON field), so a naive
// listAgentRuns would read every run across all workspaces. This index caches
// only file paths; contents and directory membership are read fresh so another
// process's writes cannot remain invisible. Local writes maintain membership
// incrementally and external additions/removals trigger a rebuild.
interface AgentRunWorkspaceIndexState {
  backend: ReturnType<typeof storage>;
  runsDir: string;
  paths: Set<string>;
  byWorkspace: Map<string, string[]>;
  byWorkflow: Map<string, string[]>;
}

export interface AgentRunLookupIndexConsistency {
  ok: boolean;
  canonical_records: number;
  indexed_records: number;
  issues: string[];
}

let agentRunWorkspaceIndex: AgentRunWorkspaceIndexState | null = null;

function agentRunWorkflowIndexKey(workspaceId: string, workflowRunId: string): string {
  return `${workspaceId}\u0000${workflowRunId}`;
}

function ensureAgentRunWorkspaceIndex(): AgentRunWorkspaceIndexState {
  const backend = storage();
  const runsDir = path.resolve(AGENT_RUNS_DIR);
  const paths = backend.listJsonFiles(AGENT_RUNS_DIR);
  if (agentRunWorkspaceIndex && agentRunWorkspaceIndex.backend === backend && agentRunWorkspaceIndex.runsDir === runsDir &&
    agentRunWorkspaceIndex.paths.size === paths.length && paths.every((item) => agentRunWorkspaceIndex!.paths.has(item))) {
    return agentRunWorkspaceIndex;
  }
  const byWorkspace = new Map<string, string[]>();
  const byWorkflow = new Map<string, string[]>();
  for (const item of paths) {
    const run = read<AgentRunRecord>(item);
    if (!run) continue;
    const bucket = byWorkspace.get(run.workspace_id) || [];
    bucket.push(item);
    byWorkspace.set(run.workspace_id, bucket);
    if (run.workflow_run_id) {
      const workflowKey = agentRunWorkflowIndexKey(run.workspace_id, run.workflow_run_id);
      const workflowBucket = byWorkflow.get(workflowKey) || [];
      workflowBucket.push(item);
      byWorkflow.set(workflowKey, workflowBucket);
    }
  }
  agentRunWorkspaceIndex = { backend, runsDir, paths: new Set(paths), byWorkspace, byWorkflow };
  return agentRunWorkspaceIndex;
}

function recordAgentRunWrite(workspaceId: string, targetFile: string, workflowRunId: string | null = null): void {
  const backend = storage();
  const runsDir = path.resolve(AGENT_RUNS_DIR);
  if (!agentRunWorkspaceIndex || agentRunWorkspaceIndex.backend !== backend || agentRunWorkspaceIndex.runsDir !== runsDir) {
    agentRunWorkspaceIndex = null;
    return; // lazy build will capture the current backend and data root
  }
  const bucket = agentRunWorkspaceIndex.byWorkspace.get(workspaceId) || [];
  agentRunWorkspaceIndex.paths.add(targetFile);
  if (!bucket.includes(targetFile)) {
    bucket.push(targetFile);
    agentRunWorkspaceIndex.byWorkspace.set(workspaceId, bucket);
  }
  if (workflowRunId) {
    const workflowKey = agentRunWorkflowIndexKey(workspaceId, workflowRunId);
    const workflowBucket = agentRunWorkspaceIndex.byWorkflow.get(workflowKey) || [];
    if (!workflowBucket.includes(targetFile)) {
      workflowBucket.push(targetFile);
      agentRunWorkspaceIndex.byWorkflow.set(workflowKey, workflowBucket);
    }
  }
}

function canonicalAgentRunLookupIndex(): Pick<AgentRunWorkspaceIndexState, "byWorkspace" | "byWorkflow"> & { records: number } {
  const byWorkspace = new Map<string, string[]>();
  const byWorkflow = new Map<string, string[]>();
  let records = 0;
  for (const item of storage().listJsonFiles(AGENT_RUNS_DIR)) {
    const run = read<AgentRunRecord>(item);
    if (!run) continue;
    records += 1;
    const workspace = byWorkspace.get(run.workspace_id) || [];
    workspace.push(item);
    byWorkspace.set(run.workspace_id, workspace);
    if (run.workflow_run_id) {
      const key = agentRunWorkflowIndexKey(run.workspace_id, run.workflow_run_id);
      const workflow = byWorkflow.get(key) || [];
      workflow.push(item);
      byWorkflow.set(key, workflow);
    }
  }
  return { byWorkspace, byWorkflow, records };
}

function indexMapsEqual(left: Map<string, string[]>, right: Map<string, string[]>): boolean {
  if (left.size !== right.size) return false;
  for (const [key, values] of left) {
    const expected = right.get(key);
    if (!expected || values.length !== expected.length) return false;
    const actualPaths = [...values].sort();
    const expectedPaths = [...expected].sort();
    if (actualPaths.some((value, index) => value !== expectedPaths[index])) return false;
  }
  return true;
}

/** Compare the in-memory AgentRun lookup with canonical records without writing either. */
export function checkAgentRunLookupIndex(): AgentRunLookupIndexConsistency {
  const indexed = agentRunWorkspaceIndex?.backend === storage() && agentRunWorkspaceIndex.runsDir === path.resolve(AGENT_RUNS_DIR)
    ? agentRunWorkspaceIndex
    : ensureAgentRunWorkspaceIndex();
  const canonical = canonicalAgentRunLookupIndex();
  const indexedRecords = [...indexed.byWorkspace.values()].reduce((total, paths) => total + paths.length, 0);
  const issues: string[] = [];
  if (!indexMapsEqual(indexed.byWorkspace, canonical.byWorkspace)) {
    issues.push("workspace lookup does not match canonical AgentRun records");
  }
  if (!indexMapsEqual(indexed.byWorkflow, canonical.byWorkflow)) {
    issues.push("workflow lookup does not match canonical AgentRun records");
  }
  return {
    ok: issues.length === 0,
    canonical_records: canonical.records,
    indexed_records: indexedRecords,
    issues,
  };
}

/** Discard and rebuild the derived AgentRun path lookups from canonical records. */
export function rebuildAgentRunLookupIndex(): { records: number; workspaces: number; workflows: number } {
  agentRunWorkspaceIndex = null;
  const rebuilt = ensureAgentRunWorkspaceIndex();
  return {
    records: [...rebuilt.byWorkspace.values()].reduce((total, paths) => total + paths.length, 0),
    workspaces: rebuilt.byWorkspace.size,
    workflows: rebuilt.byWorkflow.size,
  };
}

export function createAgentRun(input: { workspaceId: string; kind: AgentRunKind; bindingSnapshot: AgentBindingSnapshot; sessionId?: string | null; workflowRunId?: string | null; nodeRunId?: string | null; scheduleId?: string | null; scheduleRunId?: string | null; parentAgentRunId?: string | null; attempt?: number; executionOrigin?: AgentRunRecord["execution_origin"]; metadata?: Record<string, unknown> }): AgentRunRecord {
  const timestamp = nowIso();
  const run: AgentRunRecord = { agent_run_id: `agent_run_${randomUUID()}`, workspace_id: input.workspaceId, kind: input.kind, status: "running", binding_snapshot: normalizeAgentBindingSnapshot(input.bindingSnapshot), session_id: input.sessionId || null, workflow_run_id: input.workflowRunId || null, node_run_id: input.nodeRunId || null, schedule_id: input.scheduleId || null, schedule_run_id: input.scheduleRunId || null, parent_agent_run_id: input.parentAgentRunId || null, attempt: Math.max(1, Math.floor(input.attempt || 1)), execution_origin: input.executionOrigin || "initial", input_digest: null, output_digest: null, error_code: null, error_message: null, created_at: timestamp, started_at: timestamp, finished_at: null, metadata: input.metadata || {} };
  const normalized = normalizeAgentRun(run);
  writePrimaryAgentRun(normalized);
  const targetFile = file(AGENT_RUNS_DIR, run.agent_run_id);
  const written = write(targetFile, normalized);
  recordAgentRunWrite(run.workspace_id, targetFile, run.workflow_run_id);
  return written;
}
export function saveAgentRun(run: AgentRunRecord, options: { recovery?: boolean } = {}): AgentRunRecord {
  const normalized = normalizeAgentRun(run);
  const targetFile = file(AGENT_RUNS_DIR, normalized.agent_run_id);
  const relationalPrevious = readPrimaryAgentRun(normalized.agent_run_id);
  const previousRaw = relationalPrevious === undefined ? read<AgentRunRecord>(targetFile) : relationalPrevious;
  if (previousRaw) {
    const previous = normalizeAgentRun(previousRaw);
    // A bounded attempt is immutable once it reaches a terminal state. A
    // stale runner can still execute its catch/finally cleanup after another
    // writer has recorded the result; preserve the durable terminal receipt
    // instead of attempting an invalid terminal-to-terminal transition.
    if (AGENT_RUN_LIFECYCLE.terminal.includes(previous.status) &&
      AGENT_RUN_LIFECYCLE.terminal.includes(normalized.status) &&
      previous.status !== normalized.status) {
      return previous;
    }
    assertLifecycleTransition(AGENT_RUN_LIFECYCLE, previous.status, normalized.status, options);
  }
  writePrimaryAgentRun(normalized);
  const written = write(targetFile, normalized);
  recordAgentRunWrite(normalized.workspace_id, targetFile, normalized.workflow_run_id);
  return written;
}
export function getAgentRun(agentRunId: string): AgentRunRecord | null { const relational = readPrimaryAgentRun(agentRunId); if (relational !== undefined) return relational ? normalizeAgentRun(relational) : null; const run = read<AgentRunRecord>(file(AGENT_RUNS_DIR, agentRunId)); return run ? normalizeAgentRun(run) : null; }
export function listAgentRuns(workspaceId = "default", status?: AgentRunStatus): AgentRunRecord[] { const relational = listPrimaryAgentRuns(workspaceId, { status }); if (relational !== undefined) return relational.filter((item) => !status || item.status === status).map(normalizeAgentRun).sort((a, b) => b.created_at.localeCompare(a.created_at)); return (ensureAgentRunWorkspaceIndex().byWorkspace.get(workspaceId) || []).map((item) => read<AgentRunRecord>(item)).filter((item): item is AgentRunRecord => !!item && item.workspace_id === workspaceId && (!status || item.status === status)).map(normalizeAgentRun).sort((a, b) => b.created_at.localeCompare(a.created_at)); }

/** Mark conversation/continuation runs abandoned by a crashed process.
 * Workflow-node runs are owned by AgentDag recovery and are deliberately
 * excluded here so a live DAG cannot be finalized by this broad sweep. */
export function recoverOrphanedAgentRuns(workspaceId = "default", staleMs = 30 * 60_000): AgentRunRecord[] {
  const cutoff = Date.now() - Math.max(1_000, staleMs);
  const recovered: AgentRunRecord[] = [];
  for (const run of listAgentRuns(workspaceId, "running")) {
    if (run.workflow_run_id || (run.kind !== "conversation" && run.kind !== "continuation")) continue;
    const started = Date.parse(run.started_at || run.created_at);
    if (!Number.isFinite(started) || started > cutoff) continue;
    run.status = "failed";
    run.error_code = "agent_run_orphaned";
    run.error_message = "The AgentRun was left active after its owning process stopped.";
    run.finished_at = nowIso();
    recovered.push(saveAgentRun(run, { recovery: true }));
  }
  return recovered;
}

export function listWorkflowAgentRuns(workspaceId: string, workflowRunId: string, status?: AgentRunStatus): AgentRunRecord[] {
  const relational = listPrimaryAgentRuns(workspaceId, { workflowRunId, status });
  if (relational !== undefined) return relational
    .filter((item) => item.workflow_run_id === workflowRunId && (!status || item.status === status))
    .map(normalizeAgentRun)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const key = agentRunWorkflowIndexKey(workspaceId, workflowRunId);
  return (ensureAgentRunWorkspaceIndex().byWorkflow.get(key) || [])
    .map((item) => read<AgentRunRecord>(item))
    .filter((item): item is AgentRunRecord =>
      !!item &&
      item.workspace_id === workspaceId &&
      item.workflow_run_id === workflowRunId &&
      (!status || item.status === status)
    )
    .map(normalizeAgentRun)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function findWorkflowAgentRun(workflowRunId: string, nodeRunId: string, jobId?: string | null): AgentRunRecord | null {
  const relational = listPrimaryAgentRuns("default");
  if (relational !== undefined) return relational
    .filter((item) => item.kind === "workflow_node" && item.workflow_run_id === workflowRunId && item.node_run_id === nodeRunId)
    .filter((item) => !jobId || item.metadata.job_id === jobId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0] || null;
  return storage().listJsonFiles(AGENT_RUNS_DIR)
    .map((item) => read<AgentRunRecord>(item))
    .filter((item): item is AgentRunRecord => !!item && item.kind === "workflow_node" && item.workflow_run_id === workflowRunId && item.node_run_id === nodeRunId)
    .filter((item) => !jobId || item.metadata.job_id === jobId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0] || null;
}

export function completeWorkflowAgentRun(input: { workflowRunId: string; nodeRunId: string; jobId?: string | null; status: "completed" | "failed" | "cancelled" | "waiting_human"; errorCode?: string | null; errorMessage?: string | null; outputDigest?: string | null }): AgentRunRecord | null {
  const run = findWorkflowAgentRun(input.workflowRunId, input.nodeRunId, input.jobId);
  if (!run) return null;
  run.status = input.status;
  run.error_code = input.errorCode || null;
  run.error_message = input.errorMessage?.slice(0, 2_000) || null;
  run.output_digest = input.outputDigest || run.output_digest;
  if (input.status !== "waiting_human") run.finished_at = nowIso();
  return saveAgentRun(run);
}

function normalizeFallbackRoutes(value: unknown): Array<{ connection_id: string; model: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => item && typeof item === "object" &&
    typeof (item as { connection_id?: unknown }).connection_id === "string" && typeof (item as { model?: unknown }).model === "string"
    ? [{ connection_id: (item as { connection_id: string }).connection_id, model: (item as { model: string }).model }] : []);
}
