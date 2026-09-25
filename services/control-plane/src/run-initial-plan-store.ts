import path from "node:path";
import { RUN_PLAN_INITIAL_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type { RunPlanRecord } from "./types.js";
import { ensureDir, writeJsonAtomic } from "./utils.js";
import { readPrimaryRunPlanInitial, writePrimaryRunPlanInitial } from "./relational/workflow/legacy-primary-store.js";

function initialPlanPath(runId: string): string {
  return path.join(RUN_PLAN_INITIAL_DIR, `${encodeURIComponent(runId)}.json`);
}

export function saveInitialRunPlan(plan: RunPlanRecord): RunPlanRecord {
  writePrimaryRunPlanInitial(plan as unknown as Record<string, unknown>);
  ensureDir(RUN_PLAN_INITIAL_DIR);
  const snapshot = structuredClone(plan);
  writeJsonAtomic(initialPlanPath(plan.run_id), snapshot);
  return snapshot;
}

export function getInitialRunPlan(runId: string): RunPlanRecord | null {
  const primary = readPrimaryRunPlanInitial<RunPlanRecord>(runId);
  if (primary !== undefined) return primary;
  const storage = getJsonStorageBackend();
  const filePath = initialPlanPath(runId);
  return storage.exists(filePath)
    ? storage.readJson<RunPlanRecord>(filePath)
    : null;
}
