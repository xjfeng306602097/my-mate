import type { RelationalDatabase } from "./db/sqlite-database.js";

export type PersistenceDomain = "conversation" | "workflow-runtime" | "registry" | "memory" | "artifact-governance";
export type PersistenceClassification = "relational_primary" | "relational_mirror" | "derived_rebuildable" | "blob_filesystem" | "intentionally_legacy_blocked";

export interface PersistenceRootRegistration {
  readonly root: string;
  readonly domains: readonly PersistenceDomain[];
  readonly classification: PersistenceClassification;
  readonly evidence: string;
}

export interface PersistenceRootObservation extends PersistenceRootRegistration {
  readonly record_count: number;
}

export interface PersistenceCoverageReport {
  readonly observed_roots: readonly PersistenceRootObservation[];
  readonly unclassified_roots: readonly string[];
  readonly blocked_roots: readonly PersistenceRootObservation[];
  readonly eligible: boolean;
}

/**
 * Every top-level SQLite-KV root is named here.  This is deliberately a
 * registry rather than a best-effort scan: a newly introduced JSON root must
 * be added with an explicit owner and lifecycle classification before a
 * five-domain relational-primary cutover can pass.
 */
export const PERSISTENCE_ROOT_REGISTRY: readonly PersistenceRootRegistration[] = [
  // SQLite's own migration/transaction metadata is stored under this root
  // when the compatibility KV backend mirrors internal state. It is not a
  // business domain and must never make a relational cutover look incomplete.
  { root: "_storage", domains: [], classification: "derived_rebuildable", evidence: "Internal SQLite migration, transaction and maintenance metadata; rebuilt or verified by the storage lifecycle." },
  // Conversation
  ...["sessions", "session-messages", "conversation-actions", "conversation-events", "conversation-turn-leases", "session-attachments", "session-interventions", "task-checkpoints", "task-workspaces", "session-bulk-operations", "conversation-coding-workspaces", "workspace-services"].map((root) => ({ root, domains: ["conversation"] as const, classification: "relational_mirror" as const, evidence: "Conversation relational primary store and append-only extension migrations." })),
  // Workflow/runtime
  ...["agent-dags", "agent-dag-events", "agent-dag-gates", "agent-dag-leases", "agent-dag-evidence", "agent-runs", "agent-run-events", "agent-tasks", "agent-messages", "agent-results", "node-runs", "runtime-jobs", "runtime-workers", "worker-leases", "worker-evidence", "runtime-event-cursors", "runtime-human-gates"].map((root) => ({ root, domains: ["workflow-runtime"] as const, classification: "relational_mirror" as const, evidence: "Workflow/runtime relational schema, primary store and lossless extension migration." })),
  ...["agent-dag-state-edits", "node-handoffs", "dag-patches", "run-plan-initial", "run-initialization"].map((root) => ({ root, domains: ["workflow-runtime"] as const, classification: "relational_mirror" as const, evidence: "workflow:0015 additive relational envelope with primary adapter and JSON compatibility mirror." })),
  { root: "workflow-authority-claims", domains: ["workflow-runtime"] as const, classification: "relational_mirror" as const, evidence: "Workflow authority claim table with file compatibility mirror; fencing state is retained for scheduler recovery." },
  { root: "runtime-worker-spool", domains: ["workflow-runtime"] as const, classification: "relational_mirror" as const, evidence: "Runtime Worker delivery spool and quarantine state; records are bounded and pruned after acknowledgement." },
  { root: "agent-teams", domains: ["workflow-runtime", "registry"] as const, classification: "relational_mirror" as const, evidence: "Registry relational agent-team primary adapter; workflow root remains a compatibility mirror." },
  ...["dag-proposals", "run-plans", "run-routes"].map((root) => ({ root, domains: ["workflow-runtime"] as const, classification: "relational_mirror" as const, evidence: "workflow:0015 additive relational envelope with primary adapter and JSON compatibility mirror." })),
  // Registry / identity / provider / skill platform
  ...["workspaces", "workspace-members", "local-projects", "workspace-bindings", "provider-connections", "provider-definitions", "provider-secrets", "model-deployments", "agent-definitions", "agent-versions", "agent-binding-snapshots", "skills", "skill-platform", "skill-invocations"].map((root) => ({ root, domains: ["registry"] as const, classification: "relational_mirror" as const, evidence: "Registry relational primary store and encrypted secret envelope migration." })),
  ...["templates", "orchestrator-profiles", "agent-profiles", "agent-teams", "mcp-servers", "mcp-secrets"].map((root) => ({ root, domains: ["registry"] as const, classification: "relational_mirror" as const, evidence: "Registry extension registry:0014 stores normalized identity/status columns and a transactionally maintained compatibility payload mirror; encrypted MCP secrets remain ciphertext-only." })),
  // Memory canonical state.  Indexes and encrypted backups are explicit
  // non-business-data boundaries and may remain file based.
  ...["memories", "memory-candidates", "memory-snapshots", "memory-settings", "memory-observability", "memory-reviews", "memory-maintenance", "memory-turn-contexts", "memory-overlays", "memory-feedback", "memory-tier-state", "memory-onboarding", "memory-operations", "memory-collections", "memory-shares", "memory-conflicts", "memory-external-sources", "memory-external-bindings", "memory-sync-runs", "memory-lifecycle-events"].map((root) => ({ root, domains: ["memory"] as const, classification: "relational_mirror" as const, evidence: "Memory relational primary store and memory:0011 state extension." })),
  // Artifact/governance, evaluation and supervision
  ...["artifacts", "approvals", "human-inputs", "audit-events", "browser-previews", "user-schedules", "user-schedule-runs", "notifications", "runtime-workspace-change-sets", "evaluations", "evaluation-snapshots", "scorecards", "replays", "replay-plans", "execution-replays", "runtime-compensations", "governance-policies", "governance-changes", "mission-materializer-events", "mission-materializer-checkpoints", "mission-materializer-projections", "supervision-alerts", "autopilot-controllers", "compatibility-telemetry"].map((root) => ({ root, domains: ["artifact-governance"] as const, classification: "relational_mirror" as const, evidence: "Artifact/Governance relational store and artifact:0013 extension." })),
  // Orchestration facts are canonical relational facts with a retained JSON
  // compatibility mirror. They are backfilled by artifact:0013.
  ...["mission-spec-revisions", "mission-deltas", "interview-decisions", "mission-interviews", "execution-shape-decisions", "agent-capability-plans"].map((root) => ({ root, domains: ["artifact-governance"] as const, classification: "relational_mirror" as const, evidence: "relational_orchestration_facts backfill and primary adapter; JSON remains a compatibility mirror." })),
  { root: "runtime-workspaces", domains: [], classification: "blob_filesystem", evidence: "Sandbox/workspace files are opaque artifacts; Change Set metadata is relational." },
  { root: "runtime-workspace-file-projections", domains: [], classification: "derived_rebuildable", evidence: "File projection is rebuilt from relational Change Sets." },
  // Derived projections and opaque payloads are intentionally not business
  // roots; they are safe to rebuild or retain outside relational tables.
  ...["observability-run-index", "observability-dirty", "diagnostics", "_indexes", "memory-backups", "memory-secrets", "skill-packages", "runtime-secret-envs"].map((root) => ({ root, domains: [] as const, classification: (root === "skill-packages" || root === "memory-backups" || root === "memory-secrets" || root === "runtime-secret-envs" ? "blob_filesystem" : "derived_rebuildable") as PersistenceClassification, evidence: root === "skill-packages" || root === "memory-backups" || root === "memory-secrets" || root === "runtime-secret-envs" ? "Opaque executable/encrypted payload boundary; relational metadata stores the index." : "Derived projection with canonical rebuild source." })),
  { root: "skill-host", domains: [], classification: "derived_rebuildable", evidence: "Process-level Skill Host enablement/index state; canonical package, profile, lockfile and invocation records are tracked separately." },
  // Historical RunPlan stores remain blocked until their adapters are added;
  // naming them prevents an accidental clean-looking partial migration.
  ...["runs", "events"].map((root) => ({ root, domains: ["workflow-runtime"] as const, classification: "relational_mirror" as const, evidence: "workflow:0016 lossless relational envelope with relational-primary adapter and retained JSON compatibility mirror." })),
];

const REGISTRY_BY_ROOT = new Map(PERSISTENCE_ROOT_REGISTRY.map((entry) => [entry.root, entry]));

function topLevelRoot(value: string): string {
  const slash = value.indexOf("/");
  return slash < 0 ? value : value.slice(0, slash);
}

function count(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  const raw = (value as { count?: unknown }).count;
  return Math.max(0, Number(raw || 0));
}

export function inspectPersistenceCoverage(database: RelationalDatabase): PersistenceCoverageReport {
  const rows = database.prepare("SELECT CASE WHEN instr(path,char(47))=0 THEN path ELSE substr(path,1,instr(path,char(47))-1) END AS root, count(*) AS count FROM json_records GROUP BY root ORDER BY root").all();
  const observed: PersistenceRootObservation[] = [];
  const unclassified: string[] = [];
  for (const raw of rows) {
    const row = raw as { root?: unknown; count?: unknown };
    const root = typeof row.root === "string" ? topLevelRoot(row.root) : "";
    if (!root) continue;
    const registration = REGISTRY_BY_ROOT.get(root);
    if (!registration) { unclassified.push(root); continue; }
    observed.push({ ...registration, record_count: count(row) });
  }
  const blocked = observed.filter((entry) => entry.classification === "intentionally_legacy_blocked");
  return { observed_roots: observed, unclassified_roots: [...new Set(unclassified)].sort(), blocked_roots: blocked, eligible: unclassified.length === 0 && blocked.length === 0 };
}

export function assertPrimaryPersistenceCoverage(database: RelationalDatabase, domains: readonly PersistenceDomain[]): PersistenceCoverageReport {
  const report = inspectPersistenceCoverage(database);
  const selected = new Set(domains);
  const relevantBlocked = report.blocked_roots.filter((entry) => entry.domains.some((domain) => selected.has(domain)));
  if (selected.size === 5 && report.unclassified_roots.length) {
    throw new Error(`RELATIONAL_PRIMARY_COVERAGE_UNCLASSIFIED: ${report.unclassified_roots.join(", ")}`);
  }
  if (relevantBlocked.length) {
    throw new Error(`RELATIONAL_PRIMARY_COVERAGE_BLOCKED: ${relevantBlocked.map((entry) => `${entry.root}(${entry.record_count})`).join(", ")}`);
  }
  return { ...report, blocked_roots: relevantBlocked, eligible: report.unclassified_roots.length === 0 && relevantBlocked.length === 0 };
}
