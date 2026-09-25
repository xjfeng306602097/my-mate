import {
  getLegacyCompatibilityTelemetry,
  legacyCompatibilityTelemetryDigest,
  type LegacyCompatibilityKind,
} from "./legacy-compatibility-telemetry.js";

export interface LegacyCompatibilityGateEvidence {
  /** Explicit release-owner evidence that no new legacy records can be written. */
  legacy_writes_frozen?: boolean;
  /** Explicit production evidence; local smoke runs must not set this. */
  production_observation_evidence_ref?: string | null;
  /** Must bind the evidence record to this exact telemetry snapshot. */
  production_observation_telemetry_digest?: string | null;
}

export interface LegacyCompatibilityRemovalGate {
  ready: boolean;
  status: "blocked" | "ready";
  checks: {
    inventory_complete: boolean;
    legacy_writes_frozen: boolean;
    zero_reads_after_cutover: boolean;
    backup_restore_ready: boolean;
    production_observation_complete: boolean;
  };
  zero_read_observation: {
    started_at: string | null;
    days_elapsed: number | null;
    reads_after_cutover: number;
    window_days: number;
    satisfied: boolean;
  };
  backup_readiness: {
    rehearsal_at: string | null;
    ready: boolean;
  };
  production_observation: {
    complete: boolean;
    evidence_ref: string | null;
  };
  blocked_reasons: string[];
  inventory_errors: string[];
  unknown_event_kinds: string[];
  removal_targets: Array<{
    kind: LegacyCompatibilityKind;
    owner: string;
    target: string;
    status: string;
  }>;
}

export function evaluateLegacyCompatibilityRemovalGate(
  workspaceId = "default",
  now = new Date(),
  evidence: LegacyCompatibilityGateEvidence = {},
): LegacyCompatibilityRemovalGate {
  const telemetry = getLegacyCompatibilityTelemetry(workspaceId, now);
  const checks = {
    inventory_complete: telemetry.removal_gate.inventory_complete,
    legacy_writes_frozen: evidence.legacy_writes_frozen === true,
    zero_reads_after_cutover: telemetry.removal_gate.zero_reads_after_cutover,
    backup_restore_ready: telemetry.removal_gate.backup_restore_rehearsed,
    production_observation_complete: typeof evidence.production_observation_evidence_ref === "string" &&
      evidence.production_observation_evidence_ref.trim().length > 0 &&
      evidence.production_observation_telemetry_digest === legacyCompatibilityTelemetryDigest(workspaceId, now),
  };
  const blockedReasons: string[] = [];
  if (!checks.inventory_complete) blockedReasons.push("compatibility inventory is incomplete");
  if (!checks.legacy_writes_frozen) blockedReasons.push("legacy writes are not explicitly frozen");
  if (!checks.zero_reads_after_cutover) blockedReasons.push("30-day zero-read observation is not satisfied");
  if (!checks.backup_restore_ready) blockedReasons.push("backup/restore rehearsal is not recorded");
  if (!checks.production_observation_complete) blockedReasons.push("production observation evidence is incomplete");
  const ready = Object.values(checks).every(Boolean);
  return {
    ready,
    status: ready ? "ready" : "blocked",
    checks,
    zero_read_observation: {
      started_at: telemetry.agent_dag_only_observation_started_at,
      days_elapsed: telemetry.agent_dag_only_observation_days_elapsed,
      reads_after_cutover: telemetry.agent_dag_only_observation_read_count,
      window_days: telemetry.observation_window_days,
      satisfied: checks.zero_reads_after_cutover,
    },
    backup_readiness: {
      rehearsal_at: telemetry.backup_restore_rehearsal_at,
      ready: checks.backup_restore_ready,
    },
    production_observation: {
      complete: checks.production_observation_complete,
      evidence_ref: evidence.production_observation_evidence_ref || null,
    },
    blocked_reasons: blockedReasons,
    inventory_errors: telemetry.removal_gate.inventory_errors,
    unknown_event_kinds: telemetry.removal_gate.unknown_event_kinds,
    removal_targets: telemetry.removal_gate.removal_targets,
  };
}
