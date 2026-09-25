import path from "node:path";
import { createHash } from "node:crypto";
import { COMPATIBILITY_TELEMETRY_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { readPrimaryOpaque, writePrimaryCompatibilityTelemetry } from "./relational/artifact-governance/extended-primary-store.js";
import { ensureDir, nowIso, writeJsonAtomic } from "./utils.js";

const OBSERVATION_WINDOW_DAYS = 30;
const MAX_RECENT_EVENTS = 250;
const DEDUPE_WINDOW_MS = 60_000;
const recentReadKeys = new Map<string, number>();

export type LegacyCompatibilityKind =
  | "workflow_agent_profile"
  | "workflow_openclaw_agent_id"
  | "run_plan_agent_profile"
  | "run_plan_openclaw_agent_id"
  | "execution_ref_openclaw_id"
  | "upgrade_legacy_dag_proposal"
  | "run_route_legacy_fallback"
  | "legacy_tool_alias_read";

export const LEGACY_COMPATIBILITY_KINDS = Object.freeze([
  "workflow_agent_profile",
  "workflow_openclaw_agent_id",
  "run_plan_agent_profile",
  "run_plan_openclaw_agent_id",
  "execution_ref_openclaw_id",
  "upgrade_legacy_dag_proposal",
  "run_route_legacy_fallback",
  "legacy_tool_alias_read",
] as const satisfies readonly LegacyCompatibilityKind[]);

export interface LegacyCompatibilityInventoryItem {
  kind: LegacyCompatibilityKind;
  owner: string;
  read_surfaces: readonly string[];
  removal_target: string;
  removal_target_version: string;
  status: "observe" | "ready_to_remove" | "retired";
}

// Keep the removal contract explicit and reviewable. New fallback reads must
// add an inventory item before they can be accepted by the deletion gate.
export const LEGACY_COMPATIBILITY_INVENTORY: readonly LegacyCompatibilityInventoryItem[] = Object.freeze([
  { kind: "workflow_agent_profile", owner: "template-store", read_surfaces: ["workflow nodes", "template.agent_profile_bindings"], removal_target: "canonical-v2", removal_target_version: "0.3.0", status: "observe" },
  { kind: "workflow_openclaw_agent_id", owner: "template-store", read_surfaces: ["workflow nodes"], removal_target: "canonical-v2", removal_target_version: "0.2.0", status: "retired" },
  { kind: "run_plan_agent_profile", owner: "run-plan-store", read_surfaces: ["compiled nodes"], removal_target: "canonical-v2", removal_target_version: "0.3.0", status: "observe" },
  { kind: "run_plan_openclaw_agent_id", owner: "run-plan-store", read_surfaces: ["compiled nodes"], removal_target: "canonical-v2", removal_target_version: "0.2.0", status: "retired" },
  { kind: "execution_ref_openclaw_id", owner: "execution-ref", read_surfaces: ["runtime execution references"], removal_target: "canonical-v2", removal_target_version: "0.2.0", status: "retired" },
  { kind: "upgrade_legacy_dag_proposal", owner: "orchestration-protocol", read_surfaces: ["proposal read/confirm"], removal_target: "canonical-v2", removal_target_version: "0.3.0", status: "observe" },
  { kind: "run_route_legacy_fallback", owner: "run-route-store", read_surfaces: ["runtime/evaluation projections"], removal_target: "canonical-v2", removal_target_version: "0.3.0", status: "observe" },
  { kind: "legacy_tool_alias_read", owner: "agent-runtime-store/orchestration-protocol", read_surfaces: ["agent tool policy normalization", "orchestration DAG tool normalization"], removal_target: "canonical-v2", removal_target_version: "0.3.0", status: "observe" },
]);

export interface LegacyCompatibilityInventoryValidation {
  valid: boolean;
  errors: string[];
}

export function validateLegacyCompatibilityInventory(
  inventory: readonly LegacyCompatibilityInventoryItem[] = LEGACY_COMPATIBILITY_INVENTORY,
): LegacyCompatibilityInventoryValidation {
  const errors: string[] = [];
  const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
  const expectedKinds = new Set<string>(LEGACY_COMPATIBILITY_KINDS);
  const seenKinds = new Set<string>();
  for (const item of inventory) {
    if (!item || typeof item !== "object") {
      errors.push("inventory item must be an object");
      continue;
    }
    if (seenKinds.has(item.kind)) errors.push(`duplicate kind: ${item.kind}`);
    seenKinds.add(item.kind);
    if (!expectedKinds.has(item.kind)) errors.push(`unknown kind: ${item.kind}`);
    if (!nonEmptyString(item.owner)) errors.push(`${item.kind}: owner is required`);
    if (!Array.isArray(item.read_surfaces) || item.read_surfaces.length === 0 || item.read_surfaces.some((surface) => !nonEmptyString(surface))) {
      errors.push(`${item.kind}: read_surfaces must contain a non-empty value`);
    }
    if (!nonEmptyString(item.removal_target)) errors.push(`${item.kind}: removal_target is required`);
    if (!nonEmptyString(item.removal_target_version)) errors.push(`${item.kind}: removal_target_version is required`);
    if (item.status !== "observe" && item.status !== "ready_to_remove" && item.status !== "retired") {
      errors.push(`${item.kind}: status is invalid`);
    }
  }
  for (const kind of LEGACY_COMPATIBILITY_KINDS) {
    if (!seenKinds.has(kind)) errors.push(`missing kind: ${kind}`);
  }
  return { valid: errors.length === 0, errors };
}

interface CompatibilityEvent {
  at: string;
  kind: LegacyCompatibilityKind;
  resource_id: string | null;
  field: string;
}

interface CompatibilityTelemetryRecord {
  schema_version: 1 | 2;
  workspace_id: string;
  first_observed_at: string | null;
  last_observed_at: string | null;
  fallback_reads: number;
  events: CompatibilityEvent[];
  backup_restore_rehearsal_at: string | null;
  backup_restore_rehearsal_evidence_ref?: string | null;
  // Historical counters are preserved for audit. The removal gate only
  // evaluates reads observed after the explicit AgentDag-only cutover.
  agent_dag_only_observation_started_at: string | null;
  agent_dag_only_observation_last_read_at: string | null;
  agent_dag_only_observation_reads: number;
}

function telemetryPath(workspaceId: string): string {
  return path.join(COMPATIBILITY_TELEMETRY_DIR, `${encodeURIComponent(workspaceId || "default")}.json`);
}

function emptyTelemetry(workspaceId: string): CompatibilityTelemetryRecord {
  return {
    schema_version: 2,
    workspace_id: workspaceId || "default",
    first_observed_at: null,
    last_observed_at: null,
    fallback_reads: 0,
    events: [],
    backup_restore_rehearsal_at: null,
    agent_dag_only_observation_started_at: null,
    agent_dag_only_observation_last_read_at: null,
    agent_dag_only_observation_reads: 0,
  };
}

function readTelemetry(workspaceId: string): CompatibilityTelemetryRecord {
  const relational = readPrimaryOpaque<CompatibilityTelemetryRecord>("relational_compatibility_telemetry", workspaceId || "default");
  if (relational !== undefined) return relational || emptyTelemetry(workspaceId);
  const storage = getJsonStorageBackend();
  const target = telemetryPath(workspaceId);
  if (!storage.exists(target)) return emptyTelemetry(workspaceId);
  const record = storage.readJson<Partial<CompatibilityTelemetryRecord>>(target);
  return {
    ...emptyTelemetry(workspaceId),
    ...record,
    schema_version: 2,
    workspace_id: workspaceId || "default",
    events: Array.isArray(record.events) ? record.events.slice(-MAX_RECENT_EVENTS) : [],
  };
}

function saveTelemetry(record: CompatibilityTelemetryRecord): CompatibilityTelemetryRecord {
  writePrimaryCompatibilityTelemetry(record as unknown as Record<string, unknown>);
  ensureDir(COMPATIBILITY_TELEMETRY_DIR);
  writeJsonAtomic(telemetryPath(record.workspace_id), record);
  return record;
}

export interface LegacyCompatibilityReadInput {
  workspaceId?: string | null;
  kind: LegacyCompatibilityKind;
  resourceId?: string | null;
  field: string;
  at?: string;
}

// Migration proof does not need every refresh to create a filesystem write.
export function recordLegacyCompatibilityReads(inputs: LegacyCompatibilityReadInput[]): void {
  if (!inputs.length) return;
  const grouped = new Map<string, LegacyCompatibilityReadInput[]>();
  for (const input of inputs) {
    if (!LEGACY_COMPATIBILITY_KINDS.includes(input.kind)) {
      throw new Error(`Unknown legacy compatibility kind: ${String(input.kind)}`);
    }
    const workspaceId = input.workspaceId || "default";
    const values = grouped.get(workspaceId) || [];
    values.push(input);
    grouped.set(workspaceId, values);
  }
  for (const [workspaceId, workspaceInputs] of grouped) {
    const target = telemetryPath(workspaceId);
    const nowMs = Date.now();
    const accepted = workspaceInputs.filter((input) => {
      const dedupeKey = `${target}:${input.kind}:${input.resourceId || ""}:${input.field}`;
      const previous = recentReadKeys.get(dedupeKey) || 0;
      if (nowMs - previous < DEDUPE_WINDOW_MS) return false;
      recentReadKeys.set(dedupeKey, nowMs);
      return true;
    });
    if (!accepted.length) continue;
    const current = readTelemetry(workspaceId);
    const events = accepted.map((input) => {
      const at = input.at || nowIso();
      return {
        at,
        kind: input.kind,
        resource_id: input.resourceId || null,
        field: input.field,
      };
    });
    const observationStart = current.agent_dag_only_observation_started_at
      ? new Date(current.agent_dag_only_observation_started_at)
      : null;
    const observedAfterCutover = observationStart && Number.isFinite(observationStart.getTime())
      ? events.filter((event) => new Date(event.at).getTime() >= observationStart.getTime())
      : [];
    saveTelemetry({
      ...current,
      first_observed_at: current.first_observed_at || events[0]?.at || null,
      last_observed_at: events.at(-1)?.at || current.last_observed_at,
      fallback_reads: current.fallback_reads + events.length,
      events: [...current.events, ...events].slice(-MAX_RECENT_EVENTS),
      agent_dag_only_observation_last_read_at: observedAfterCutover.at(-1)?.at || current.agent_dag_only_observation_last_read_at,
      agent_dag_only_observation_reads: current.agent_dag_only_observation_reads + observedAfterCutover.length,
    });
  }
}

export function recordLegacyCompatibilityRead(input: LegacyCompatibilityReadInput): void {
  recordLegacyCompatibilityReads([input]);
}

export function markLegacyCompatibilityBackupRestoreRehearsal(workspaceId = "default", at = nowIso(), evidenceRef?: string) {
  const current = readTelemetry(workspaceId);
  return saveTelemetry({ ...current, backup_restore_rehearsal_at: at, backup_restore_rehearsal_evidence_ref: evidenceRef?.trim() || null });
}

/** Stable binding used by a release record to prove the observed telemetry snapshot. */
export function legacyCompatibilityTelemetryDigest(workspaceId = "default", now = new Date()): string {
  const telemetry = getLegacyCompatibilityTelemetry(workspaceId, now);
  return createHash("sha256").update(JSON.stringify({
    workspace_id: telemetry.workspace_id,
    observation_started_at: telemetry.agent_dag_only_observation_started_at,
    observation_reads: telemetry.agent_dag_only_observation_reads,
    observation_days: telemetry.agent_dag_only_observation_days_elapsed,
    backup_restore_rehearsal_at: telemetry.backup_restore_rehearsal_at,
    backup_restore_rehearsal_evidence_ref: telemetry.backup_restore_rehearsal_evidence_ref || null,
  })).digest("hex");
}

// The cutover is an explicit, idempotent operation. It starts a fresh
// zero-read window without rewriting the durable pre-cutover audit history.
export function startLegacyCompatibilityObservation(workspaceId = "default", at = nowIso()) {
  const current = readTelemetry(workspaceId);
  if (current.agent_dag_only_observation_started_at) return current;
  return saveTelemetry({
    ...current,
    schema_version: 2,
    agent_dag_only_observation_started_at: at,
    agent_dag_only_observation_last_read_at: null,
    agent_dag_only_observation_reads: 0,
  });
}

export function getLegacyCompatibilityTelemetry(workspaceId = "default", now = new Date()) {
  const telemetry = readTelemetry(workspaceId);
  const inventoryValidation = validateLegacyCompatibilityInventory();
  const knownKinds = new Set<string>(LEGACY_COMPATIBILITY_KINDS);
  const unknownEventKinds = [...new Set(telemetry.events
    .map((event) => String(event.kind))
    .filter((kind) => !knownKinds.has(kind)))];
  const lastReadAt = telemetry.last_observed_at ? new Date(telemetry.last_observed_at) : null;
  const daysSinceLastRead = lastReadAt && Number.isFinite(lastReadAt.getTime())
    ? Math.max(0, Math.floor((now.getTime() - lastReadAt.getTime()) / 86_400_000))
    : null;
  const observationStart = telemetry.agent_dag_only_observation_started_at
    ? new Date(telemetry.agent_dag_only_observation_started_at)
    : null;
  const observationDaysElapsed = observationStart && Number.isFinite(observationStart.getTime())
    ? Math.max(0, Math.floor((now.getTime() - observationStart.getTime()) / 86_400_000))
    : null;
  const observationWindowSatisfied = observationDaysElapsed !== null &&
    observationDaysElapsed >= OBSERVATION_WINDOW_DAYS &&
    telemetry.agent_dag_only_observation_reads === 0;
  const removalGate = {
    inventory_complete: inventoryValidation.valid && unknownEventKinds.length === 0,
    zero_reads_after_cutover: observationWindowSatisfied,
    backup_restore_rehearsed: Boolean(telemetry.backup_restore_rehearsal_at && telemetry.backup_restore_rehearsal_evidence_ref),
      removal_targets: LEGACY_COMPATIBILITY_INVENTORY.map((item) => ({
      kind: item.kind,
      owner: item.owner,
      target: item.removal_target,
      status: item.status,
      })),
      inventory_errors: inventoryValidation.errors,
      unknown_event_kinds: unknownEventKinds,
  };
  return {
    ...telemetry,
    observation_window_days: OBSERVATION_WINDOW_DAYS,
    days_since_last_read: daysSinceLastRead,
    observation_window_satisfied: observationWindowSatisfied,
    agent_dag_only_observation_days_elapsed: observationDaysElapsed,
    agent_dag_only_observation_read_count: telemetry.agent_dag_only_observation_reads,
    recent_events: telemetry.events.slice(-20),
    compatibility_inventory: LEGACY_COMPATIBILITY_INVENTORY,
    removal_gate: {
      ...removalGate,
      ready: Object.values(removalGate).filter((value) => typeof value === "boolean").every(Boolean),
    },
  };
}
