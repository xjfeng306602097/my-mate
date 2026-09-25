import path from "node:path";
import { RUN_INITIALIZATION_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type { RunInitializationRecord } from "./types.js";
import { ensureDir, writeJsonAtomic } from "./utils.js";
import { readPrimaryRunInitialization, writePrimaryRunInitialization } from "./relational/workflow/legacy-primary-store.js";

function initializationPath(runId: string): string {
  return path.join(RUN_INITIALIZATION_DIR, `${encodeURIComponent(runId)}.json`);
}

export function saveRunInitialization(
  record: RunInitializationRecord,
): RunInitializationRecord {
  writePrimaryRunInitialization(record as unknown as Record<string, unknown>);
  ensureDir(RUN_INITIALIZATION_DIR);
  writeJsonAtomic(initializationPath(record.run_id), record);
  return record;
}

export function getRunInitialization(runId: string): RunInitializationRecord | null {
  const primary = readPrimaryRunInitialization<RunInitializationRecord>(runId);
  if (primary !== undefined) return primary;
  const storage = getJsonStorageBackend();
  const filePath = initializationPath(runId);
  return storage.exists(filePath)
    ? storage.readJson<RunInitializationRecord>(filePath)
    : null;
}
