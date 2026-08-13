import type { LongTaskRuntimeState, TaskCheckpointRecord } from "./types.js";

type BudgetCheckpoint = Pick<TaskCheckpointRecord, "checkpoint_id" | "status" | "long_task_runtime">;

interface BudgetClockAnchor {
  baselineMs: number;
  observedAtNs: bigint;
}

const anchors = new Map<string, BudgetClockAnchor>();

/**
 * Return active execution time for a checkpoint. Waiting, resumable, and
 * terminal checkpoints expose their persisted (frozen) value and never start
 * a process-local clock.
 */
export function activeLongTaskElapsedMs(
  checkpoint: BudgetCheckpoint,
  nowNs = process.hrtime.bigint(),
): number {
  const persistedMs = Math.max(0, checkpoint.long_task_runtime?.elapsed_ms || 0);
  if (checkpoint.status !== "in_progress") {
    anchors.delete(checkpoint.checkpoint_id);
    return persistedMs;
  }
  const current = anchors.get(checkpoint.checkpoint_id);
  if (!current) {
    anchors.set(checkpoint.checkpoint_id, { baselineMs: persistedMs, observedAtNs: nowNs });
    return persistedMs;
  }
  const observedMs = current.baselineMs + Number(nowNs - current.observedAtNs) / 1_000_000;
  if (persistedMs > observedMs) {
    anchors.set(checkpoint.checkpoint_id, { baselineMs: persistedMs, observedAtNs: nowNs });
    return persistedMs;
  }
  return Math.max(0, Math.floor(observedMs));
}

/** Freeze the current attempt's active wall time before leaving in_progress. */
export function pauseLongTaskRuntimeBudget(
  checkpoint: BudgetCheckpoint,
  nowNs = process.hrtime.bigint(),
): LongTaskRuntimeState {
  const elapsedMs = activeLongTaskElapsedMs(checkpoint, nowNs);
  anchors.delete(checkpoint.checkpoint_id);
  return {
    ...checkpoint.long_task_runtime,
    elapsed_ms: elapsedMs,
    updated_at: new Date().toISOString(),
  };
}

export function resetLongTaskBudgetClocksForTest(): void {
  anchors.clear();
}
