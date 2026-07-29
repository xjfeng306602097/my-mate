import path from "node:path";
import { COMPATIBILITY_TELEMETRY_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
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
  | "execution_ref_openclaw_id";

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

export function markLegacyCompatibilityBackupRestoreRehearsal(workspaceId = "default", at = nowIso()) {
  const current = readTelemetry(workspaceId);
  return saveTelemetry({ ...current, backup_restore_rehearsal_at: at });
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
  return {
    ...telemetry,
    observation_window_days: OBSERVATION_WINDOW_DAYS,
    days_since_last_read: daysSinceLastRead,
    observation_window_satisfied: observationWindowSatisfied,
    agent_dag_only_observation_days_elapsed: observationDaysElapsed,
    agent_dag_only_observation_read_count: telemetry.agent_dag_only_observation_reads,
    recent_events: telemetry.events.slice(-20),
  };
}
