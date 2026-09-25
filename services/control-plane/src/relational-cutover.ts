import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DATA_DIR, AGENT_BINDING_SNAPSHOTS_DIR, AGENT_DEFINITIONS_DIR, AGENT_VERSIONS_DIR, LOCAL_PROJECTS_DIR, MODEL_DEPLOYMENTS_DIR, PROVIDER_CONNECTIONS_DIR, PROVIDER_DEFINITIONS_DIR, PROVIDER_SECRETS_DIR, SKILLS_DIR, WORKSPACE_BINDINGS_DIR, WORKSPACE_MEMBERS_DIR, WORKSPACES_DIR, TEMPLATES_DIR, ORCHESTRATOR_PROFILES_DIR, AGENT_PROFILES_DIR, AGENT_TEAMS_DIR, MCP_SERVERS_DIR, MCP_SECRETS_DIR } from "./config.js";
import { assertStorageHealthy, type StorageHealth } from "./db/health.js";
import { applyAllDomainSchemaMigrations } from "./db/all-domain-schema-registrations.js";
import { applySchemaMigrations } from "./db/migration-runner.js";
import { openRelationalDatabase, type RelationalDatabase } from "./db/sqlite-database.js";
import { cloneSqliteDatabase } from "./db/clone-and-swap.js";
import {
  beginDataMigrationRun,
  completeDataMigrationRun,
  setDomainCutover,
  type DataMigrationOperation,
} from "./data-migrations/migration-runner.js";
import { assertConversationTurnLeaseMigrationSafe, backfillConversationDomain, checkConversationDomainParity, readConversationTurnLeaseSources } from "./data-migrations/domain-backfills/conversation-backfill.js";
import { backfillMemoryDomain, backfillMemoryPrimaryExtension, checkMemoryDomainParity } from "./data-migrations/domain-backfills/memory-backfill.js";
import { backfillRegistryDomain, collectRegistryBackfillItems, compareRegistryParity, type RegistryBackfillRecord } from "./data-migrations/domain-backfills/registry-backfill.js";
import { backfillWorkflowRuntimeFromJson, checkWorkflowRuntimeJsonParity, readWorkflowRuntimeJsonSource } from "./data-migrations/domain-backfills/workflow-runtime-backfill.js";
import { backfillWorkflowLegacy, checkWorkflowLegacyJsonParity, readWorkflowLegacyJsonSource } from "./data-migrations/domain-backfills/workflow-legacy-backfill.js";
import { backfillWorkflowRunEvents, parityWorkflowRunEvents, readWorkflowRunEventsJsonSource } from "./data-migrations/domain-backfills/workflow-run-events-backfill.js";
import { backfillArtifactGovernance, checkArtifactGovernanceParity, readArtifactGovernanceJsonSource } from "./data-migrations/domain-backfills/artifact-governance-backfill.js";
import { assertPrimaryPersistenceCoverage } from "./storage-persistence-inventory.js";
import type { JsonStorageBackend } from "./storage-backend.js";
import type { WorkflowSqlDatabase } from "./relational/workflow/repository.js";
import type { ArtifactGovernanceDatabase } from "./relational/artifact-governance/repository.js";
import type { AgentBindingSnapshot, AgentDefinitionRecord, AgentVersionRecord, LocalProjectRecord, ModelDeploymentRecord, ProviderDefinitionRecord, ProviderConnectionRecord, SkillCatalogSourceRecord, SkillEvaluationRecord, SkillInvocationRecord, SkillLockfileRecord, SkillWorkspaceProfile, SkillRecord, WorkspaceBindingRecord } from "./types.js";
import type { WorkspaceMemberRecord, WorkspaceRecord } from "@my-mate/shared-types/identity";

/** Domains for which a shadow table exists today.  This list is intentionally
 * smaller than the product's eventual relational model. */
export type RelationalCutoverDomain = "conversation" | "workflow-runtime" | "registry" | "memory" | "artifact-governance";
export type RelationalCutoverPhase = "json_primary" | "backfill" | "shadow" | "relational_primary" | "relational_only" | "compatibility_removed";

export interface RelationalRuntimeAdapterCapability {
  /** The domain store has a production read path backed by its repository. */
  readonly reader: boolean;
  /** The domain store has a production write path backed by its repository. */
  readonly writer: boolean;
  /** Must check the *currently installed* runtime adapter, not merely schema presence. */
  isActive(input: { readonly domain: RelationalCutoverDomain; readonly database: RelationalDatabase }): boolean;
  readonly evidence?: string;
}

export interface RelationalCutoverRuntimeCapabilities {
  readonly [domain: string]: RelationalRuntimeAdapterCapability | undefined;
}

export interface RelationalCutoverDomainResult {
  readonly domain: RelationalCutoverDomain;
  readonly source: "sqlite-kv";
  readonly phase: RelationalCutoverPhase;
  readonly backfill: { readonly sourceCount: number; readonly quarantined: number; readonly performed?: boolean };
  readonly parity: {
    readonly ok: boolean; readonly mismatches: number; readonly quarantined: number;
    /** Whether this cutover invocation performed a fresh compatibility parity pass. */
    readonly fresh?: boolean;
    readonly basis?: "fresh_backfill" | "relational_primary_evidence" | "not_applicable";
    readonly evidenceMigrationRunId?: string | null;
  };
  readonly runtimeAdapter: { readonly registered: boolean; readonly active: boolean; readonly evidence: string | null };
}

export interface RelationalCutoverResult {
  readonly databasePath: string;
  readonly dryRun: boolean;
  readonly schemasApplied: boolean;
  readonly health: StorageHealth;
  readonly domains: readonly RelationalCutoverDomainResult[];
}

export interface RelationalCutoverOptions {
  readonly databasePath: string;
  /** Needed only by backfills that use path-oriented legacy readers. */
  readonly dataDir?: string;
  readonly domains?: readonly RelationalCutoverDomain[];
  readonly dryRun?: boolean;
  /** Default is shadow. Later phases require an active adapter and complete parity. */
  readonly targetPhase?: "shadow" | "relational_primary" | "relational_only";
  readonly updatedBy: string;
  readonly runtimeCapabilities?: RelationalCutoverRuntimeCapabilities;
  readonly appVersion?: string | null;
  readonly now?: () => Date;
}

export interface RelationalCutoverStatus {
  readonly databasePath: string;
  readonly source: "sqlite-kv" | "unavailable";
  readonly schemaMigrations: readonly { readonly id: string; readonly checksum: string }[];
  readonly domains: readonly {
    readonly domain: string;
    readonly phase: RelationalCutoverPhase;
    readonly primarySource: "json_records" | "relational";
    readonly watermark: string | null;
    readonly updatedAt: string;
    readonly updatedBy: string;
  }[];
}

const DEFAULT_DOMAINS: readonly RelationalCutoverDomain[] = ["conversation", "workflow-runtime", "registry", "memory", "artifact-governance"];
const CONVERSATION_COMPATIBILITY_ROOTS = new Set([
  "sessions", "session-messages", "conversation-actions", "conversation-events",
  "session-attachments", "session-interventions", "task-checkpoints", "task-workspaces",
  "session-bulk-operations", "conversation-coding-workspaces", "workspace-services",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function countRow(database: RelationalDatabase, sql: string, ...parameters: unknown[]): number {
  const row = asRecord(database.prepare(sql).get(...parameters));
  return Math.max(0, Number(row?.count || row?.c || 0));
}

function hasTable(database: RelationalDatabase, table: string): boolean {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

function ensureCoreSchemaMigration(database: RelationalDatabase, appVersion: string | null | undefined, now: () => Date): void {
  // File migrations and code-registered domain migrations share the audit
  // ledger. The current file runner correctly validates its own append-only
  // history but intentionally does not know namespaced domain ids, so do not
  // invoke it again once core 0001 is present.
  const coreInstalled = hasTable(database, "schema_migrations") && Boolean(database.prepare("SELECT 1 FROM schema_migrations WHERE migration_id='0001'").get());
  if (!coreInstalled) applySchemaMigrations(database, { appVersion, now });
}

function requireSqliteKvSource(database: RelationalDatabase): void {
  if (!hasTable(database, "json_records") || !hasTable(database, "logical_dirs")) {
    throw new Error("Relational cutover requires the current SQLite KV source (json_records and logical_dirs). File JSON is not a valid cutover source.");
  }
}

function sourceWatermark(database: RelationalDatabase): string {
  return String(countRow(database, "SELECT count(*) AS count FROM json_records"));
}

function sourceDigest(database: RelationalDatabase): string {
  const rows = database.prepare("SELECT path, json_text FROM json_records ORDER BY path").all();
  const digest = createHash("sha256");
  for (const value of rows) {
    const row = asRecord(value) || {};
    digest.update(String(row.path || ""), "utf8");
    digest.update("\u0000", "utf8");
    digest.update(String(row.json_text || ""), "utf8");
    digest.update("\n", "utf8");
  }
  return digest.digest("hex");
}

function resolvedDataDir(databasePath: string, dataDir?: string): string {
  // The production SQLite location is <dataDir>/_storage/control-plane.sqlite3.
  // Requiring an explicit directory for non-standard paths prevents a CLI run
  // from accidentally reading a different profile's JSON/KV namespace.
  if (dataDir) return path.resolve(dataDir);
  return path.resolve(path.dirname(path.dirname(databasePath)));
}

/** Read-only path adapter over this exact SQLite KV database. */
class SqliteKvSource implements JsonStorageBackend {
  readonly kind = "sqlite-kv-cutover-source";
  constructor(private readonly database: RelationalDatabase, private readonly dataDir: string) {}
  ensureDir(): void { throw new Error("Cutover source is read-only."); }
  writeJson(): void { throw new Error("Cutover source is read-only."); }
  removeJson(): void { throw new Error("Cutover source is read-only."); }
  private key(filePath: string): string {
    const relative = path.relative(this.dataDir, path.resolve(filePath)).split(path.sep).join("/");
    if (!relative || relative === "." || relative === ".." || relative.startsWith("../")) throw new Error(`Cutover source path escapes data directory: ${filePath}`);
    return relative;
  }
  private directoryKey(directory: string): string {
    const relative = path.relative(this.dataDir, path.resolve(directory)).split(path.sep).join("/");
    if (!relative || relative === ".") return "";
    if (relative === ".." || relative.startsWith("../")) throw new Error(`Cutover source path escapes data directory: ${directory}`);
    return relative;
  }
  private absolute(relative: string): string { return path.join(this.dataDir, ...relative.split("/")); }
  exists(filePath: string): boolean { return Boolean(this.database.prepare("SELECT 1 FROM json_records WHERE path=?").get(this.key(filePath))); }
  listDirs(directory: string): string[] {
    const parent = this.directoryKey(directory);
    return this.database.prepare("SELECT path FROM logical_dirs WHERE parent_path=? AND path<>? ORDER BY path").all(parent, parent)
      .map((value) => this.absolute(String(asRecord(value)?.path || "")));
  }
  listJsonFiles(directory: string): string[] {
    const parent = this.directoryKey(directory);
    return this.database.prepare("SELECT path FROM json_records WHERE parent_path=? ORDER BY path").all(parent)
      .map((value) => this.absolute(String(asRecord(value)?.path || "")));
  }
  listJsonFilesPage(directory: string, options: { afterName?: string; limit?: number; descending?: boolean } = {}): string[] {
    const all = this.listJsonFiles(directory);
    const after = options.afterName || "";
    const descending = options.descending === true;
    return all.filter((file) => !after || (descending ? path.basename(file) < after : path.basename(file) > after))
      .sort((left, right) => descending ? right.localeCompare(left) : left.localeCompare(right))
      .slice(0, Math.max(1, Math.min(10_000, options.limit || 250)));
  }
  readJson<T>(filePath: string): T {
    const row = asRecord(this.database.prepare("SELECT json_text FROM json_records WHERE path=?").get(this.key(filePath)));
    if (!row) throw new Error(`SQLite KV record is missing: ${filePath}`);
    return JSON.parse(String(row.json_text)) as T;
  }
}

function adapterResult(domain: RelationalCutoverDomain, database: RelationalDatabase, capabilities: RelationalCutoverRuntimeCapabilities | undefined) {
  const adapter = capabilities?.[domain];
  const active = Boolean(adapter?.reader && adapter?.writer && adapter.isActive({ domain, database }));
  return { registered: Boolean(adapter), active, evidence: adapter?.evidence || null };
}

function ensurePrimaryCapability(domain: RelationalCutoverDomain, database: RelationalDatabase, capabilities: RelationalCutoverRuntimeCapabilities | undefined): void {
  const adapter = adapterResult(domain, database, capabilities);
  if (!adapter.active) {
    throw new Error(`Refusing relational_primary for ${domain}: no active registered runtime adapter with both reader and writer capability.`);
  }
}

function requireConversationPrimaryParityEvidence(database: RelationalDatabase): string {
  const evidence = asRecord(database.prepare(`SELECT migration_run_id,source_digest,target_digest FROM data_migration_runs
    WHERE domain='conversation' AND operation='backfill' AND status='completed'
    ORDER BY completed_at DESC LIMIT 1`).get());
  if (!evidence || typeof evidence.migration_run_id !== "string" || typeof evidence.source_digest !== "string" ||
    typeof evidence.target_digest !== "string" || evidence.source_digest !== evidence.target_digest) {
    throw new Error("Refusing relational_only for conversation: no completed conversation backfill parity evidence exists.");
  }
  return evidence.migration_run_id;
}

function recordOperation(database: RelationalDatabase, input: { domain: string; operation: DataMigrationOperation; sourceCount: number; sourceDigest: string; now: () => Date }, operation: () => void): void {
  const migrationRunId = `cutover_${input.operation}_${randomUUID()}`;
  beginDataMigrationRun(database, { migrationRunId, domain: input.domain, operation: input.operation, sourceDigest: input.sourceDigest, sourceCount: input.sourceCount, readerVersion: "sqlite-kv-cutover-v1", now: input.now });
  try {
    operation();
    completeDataMigrationRun(database, { migrationRunId, status: "completed", targetDigest: input.sourceDigest, targetCount: input.sourceCount, now: input.now });
  } catch (error) {
    completeDataMigrationRun(database, { migrationRunId, status: "failed", targetCount: 0, errorCode: "cutover_failed", errorDetail: error instanceof Error ? error.message : String(error), now: input.now });
    throw error;
  }
}

function conversationResult(database: RelationalDatabase, dryRun: boolean, dataDir: string): { sourceCount: number; quarantined: number; parityOk: boolean; mismatches: number; parityQuarantined: number } {
  const backfill = backfillConversationDomain(database.database, {
    dryRun,
    turnLeaseDirectory: path.join(dataDir, "conversation-turn-leases"),
    // Retention may leave child records after the session envelope is gone.
    // Materialize deterministic archived parents during the production
    // cutover so no valid child data is discarded or left with broken FKs.
    materializeOrphanSessions: true,
  });
  const parity = backfill.parity || checkConversationDomainParity(database.database);
  return { sourceCount: backfill.source_rows_seen + backfill.turn_leases.source_records, quarantined: backfill.quarantine.length, parityOk: parity.ok, mismatches: parity.mismatches.length, parityQuarantined: 0 };
}

function unresolvedActiveConversationLeases(database: RelationalDatabase, leaseDirectory: string): number {
  const sources = new Map(readConversationTurnLeaseSources(leaseDirectory).items.map((item) => [item.lease.lease_id, item.lease]));
  const active = database.prepare("SELECT lease_id,session_id,lease_generation,fencing_token FROM conversation_turn_leases WHERE status='active'").all();
  return active.filter((value) => {
    const row = asRecord(value) || {};
    const source = sources.get(String(row.lease_id));
    return !source || source.status === "active" || source.session_id !== row.session_id ||
      Number(source.lease_generation || source.fencing_token) !== Number(row.lease_generation) ||
      source.fencing_token !== Number(row.fencing_token);
  }).length;
}

function memoryResult(database: RelationalDatabase, dryRun: boolean): { sourceCount: number; quarantined: number; parityOk: boolean; mismatches: number; parityQuarantined: number } {
  const backfill = backfillMemoryDomain(database.database, { dryRun });
  const extension = dryRun ? { source_records: 0, quarantined: 0, parity_ok: true } : backfillMemoryPrimaryExtension(database.database);
  const parity = backfill.parity || checkMemoryDomainParity(database.database);
  return { sourceCount: backfill.source_rows_seen + extension.source_records, quarantined: backfill.quarantine.length + extension.quarantined, parityOk: parity.ok && extension.parity_ok, mismatches: parity.mismatches.length, parityQuarantined: 0 };
}

function workflowResult(database: RelationalDatabase, source: JsonStorageBackend, dataDir: string): { sourceCount: number; quarantined: number; parityOk: boolean; mismatches: number; parityQuarantined: number } {
  // Agent DAG execution leases deliberately use atomic filesystem writes,
  // rather than the compatibility KV backend. Include that ownership/fence
  // history explicitly so primary cutover cannot strand an active runner.
  const legacy = readWorkflowRuntimeJsonSource(source, { filesystemDagLeaseDirectory: path.join(dataDir, "agent-dag-leases") });
  const sqlite = database.database as unknown as WorkflowSqlDatabase;
  const backfill = backfillWorkflowRuntimeFromJson(sqlite, legacy);
  const parity = checkWorkflowRuntimeJsonParity(sqlite, legacy);
  const legacyBackfill = backfillWorkflowLegacy({ database: sqlite, source: readWorkflowLegacyJsonSource(source, { dataDir }) });
  const runEventsSource = readWorkflowRunEventsJsonSource(source);
  const runEventsBackfill = backfillWorkflowRunEvents({ database: sqlite, source: runEventsSource });
  const runEventsParity = parityWorkflowRunEvents({ database: sqlite, source: runEventsSource });
  const workflowIssues = [...backfill.quarantined, ...legacyBackfill.quarantined, ...runEventsBackfill.quarantined];
  if (workflowIssues.length) {
    const grouped = Object.entries(workflowIssues.reduce<Record<string, number>>((counts, issue) => {
      const key = `${issue.collection}:${issue.code}`;
      counts[key] = (counts[key] || 0) + 1;
      return counts;
    }, {}));
    throw new Error(`WORKFLOW_BACKFILL_QUARANTINE: backfill quarantined ${workflowIssues.length} issue(s); groups=${JSON.stringify(grouped)} samples=${JSON.stringify(workflowIssues.slice(0, 20))}`);
  }
  return {
    sourceCount: backfill.sourceRecords + legacyBackfill.sourceRecords + runEventsBackfill.sourceRecords,
    quarantined: backfill.quarantined.length + legacyBackfill.quarantined.length + runEventsBackfill.quarantined.length,
    parityOk: parity.ok && legacyBackfill.quarantined.length === 0 && runEventsParity.quarantined.length === 0 && runEventsParity.mismatches.length === 0,
    mismatches: parity.mismatches.length + runEventsParity.mismatches.length,
    parityQuarantined: parity.quarantined.length + legacyBackfill.quarantined.length + runEventsParity.quarantined.length,
  };
}

function artifactResult(database: RelationalDatabase, source: JsonStorageBackend): { sourceCount: number; quarantined: number; parityOk: boolean; mismatches: number; parityQuarantined: number } {
  const legacy = readArtifactGovernanceJsonSource(source);
  const sqlite = database.database as unknown as ArtifactGovernanceDatabase;
  // Historical profiles contain schedule-run snapshots whose parent schedule
  // was retained elsewhere, plus a small number of concurrent audit forks.
  // Preserve both as lossless evidence during the production cutover; strict
  // unit callers can keep the default quarantine behavior.
  const options = { materializeOrphanSchedules: true, allowHistoricalAuditForks: true };
  const backfill = backfillArtifactGovernance(sqlite, legacy, options);
  const parity = checkArtifactGovernanceParity(sqlite, legacy, options);
  return { sourceCount: backfill.sourceRecords, quarantined: backfill.quarantined.length, parityOk: parity.ok, mismatches: parity.mismatches.length, parityQuarantined: parity.quarantined.length };
}

function registryDirectories(): Array<{ kind: RegistryBackfillRecord["kind"]; directory: string }> {
  return [
    { kind: "workspace", directory: WORKSPACES_DIR }, { kind: "workspace_member", directory: WORKSPACE_MEMBERS_DIR },
    { kind: "project", directory: LOCAL_PROJECTS_DIR }, { kind: "binding", directory: WORKSPACE_BINDINGS_DIR },
    { kind: "provider_connection", directory: PROVIDER_CONNECTIONS_DIR }, { kind: "skill", directory: SKILLS_DIR },
    { kind: "provider_definition", directory: PROVIDER_DEFINITIONS_DIR }, { kind: "model_deployment", directory: MODEL_DEPLOYMENTS_DIR },
    { kind: "provider_secret_envelope", directory: PROVIDER_SECRETS_DIR },
    { kind: "skill_workspace_profile", directory: path.join(DATA_DIR, "skill-platform", "profiles") },
    { kind: "skill_lockfile", directory: path.join(DATA_DIR, "skill-platform", "locks") },
    { kind: "skill_catalog_source", directory: path.join(DATA_DIR, "skill-platform", "sources") },
    { kind: "skill_evaluation", directory: path.join(DATA_DIR, "skill-platform", "evaluations") },
    { kind: "skill_invocation", directory: path.join(DATA_DIR, "skill-invocations") },
    { kind: "agent_definition", directory: AGENT_DEFINITIONS_DIR }, { kind: "agent_version", directory: AGENT_VERSIONS_DIR },
    { kind: "agent_binding_snapshot", directory: AGENT_BINDING_SNAPSHOTS_DIR },
    { kind: "template", directory: TEMPLATES_DIR }, { kind: "orchestrator_profile", directory: ORCHESTRATOR_PROFILES_DIR },
    { kind: "legacy_agent_profile", directory: AGENT_PROFILES_DIR }, { kind: "agent_team", directory: AGENT_TEAMS_DIR },
    { kind: "mcp_server", directory: MCP_SERVERS_DIR }, { kind: "mcp_secret_envelope", directory: MCP_SECRETS_DIR },
  ];
}

function registryResult(database: RelationalDatabase, source: JsonStorageBackend): { sourceCount: number; quarantined: number; parityOk: boolean; mismatches: number; parityQuarantined: number } {
  const directories = registryDirectories();
  const records = collectRegistryBackfillItems({ reader: source, directories });
  // Workspace-scoped rows can outlive their workspace envelope (notably MCP
  // fixtures created for an isolated desktop profile). Preserve those rows
  // under an explicit archived placeholder instead of turning them into FK
  // quarantine debt.
  const workspaceIds = new Set(records.filter((record) => record.kind === "workspace").map((record) => String((record.record as unknown as Record<string, unknown>).workspace_id || "")));
  const referencedWorkspaceIds = new Set(records.map((record) => {
    const value = record.record as Record<string, unknown>;
    return typeof value.workspace_id === "string" && value.workspace_id.trim() ? value.workspace_id.trim() : "";
  }).filter(Boolean));
  const placeholderWorkspaceAt = new Date().toISOString();
  for (const workspaceId of referencedWorkspaceIds) {
    if (workspaceIds.has(workspaceId)) continue;
    records.push({ kind: "workspace", record: {
      workspace_id: workspaceId, name: `Legacy workspace ${workspaceId}`, status: "archived",
      created_by: "relational-cutover", created_at: placeholderWorkspaceAt, updated_at: placeholderWorkspaceAt,
    } });
    workspaceIds.add(workspaceId);
  }
  // Historical deployments/snapshots can outlive the connection or agent
  // envelope that originally created them.  Materialize minimal, explicitly
  // marked placeholders so relational foreign keys preserve the evidence
  // instead of quarantining otherwise valid historical records.
  const providerConnections = records.filter((record) => record.kind === "provider_connection").map((record) => record.record as ProviderConnectionRecord);
  const connectionIds = new Set(providerConnections.map((record) => record.connection_id));
  const nowIso = new Date().toISOString();
  // Secret envelopes are durable facts in their own right and can survive a
  // connection's JSON envelope (for example after a settings cleanup). Keep
  // the ciphertext and make the missing parent explicit rather than
  // quarantining the secret on a foreign-key failure.
  for (const item of records.filter((record) => record.kind === "provider_secret_envelope")) {
    const secret = item.record as { connection_id: string; workspace_id: string; updated_at: string };
    if (connectionIds.has(secret.connection_id)) continue;
    const createdAt = secret.updated_at || nowIso;
    providerConnections.push({
      connection_id: secret.connection_id, workspace_id: secret.workspace_id || "default",
      name: `Legacy connection ${secret.connection_id}`, agent_runtime: "legacy", provider: `legacy-${secret.connection_id}`,
      protocol: "openai-compatible", base_url: null, models: [], default_model: null,
      model_descriptors: [], max_input_tokens: 131072, max_output_tokens: 16384,
      context_compression_enabled: true, context_compression_threshold_percent: 80,
      max_continuation_rounds: 4, max_tool_rounds: 0, credential_source: "managed", credential_env: "",
      verification: null, status: "active", metadata: { legacy_placeholder: true, source: "provider-secret-envelope" },
      created_at: createdAt, updated_at: createdAt,
    });
    connectionIds.add(secret.connection_id);
  }
  for (const item of records.filter((record) => record.kind === "model_deployment")) {
    const deployment = item.record as ModelDeploymentRecord;
    if (connectionIds.has(deployment.connection_id)) continue;
    const provider = String(deployment.provider_id || "provider_legacy").replace(/^provider_/, "") || "legacy";
    providerConnections.push({
      connection_id: deployment.connection_id,
      workspace_id: deployment.workspace_id || "default",
      name: `Legacy connection ${deployment.connection_id}`,
      agent_runtime: "legacy",
      provider,
      protocol: "openai-compatible",
      base_url: null,
      models: [deployment.model],
      default_model: deployment.model,
      model_descriptors: [],
      max_input_tokens: deployment.context_window,
      max_output_tokens: deployment.max_output_tokens,
      context_compression_enabled: true,
      context_compression_threshold_percent: 80,
      max_continuation_rounds: 4,
      max_tool_rounds: deployment.supports_tools ? 8 : 0,
      credential_source: "environment",
      credential_env: "",
      verification: null,
      status: deployment.status,
      metadata: { legacy_placeholder: true, source_deployment_id: deployment.deployment_id },
      created_at: deployment.created_at || nowIso,
      updated_at: deployment.updated_at || nowIso,
    });
    connectionIds.add(deployment.connection_id);
  }
  for (const item of records.filter((record) => record.kind === "agent_version")) {
    const version = item.record as AgentVersionRecord;
    const connectionId = version.model_policy?.provider_connection_id;
    if (!connectionId || connectionIds.has(connectionId)) continue;
    providerConnections.push({ connection_id: connectionId, workspace_id: version.workspace_id || "default", name: `Legacy connection ${connectionId}`, agent_runtime: "legacy", provider: "legacy", protocol: "openai-compatible", base_url: null, models: version.model_policy?.model ? [version.model_policy.model] : [], default_model: version.model_policy?.model || null, model_descriptors: [], max_input_tokens: 128000, max_output_tokens: 16384, context_compression_enabled: true, context_compression_threshold_percent: 80, max_continuation_rounds: 4, max_tool_rounds: version.tool_policy?.max_tool_rounds || 0, credential_source: "environment", credential_env: "", verification: null, status: "active", metadata: { legacy_placeholder: true, source: "agent-version" }, created_at: version.created_at || nowIso, updated_at: version.created_at || nowIso });
    connectionIds.add(connectionId);
  }
  // `records` already contains the source connections; append only the
  // synthesized placeholders created above.
  const sourceConnectionIds = new Set(records.filter((record) => record.kind === "provider_connection").map((record) => (record.record as ProviderConnectionRecord).connection_id));
  for (const item of providerConnections) if (!sourceConnectionIds.has(item.connection_id)) records.push({ kind: "provider_connection", record: item });
  // Provider definitions and deployments were historically derived on demand,
  // so older installs do not necessarily have their JSON mirrors. Materialize
  // the canonical relational records from every connection during backfill.
  const knownDefinitions = new Set(records.filter((record) => record.kind === "provider_definition").map((record) => (record.record as ProviderDefinitionRecord).provider_id));
  const knownDeployments = new Set(records.filter((record) => record.kind === "model_deployment").map((record) => (record.record as ModelDeploymentRecord).deployment_id));
  for (const item of records.filter((record) => record.kind === "provider_connection")) {
    const connection = item.record as ProviderConnectionRecord;
    const providerId = `provider_${connection.provider.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "") || "custom"}`;
    if (!knownDefinitions.has(providerId)) {
      records.push({ kind: "provider_definition", record: { provider_id: providerId, workspace_id: connection.workspace_id || "default", name: connection.provider || connection.name, protocol: connection.protocol, provider_family: connection.provider || "custom", capabilities: ["chat", "streaming", ...(connection.max_tool_rounds > 0 ? ["tools"] : [])], status: connection.status, metadata: { source: "provider-connection", connection_id: connection.connection_id }, created_at: connection.created_at, updated_at: connection.updated_at } });
    }
    for (const model of [...new Set([connection.default_model, ...connection.models].filter((value): value is string => typeof value === "string" && !!value.trim()))]) {
      const deploymentId = `deployment_${connection.connection_id}_${model.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "")}`;
      if (knownDeployments.has(deploymentId)) continue;
      const descriptor = connection.model_descriptors.find((candidate) => candidate.model === model);
      const contextWindow = Math.min(connection.max_input_tokens, descriptor?.context_window || connection.max_input_tokens);
      const maxOutputTokens = Math.min(connection.max_output_tokens, descriptor?.max_output_tokens || connection.max_output_tokens);
      records.push({ kind: "model_deployment", record: { deployment_id: deploymentId, workspace_id: connection.workspace_id || "default", provider_id: providerId, connection_id: connection.connection_id, model, display_name: `${connection.name} / ${model}`, modalities: ["text"], context_window: contextWindow, max_output_tokens: maxOutputTokens, supports_tools: connection.max_tool_rounds > 0, supports_streaming: true, status: connection.status, connection_revision: createHash("sha256").update(JSON.stringify({ updated_at: connection.updated_at, model, context_window: contextWindow, max_output_tokens: maxOutputTokens })).digest("hex"), metadata: { source: "provider-connection" }, created_at: connection.created_at, updated_at: connection.updated_at } });
    }
  }
  const knownAgentDefinitions = new Set(records.filter((record) => record.kind === "agent_definition").map((record) => String((record.record as AgentDefinitionRecord).agent_id)));
  const knownAgentVersions = new Set(records.filter((record) => record.kind === "agent_version").map((record) => `${String((record.record as AgentVersionRecord).agent_id)}@${String((record.record as AgentVersionRecord).version)}`));
  for (const item of records.filter((record) => record.kind === "agent_version")) {
    const version = item.record as AgentVersionRecord;
    if (knownAgentDefinitions.has(version.agent_id)) continue;
    const createdAt = String(version.created_at || nowIso);
    records.push({ kind: "agent_definition", record: { agent_id: version.agent_id, workspace_id: version.workspace_id || "default", name: version.agent_id, description: String(version.responsibility || "Legacy agent version"), latest_version: Number(version.version) || 1, published_version: version.status === "published" ? Number(version.version) || 1 : null, status: "active", metadata: { legacy_placeholder: true, source: "agent-version" }, created_at: createdAt, updated_at: createdAt } });
    knownAgentDefinitions.add(version.agent_id);
  }
  for (const item of providerConnections) if (!records.some((record) => record.kind === "provider_connection" && (record.record as ProviderConnectionRecord).connection_id === item.connection_id)) records.push({ kind: "provider_connection", record: item });
  for (const item of records.filter((record) => record.kind === "agent_binding_snapshot")) {
    const snapshot = item.record as AgentBindingSnapshot;
    const agentId = String(snapshot.agent_id);
    const version = Number(snapshot.agent_version) || 1;
    const workspaceId = "default";
    const createdAt = String(snapshot.created_at || nowIso);
    if (!knownAgentDefinitions.has(agentId)) {
      records.push({ kind: "agent_definition", record: { agent_id: agentId, workspace_id: workspaceId, name: String(snapshot.agent_name || agentId), description: String(snapshot.responsibility || "Legacy agent snapshot"), latest_version: version, published_version: version, status: "active", metadata: { legacy_placeholder: true, source: "agent-binding-snapshot" }, created_at: createdAt, updated_at: createdAt } });
      knownAgentDefinitions.add(agentId);
    }
    const versionKey = `${agentId}@${version}`;
    if (!knownAgentVersions.has(versionKey)) {
      const role = ["orchestrator", "supervisor", "worker", "reviewer", "specialist"].includes(String(snapshot.agent_role)) ? String(snapshot.agent_role) : "specialist";
      records.push({ kind: "agent_version", record: {
        agent_id: agentId, workspace_id: workspaceId, version, status: "published", role: role as never,
        responsibility: String(snapshot.responsibility || "Legacy agent snapshot"), system_prompt: String(snapshot.system_prompt || "You are a reliable My Mate task agent."),
        model_policy: { deployment_id: snapshot.model_deployment_id || null, provider_connection_id: snapshot.provider_connection_id || null, model: snapshot.model || null, allow_runtime_override: true },
        capability_policy: snapshot.capability_policy || { capability_tags: [], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] },
        tool_policy: snapshot.tool_policy || { allowed_tools: [], denied_tools: [], max_tool_rounds: null },
        skill_policy: snapshot.skill_policy || { locked_skills: [], denied_skills: [], dynamic_activation: true }, memory_policy: snapshot.memory_policy || { enabled: true, automatic_recall: true, write_mode: "review" },
        context_policy: snapshot.context_policy || { compression_enabled: true, compression_threshold_percent: 80, max_continuation_rounds: null }, runtime_policy: snapshot.runtime_policy || { runtime: "native", sandbox: "auto", timeout_seconds: 1800 },
        workspace_policy: snapshot.workspace_policy || { read: true, write: true, allowed_project_ids: [] }, autonomy_ceiling: snapshot.autonomy_ceiling || "assisted", artifact_policy: snapshot.artifact_policy || {}, delivery_policy: snapshot.delivery_policy || {}, metadata: { legacy_placeholder: true, source: "agent-binding-snapshot" }, created_by: "relational-cutover", created_at: createdAt, published_at: createdAt,
      } as AgentVersionRecord });
      knownAgentVersions.add(versionKey);
    }
  }
  // MCP secret envelopes have a composite FK to their server. A server can be
  // removed while its encrypted secret remains for audit/rotation purposes;
  // preserve that evidence behind a disabled placeholder server.
  const mcpServerKeys = new Set(records.filter((record) => record.kind === "mcp_server").map((record) => {
    const value = record.record as Record<string, unknown>;
    return `${String(value.workspace_id || "default")}\u0000${String(value.server_id || "")}`;
  }));
  for (const item of records.filter((record) => record.kind === "mcp_secret_envelope")) {
    const secret = item.record as Record<string, unknown>;
    const workspaceId = String(secret.workspace_id || "default");
    const serverId = String(secret.server_id || "");
    const key = `${workspaceId}\u0000${serverId}`;
    if (!serverId || mcpServerKeys.has(key)) continue;
    const updatedAt = String(secret.updated_at || nowIso);
    records.push({ kind: "mcp_server", record: {
      server_id: serverId, workspace_id: workspaceId, name: `Legacy MCP server ${serverId}`,
      transport: "stdio", enabled: false, status: "legacy", metadata: { legacy_placeholder: true, source: "mcp-secret-envelope" },
      created_at: updatedAt, updated_at: updatedAt,
    } });
    mcpServerKeys.add(key);
  }
  const knownSkillIds = new Set(records.filter((record) => record.kind === "skill").map((record) => String((record.record as SkillRecord).skill_id)));
  const referencedSkillIds = new Set<string>();
  for (const item of records.filter((record) => record.kind === "agent_version" || record.kind === "agent_binding_snapshot")) {
    const policy = (item.record as AgentVersionRecord | AgentBindingSnapshot).skill_policy;
    for (const skill of Array.isArray(policy?.locked_skills) ? policy.locked_skills : []) if (skill && typeof skill.skill_id === "string") referencedSkillIds.add(skill.skill_id);
    for (const skill of Array.isArray(policy?.denied_skills) ? policy.denied_skills : []) if (typeof skill === "string") referencedSkillIds.add(skill);
  }
  for (const skillId of referencedSkillIds) if (!knownSkillIds.has(skillId)) {
    records.push({ kind: "skill", record: { skill_id: skillId, workspace_id: "default", name: skillId, description: "Legacy skill referenced by an agent policy", category: "legacy", allowed_tools: [], input_schema: {}, output_contract: {}, tags: ["legacy-placeholder"], status: "active", metadata: { legacy_placeholder: true, source: "agent-policy" }, created_at: nowIso, updated_at: nowIso } });
    knownSkillIds.add(skillId);
  }
  const items = <T>(kind: RegistryBackfillRecord["kind"]): T[] => records.filter((record) => record.kind === kind).map((record) => record.record as T);
  backfillRegistryDomain({ database, readerVersion: "sqlite-kv-cutover-v1",
    workspaces: items<WorkspaceRecord>("workspace"), workspaceMembers: items<WorkspaceMemberRecord>("workspace_member"),
    projects: items<LocalProjectRecord>("project"), bindings: items<WorkspaceBindingRecord>("binding"),
    providerConnections: items<ProviderConnectionRecord>("provider_connection"), skills: items<SkillRecord>("skill"),
    providerDefinitions: items<ProviderDefinitionRecord>("provider_definition"), modelDeployments: items<ModelDeploymentRecord>("model_deployment"),
    providerSecretEnvelopes: records.filter((record) => record.kind === "provider_secret_envelope").map((record) => record.record as { connection_id: string; workspace_id: string; algorithm: "aes-256-gcm"; iv: string; auth_tag: string; ciphertext: string; updated_at: string }),
    skillWorkspaceProfiles: items<SkillWorkspaceProfile>("skill_workspace_profile"), skillLockfiles: items<SkillLockfileRecord>("skill_lockfile"), skillCatalogSources: items<SkillCatalogSourceRecord>("skill_catalog_source"), skillEvaluations: items<SkillEvaluationRecord>("skill_evaluation"), skillInvocations: items<SkillInvocationRecord>("skill_invocation"),
    agentDefinitions: items<AgentDefinitionRecord>("agent_definition"), agentVersions: items<AgentVersionRecord>("agent_version"),
    bindingSnapshots: items<AgentBindingSnapshot>("agent_binding_snapshot"), templates: items<Record<string, unknown>>("template"), orchestratorProfiles: items<Record<string, unknown>>("orchestrator_profile"), legacyAgentProfiles: items<Record<string, unknown>>("legacy_agent_profile"), agentTeams: items<Record<string, unknown>>("agent_team"), mcpServers: items<Record<string, unknown>>("mcp_server"), mcpSecretEnvelopes: items<Record<string, unknown>>("mcp_secret_envelope") });
  const parity = compareRegistryParity(database, records);
  return { sourceCount: records.length, quarantined: parity.quarantined, parityOk: parity.mismatches.length === 0 && parity.quarantined === 0, mismatches: parity.mismatches.length, parityQuarantined: parity.quarantined };
}

function normalizeDomains(domains: readonly RelationalCutoverDomain[] | undefined): RelationalCutoverDomain[] {
  const selected = domains ? [...domains] : [...DEFAULT_DOMAINS];
  if (!selected.length) throw new Error("At least one relational cutover domain is required.");
  if (new Set(selected).size !== selected.length) throw new Error("Relational cutover domains must not contain duplicates.");
  for (const domain of selected) if (!DEFAULT_DOMAINS.includes(domain)) throw new Error(`Unsupported relational cutover domain: ${domain}`);
  return selected;
}

function upsertCompatibilityJsonRecord(database: RelationalDatabase, relativePath: string, jsonText: string): void {
  const parts = relativePath.split("/");
  let parent = "";
  for (const part of parts.slice(0, -1)) {
    const current = parent ? `${parent}/${part}` : part;
    database.prepare("INSERT OR IGNORE INTO logical_dirs(path,parent_path,name) VALUES(?,?,?)").run(current, parent, part);
    parent = current;
  }
  const name = parts.at(-1);
  if (!name) throw new Error("Conversation compatibility export produced an empty path.");
  database.prepare(`INSERT INTO json_records(path,parent_path,name,json_text) VALUES(?,?,?,?)
    ON CONFLICT(path) DO UPDATE SET parent_path=excluded.parent_path,name=excluded.name,json_text=excluded.json_text`)
    .run(relativePath, parent, name, jsonText);
}

/** Rebuild the conversation compatibility projection from the current
 * relational authority. This intentionally bypasses runtime write suppression:
 * rollback is an explicit recovery operation, never an ordinary dual write. */
function exportConversationCompatibilityProjection(database: RelationalDatabase, dataDir: string): number {
  const exported: Array<{ path: string; json: string }> = [];
  const add = (sql: string, toPath: (row: Record<string, unknown>) => string) => {
    for (const value of database.prepare(sql).all()) {
      const row = asRecord(value);
      if (!row || typeof row.record_json !== "string") throw new Error("CONVERSATION_COMPATIBILITY_EXPORT_INVALID_RECORD");
      JSON.parse(row.record_json);
      exported.push({ path: toPath(row), json: row.record_json });
    }
  };
  add("SELECT session_id, metadata_json AS record_json FROM sessions", (row) => `sessions/${row.session_id}.json`);
  add("SELECT message_id, session_id, metadata_json AS record_json FROM session_messages", (row) => `session-messages/${row.session_id}/${row.message_id}.json`);
  add("SELECT a.action_id,a.session_id,r.record_json FROM conversation_actions a JOIN conversation_action_records r USING(action_id)", (row) => `conversation-actions/${encodeURIComponent(String(row.session_id))}/${encodeURIComponent(String(row.action_id))}.json`);
  add("SELECT e.event_id,e.session_id,e.sequence,r.record_json FROM conversation_events e JOIN conversation_event_records r USING(event_id)", (row) => `conversation-events/${encodeURIComponent(String(row.session_id))}/${String(row.sequence).padStart(10, "0")}-${encodeURIComponent(String(row.event_id))}.json`);
  add("SELECT attachment_id,session_id,record_json FROM session_attachments", (row) => `session-attachments/${row.session_id}/${row.attachment_id}.json`);
  add("SELECT intervention_id,session_id,record_json FROM session_interventions", (row) => `session-interventions/${row.session_id}/${row.intervention_id}.json`);
  add("SELECT checkpoint_id,workspace_id,session_id,record_json FROM task_checkpoints", (row) => `task-checkpoints/${encodeURIComponent(String(row.workspace_id))}/${encodeURIComponent(String(row.session_id))}/${encodeURIComponent(String(row.checkpoint_id))}.json`);
  add("SELECT session_id,record_json FROM task_workspaces", (row) => `task-workspaces/${encodeURIComponent(String(row.session_id))}.json`);
  add("SELECT workspace_id,idempotency_key,record_json FROM session_bulk_archive_operations", (row) => `session-bulk-operations/${encodeURIComponent(String(row.workspace_id))}/${createHash("sha256").update(String(row.idempotency_key)).digest("hex")}.json`);
  add("SELECT session_id,record_json FROM conversation_coding_transactions", (row) => `conversation-coding-workspaces/${row.session_id}/current.json`);
  add("SELECT service_id,record_json FROM workspace_services", (row) => `workspace-services/${row.service_id}.json`);
  for (const value of database.prepare(`SELECT session_id,request_id,workspace_id,request_digest,status,lease_id,checkpoint_id,
    terminal_type,terminal_payload_json,terminal_sequence,accepted_at,updated_at,terminal_at
    FROM conversation_request_receipts`).all()) {
    const row = asRecord(value);
    if (!row) throw new Error("CONVERSATION_COMPATIBILITY_EXPORT_INVALID_RECEIPT");
    const requestId = String(row.request_id || "");
    const sessionId = String(row.session_id || "");
    if (!requestId || !sessionId) throw new Error("CONVERSATION_COMPATIBILITY_EXPORT_INVALID_RECEIPT");
    exported.push({
      path: `conversation-events/${encodeURIComponent(sessionId)}/_request-receipts/${createHash("sha256").update(requestId).digest("hex")}.json`,
      json: JSON.stringify({ schema_version: 1, workspace_id: row.workspace_id, session_id: sessionId, request_id: requestId,
        request_digest: row.request_digest, status: row.status, lease_id: row.lease_id, checkpoint_id: row.checkpoint_id,
        terminal_type: row.terminal_type, terminal_payload: row.terminal_payload_json ? JSON.parse(String(row.terminal_payload_json)) : null,
        terminal_sequence: row.terminal_sequence, accepted_at: row.accepted_at, updated_at: row.updated_at, terminal_at: row.terminal_at }),
    });
  }
  database.transaction(() => {
    // A relational delete is authoritative. Remove every old compatibility
    // record before rebuilding so rollback never revives a deleted object.
    database.prepare(`DELETE FROM json_records WHERE path IN (${[...CONVERSATION_COMPATIBILITY_ROOTS].map(() => "?").join(",")})
      OR ${[...CONVERSATION_COMPATIBILITY_ROOTS].map(() => "path LIKE ?").join(" OR ")}`)
      .run(...[...CONVERSATION_COMPATIBILITY_ROOTS], ...[...CONVERSATION_COMPATIBILITY_ROOTS].map((root) => `${root}/%`));
    for (const item of exported) upsertCompatibilityJsonRecord(database, item.path, item.json);
  });
  exportConversationLeaseCompatibilityProjection(database, dataDir);
  return exported.length;
}

function exportConversationLeaseCompatibilityProjection(database: RelationalDatabase, dataDir: string): void {
  const root = path.join(dataDir, "conversation-turn-leases");
  const stage = path.join(dataDir, `.conversation-turn-leases.rollback-stage-${process.pid}-${Date.now()}`);
  const backup = path.join(dataDir, `.conversation-turn-leases.rollback-backup-${process.pid}-${Date.now()}`);
  const latestBySession = new Map<string, { workspaceId: string; sessionId: string; token: number; generation: number; recordJson: string }>();
  for (const value of database.prepare(`SELECT l.session_id,l.fencing_token,l.lease_generation,r.record_json
    FROM conversation_turn_leases l JOIN conversation_turn_lease_records r USING(lease_id)
    ORDER BY l.lease_generation DESC,l.fencing_token DESC,l.lease_id DESC`).all()) {
    const row = asRecord(value);
    if (!row || typeof row.record_json !== "string") throw new Error("CONVERSATION_COMPATIBILITY_EXPORT_INVALID_LEASE");
    const record = asRecord(JSON.parse(row.record_json));
    const workspaceId = typeof record?.workspace_id === "string" ? record.workspace_id : "";
    const sessionId = typeof record?.session_id === "string" ? record.session_id : "";
    const token = Number(row.fencing_token);
    const generation = Number(row.lease_generation);
    if (!workspaceId || !sessionId || !Number.isInteger(token) || token < 1 || !Number.isInteger(generation) || generation < 1) {
      throw new Error("CONVERSATION_COMPATIBILITY_EXPORT_INVALID_LEASE");
    }
    const key = `${workspaceId}\u0000${sessionId}`;
    if (!latestBySession.has(key)) latestBySession.set(key, { workspaceId, sessionId, token, generation, recordJson: row.record_json });
  }
  try {
    fs.mkdirSync(stage, { recursive: true });
    for (const lease of latestBySession.values()) {
      const directory = path.join(stage, encodeURIComponent(lease.workspaceId));
      fs.mkdirSync(directory, { recursive: true });
      const base = encodeURIComponent(lease.sessionId);
      fs.writeFileSync(path.join(directory, `${base}.json`), `${JSON.stringify(JSON.parse(lease.recordJson), null, 2)}\n`, "utf8");
      fs.writeFileSync(path.join(directory, `${base}.fence.json`), `${JSON.stringify({ schema_version: 1, fencing_token: lease.token, updated_at: new Date().toISOString() }, null, 2)}\n`, "utf8");
    }
    if (fs.existsSync(root)) fs.renameSync(root, backup);
    try {
      fs.renameSync(stage, root);
    } catch (error) {
      if (fs.existsSync(backup)) fs.renameSync(backup, root);
      throw error;
    }
    fs.rmSync(backup, { recursive: true, force: true });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function promoteConversationToRelationalOnly(database: RelationalDatabase, options: RelationalCutoverOptions, now: () => Date): RelationalCutoverDomainResult {
  // relational_primary has already completed the compatibility backfill.
  // At this point the relation is authoritative, so an old mirror is neither
  // a valid input nor a repair source. Never call a backfill from this path.
  assertStorageHealthy(database);
  const state = asRecord(database.prepare("SELECT phase,primary_source FROM domain_cutovers WHERE domain='conversation'").get());
  if (!state || state.phase !== "relational_primary" || state.primary_source !== "relational") {
    throw new Error("Refusing relational_only for conversation: the domain must already be relational_primary.");
  }
  ensurePrimaryCapability("conversation", database, options.runtimeCapabilities);
  const evidenceMigrationRunId = requireConversationPrimaryParityEvidence(database);
  database.transaction(() => {
    const lockedState = asRecord(database.prepare("SELECT phase,primary_source FROM domain_cutovers WHERE domain='conversation'").get());
    if (!lockedState || lockedState.phase !== "relational_primary" || lockedState.primary_source !== "relational") {
      throw new Error("Refusing relational_only for conversation: the domain is no longer relational_primary.");
    }
    ensurePrimaryCapability("conversation", database, options.runtimeCapabilities);
    requireConversationPrimaryParityEvidence(database);
    setDomainCutover(database, { domain: "conversation", phase: "relational_only", watermark: sourceWatermark(database), updatedBy: options.updatedBy, now });
  });
  return { domain: "conversation", source: "sqlite-kv", phase: "relational_only", backfill: { sourceCount: 0, quarantined: 0, performed: false }, parity: { ok: true, mismatches: 0, quarantined: 0, fresh: false, basis: "relational_primary_evidence", evidenceMigrationRunId }, runtimeAdapter: adapterResult("conversation", database, options.runtimeCapabilities) };
}

/**
 * Executes only the database half of cutover.  It deliberately never mutates
 * existing stores or routes: primary state is merely a durable gate which the
 * future store adapters must honor.  Thus an operator cannot accidentally
 * switch an active product path just because tables and backfill exist.
 */
export function runRelationalCutover(options: RelationalCutoverOptions): RelationalCutoverResult {
  if (options.dryRun) {
    // Backfill helpers deliberately create their domain schema. Run their
    // full behavior on a checkpointed clone so `dry-run` cannot leave tables,
    // migration rows, cutover phases, or parity fixtures in the live DB.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-relational-cutover-dry-run-"));
    const stagedPath = path.join(root, "control-plane.sqlite3");
    try {
      cloneSqliteDatabase(options.databasePath, stagedPath);
      const simulated = runRelationalCutover({ ...options, databasePath: stagedPath, dryRun: false, updatedBy: `${options.updatedBy}:dry-run` });
      return { ...simulated, databasePath: path.resolve(options.databasePath), dryRun: true, schemasApplied: false };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  const database = openRelationalDatabase(options.databasePath);
  const now = options.now || (() => new Date());
  const dryRun = false;
  const targetPhase = options.targetPhase || "shadow";
  try {
    requireSqliteKvSource(database);
    if (!dryRun) {
      ensureCoreSchemaMigration(database, options.appVersion, now);
      applyAllDomainSchemaMigrations(database, { appVersion: options.appVersion, now });
    }
    const dataDir = resolvedDataDir(options.databasePath, options.dataDir);
    // Path-oriented readers use config roots. Refuse a mismatched profile
    // rather than silently pointing a cutover at a different data directory.
    const pathDomainsRequested = (options.domains || DEFAULT_DOMAINS).some((domain) => ["workflow-runtime", "registry", "artifact-governance"].includes(domain));
    if (pathDomainsRequested && path.resolve(dataDir) !== path.resolve(DATA_DIR)) {
      throw new Error("Path-oriented relational backfills require dataDir to match the running control-plane DATA_DIR.");
    }
    const source = new SqliteKvSource(database, dataDir);
    const domains = normalizeDomains(options.domains);
    if (targetPhase === "relational_only") {
      if (domains.length !== 1 || domains[0] !== "conversation") {
        throw new Error("relational_only is currently implemented only for the conversation domain.");
      }
      const result = promoteConversationToRelationalOnly(database, options, now);
      return { databasePath: database.path, dryRun, schemasApplied: true, health: assertStorageHealthy(database), domains: [result] };
    }
    if (targetPhase === "relational_primary") assertPrimaryPersistenceCoverage(database, domains);
    // Fail before recording a partial backfill phase.  A primary cutover is a
    // runtime deployment action, not a convenient way to request a backfill.
    if (targetPhase === "relational_primary") {
      for (const domain of domains) ensurePrimaryCapability(domain, database, options.runtimeCapabilities);
      if (domains.includes("conversation")) {
        // A live filesystem lease can be concurrently renewed while JSON/KV is
        // still authoritative. Refuse the primary flip; shadow import remains
        // available and preserves the current lease for later inspection.
        assertConversationTurnLeaseMigrationSafe(path.join(dataDir, "conversation-turn-leases"));
        const unresolvedRelationalLeases = unresolvedActiveConversationLeases(database, path.join(dataDir, "conversation-turn-leases"));
        if (unresolvedRelationalLeases > 0) {
          throw new Error(`CONVERSATION_TURN_LEASE_CUTOVER_BLOCKED_RELATIONAL_ACTIVE: ${unresolvedRelationalLeases} active relational lease(s) are not matched by the same released filesystem fence.`);
        }
      }
    }
    const digest = sourceDigest(database);
    const sourceCount = countRow(database, "SELECT count(*) AS count FROM json_records");
    const results: RelationalCutoverDomainResult[] = [];
    for (const domain of domains) {
      if (!dryRun) setDomainCutover(database, { domain, phase: "backfill", watermark: sourceWatermark(database), updatedBy: options.updatedBy, now });
      let result: { sourceCount: number; quarantined: number; parityOk: boolean; mismatches: number; parityQuarantined: number };
      const perform = () => {
        result = domain === "conversation" ? conversationResult(database, dryRun, dataDir)
          : domain === "memory" ? memoryResult(database, dryRun)
            : domain === "workflow-runtime" ? workflowResult(database, source, dataDir)
              : domain === "artifact-governance" ? artifactResult(database, source)
                : registryResult(database, source);
      };
      if (dryRun) perform();
      else recordOperation(database, { domain, operation: "backfill", sourceCount, sourceDigest: digest, now }, perform);
      const completed = result!;
      if (completed.quarantined) {
        let detail = "";
        if (domain === "registry" && hasTable(database, "registry_quarantine")) {
          try { detail = ` reasons=${JSON.stringify(database.prepare("SELECT reason_code, count(*) AS count FROM registry_quarantine GROUP BY reason_code").all())} samples=${JSON.stringify(database.prepare("SELECT entity_key, reason_code FROM registry_quarantine ORDER BY rowid LIMIT 20").all())}`; } catch { /* preserve summary */ }
        }
        throw new Error(`Refusing cutover for ${domain}: backfill quarantined ${completed.quarantined} record(s).${detail}`);
      }
      if (!completed.parityOk) throw new Error(`Refusing cutover for ${domain}: parity has ${completed.mismatches} mismatch(es) and ${completed.parityQuarantined} quarantined record(s).`);
      if (targetPhase === "relational_primary" && domain === "conversation") {
        const activeRelationalLeases = countRow(database, "SELECT count(*) AS count FROM conversation_turn_leases WHERE status = 'active'");
        if (activeRelationalLeases > 0) {
          throw new Error(`CONVERSATION_TURN_LEASE_CUTOVER_BLOCKED_RELATIONAL_ACTIVE: ${activeRelationalLeases} active relational lease(s) remain after reconciliation.`);
        }
      }
      const adapter = adapterResult(domain, database, options.runtimeCapabilities);
      const phase: RelationalCutoverPhase = targetPhase === "relational_primary" ? "relational_primary" : "shadow";
      if (targetPhase === "relational_primary") ensurePrimaryCapability(domain, database, options.runtimeCapabilities);
      if (!dryRun) {
        assertStorageHealthy(database);
        setDomainCutover(database, { domain, phase, watermark: sourceWatermark(database), updatedBy: options.updatedBy, now });
      }
      results.push({ domain, source: "sqlite-kv", phase: dryRun ? "json_primary" : phase, backfill: { sourceCount: completed.sourceCount, quarantined: completed.quarantined }, parity: { ok: completed.parityOk, mismatches: completed.mismatches, quarantined: completed.parityQuarantined }, runtimeAdapter: adapter });
    }
    const health = assertStorageHealthy(database);
    return { databasePath: database.path, dryRun, schemasApplied: !dryRun, health, domains: results };
  } finally {
    database.close();
  }
}

export function getRelationalCutoverStatus(databasePath: string): RelationalCutoverStatus {
  const database = openRelationalDatabase(databasePath, { readonlyPath: true });
  try {
    const source = hasTable(database, "json_records") && hasTable(database, "logical_dirs") ? "sqlite-kv" : "unavailable";
    const schemaMigrations = hasTable(database, "schema_migrations") ? database.prepare("SELECT migration_id, checksum FROM schema_migrations ORDER BY migration_id").all().map((value) => {
      const row = asRecord(value) || {}; return { id: String(row.migration_id), checksum: String(row.checksum) };
    }) : [];
    const domains = hasTable(database, "domain_cutovers") ? database.prepare("SELECT domain, phase, primary_source, watermark, updated_at, updated_by FROM domain_cutovers ORDER BY domain").all().map((value) => {
      const row = asRecord(value) || {};
      return { domain: String(row.domain), phase: String(row.phase) as RelationalCutoverPhase, primarySource: String(row.primary_source) as "json_records" | "relational", watermark: row.watermark === null ? null : String(row.watermark), updatedAt: String(row.updated_at), updatedBy: String(row.updated_by) };
    }) : [];
    return { databasePath: database.path, source, schemaMigrations, domains };
  } finally { database.close(); }
}

function assertRollbackParity(database: RelationalDatabase, source: JsonStorageBackend, dataDir: string, domains: readonly RelationalCutoverDomain[]): void {
  const failures: string[] = [];
  const add = (domain: RelationalCutoverDomain, mismatches: number, quarantined: number, detail?: string) => {
    if (mismatches || quarantined) failures.push(`${domain}: mismatches=${mismatches}, quarantined=${quarantined}${detail ? `, ${detail}` : ""}`);
  };
  for (const domain of domains) {
    if (domain === "conversation") {
      const parity = checkConversationDomainParity(database.database);
      const activeLeases = countRow(database, "SELECT count(*) AS count FROM conversation_turn_leases WHERE status='active'");
      add(domain, parity.mismatches.length + (activeLeases ? 1 : 0), 0, activeLeases ? `${activeLeases} active relational turn lease(s)` : undefined);
    } else if (domain === "memory") {
      const parity = checkMemoryDomainParity(database.database);
      add(domain, parity.mismatches.length, parity.ok ? 0 : 1);
    } else if (domain === "workflow-runtime") {
      const runtime = readWorkflowRuntimeJsonSource(source, { filesystemDagLeaseDirectory: path.join(dataDir, "agent-dag-leases") });
      const runtimeParity = checkWorkflowRuntimeJsonParity(database.database as unknown as WorkflowSqlDatabase, runtime);
      const legacy = readWorkflowLegacyJsonSource(source, { dataDir });
      const legacyParity = checkWorkflowLegacyJsonParity({ database: database.database as unknown as WorkflowSqlDatabase, source: legacy });
      const events = readWorkflowRunEventsJsonSource(source);
      const eventParity = parityWorkflowRunEvents({ database: database.database as unknown as WorkflowSqlDatabase, source: events });
      add(domain, runtimeParity.mismatches.length + legacyParity.mismatches.length + eventParity.mismatches.length, runtimeParity.quarantined.length + legacyParity.quarantined.length + eventParity.quarantined.length);
    } else if (domain === "artifact-governance") {
      const parity = checkArtifactGovernanceParity(database.database as unknown as ArtifactGovernanceDatabase, readArtifactGovernanceJsonSource(source), { materializeOrphanSchedules: true, allowHistoricalAuditForks: true });
      add(domain, parity.mismatches.length, parity.quarantined.length);
    } else {
      const records = collectRegistryBackfillItems({ reader: source, directories: registryDirectories() });
      const parity = compareRegistryParity(database, records);
      add(domain, parity.mismatches.length, parity.quarantined);
    }
  }
  if (failures.length) throw new Error(`RELATIONAL_ROLLBACK_PARITY_FAILED: ${failures.join("; ")}`);
}

/** Explicit, auditable return to the existing JSON/KV authority. */
export function rollbackRelationalCutoverToJson(input: { readonly databasePath: string; readonly domains: readonly RelationalCutoverDomain[]; readonly updatedBy: string; readonly now?: () => Date }): void {
  const database = openRelationalDatabase(input.databasePath);
  const now = input.now || (() => new Date());
  try {
    requireSqliteKvSource(database);
    const domains = normalizeDomains(input.domains);
    const dataDir = resolvedDataDir(input.databasePath);
    const pathDomainsRequested = domains.some((domain) => ["workflow-runtime", "registry", "artifact-governance"].includes(domain));
    if (pathDomainsRequested && path.resolve(dataDir) !== path.resolve(DATA_DIR)) {
      throw new Error("Path-oriented relational rollback parity requires dataDir to match the running control-plane DATA_DIR.");
    }
    // Keep the lease preflight, relational snapshot, compatibility rebuild,
    // parity check, and authority flip under one SQLite writer lock. A new
    // relational lease cannot appear between these steps.
    database.transaction(() => {
      if (domains.includes("conversation") && countRow(database, "SELECT count(*) AS count FROM conversation_turn_leases WHERE status='active'") > 0) {
        throw new Error("RELATIONAL_ROLLBACK_PARITY_FAILED: conversation: active relational turn lease(s)");
      }
      // A relational-primary domain may have accepted writes after its last
      // compatibility mirror update. Reconstruct that mirror from the current
      // authority before testing rollback parity; never certify an old snapshot.
      if (domains.includes("conversation")) exportConversationCompatibilityProjection(database, dataDir);
      const source = new SqliteKvSource(database, dataDir);
      assertRollbackParity(database, source, dataDir, domains);
      for (const domain of domains) {
        const digest = sourceDigest(database);
        recordOperation(database, { domain, operation: "rollback", sourceCount: countRow(database, "SELECT count(*) AS count FROM json_records"), sourceDigest: digest, now }, () => {
          setDomainCutover(database, { domain, phase: "json_primary", watermark: sourceWatermark(database), updatedBy: input.updatedBy, now });
        });
      }
    });
    assertStorageHealthy(database);
  } finally { database.close(); }
}
