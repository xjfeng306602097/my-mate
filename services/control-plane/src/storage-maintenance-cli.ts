import path from "node:path";

import { DATA_DIR } from "./config.js";
import {
  checkStorageDerivedIndexes,
  rebuildStorageDerivedIndexes,
} from "./storage-derived-index-maintenance.js";
import {
  compactStorage,
  getStorageLifecycleHealth,
  planStorageCompaction,
  resolveStorageLifecyclePolicy,
  type StorageLifecycleHealth,
} from "./storage-lifecycle-policy.js";
import { getJsonStorageBackend, getJsonStorageBackendHealth } from "./storage-backend.js";

type MaintenanceOperation = "status" | "check" | "rebuild" | "compact";

function maintenanceError(message: string): never {
  process.stderr.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
  process.exit(1);
}

function writeAudit(
  operation: MaintenanceOperation,
  result: unknown,
  sampledLifecycle?: StorageLifecycleHealth,
): void {
  const storage = getJsonStorageBackend();
  const sampledAt = new Date().toISOString();
  const lifecycle = sampledLifecycle || getStorageLifecycleHealth({
    dataDir: DATA_DIR,
    backendKind: storage.kind,
    storage,
    policy: resolveStorageLifecyclePolicy(),
  });
  const record = {
    schema_version: 1,
    sampled_at: sampledAt,
    operation,
    backend_kind: storage.kind,
    capacity: lifecycle.capacity,
    retention: lifecycle.retention,
    result,
  };
  const directory = path.join(DATA_DIR, "_storage", "maintenance");
  const historyName = `${sampledAt.replaceAll(":", "-")}-${operation}.json`;
  storage.writeJson(path.join(directory, historyName), record);
  storage.writeJson(path.join(directory, "latest.json"), record);
  process.stdout.write(`${JSON.stringify({ ok: true, ...record }, null, 2)}\n`);
}

const operation = String(process.argv[2] || "status") as MaintenanceOperation;
const storage = getJsonStorageBackend();
try {
  if (operation === "status") {
    const lifecycle = getStorageLifecycleHealth({
      dataDir: DATA_DIR,
      backendKind: storage.kind,
      storage,
      policy: resolveStorageLifecyclePolicy(),
    });
    writeAudit(operation, {
      storage: getJsonStorageBackendHealth(),
      lifecycle,
    }, lifecycle);
    if (lifecycle.capacity.status === "critical") process.exitCode = 2;
  } else if (operation === "check") {
    const report = checkStorageDerivedIndexes();
    writeAudit(operation, report);
    if (!report.ok) process.exitCode = 2;
  } else if (operation === "rebuild") {
    const rebuilt = rebuildStorageDerivedIndexes();
    writeAudit(operation, rebuilt);
    if (!rebuilt.report_after.ok) process.exitCode = 2;
  } else if (operation === "compact") {
    const apply = process.argv.includes("--apply");
    const input = {
      dataDir: DATA_DIR,
      backendKind: storage.kind,
      storage,
      policy: resolveStorageLifecyclePolicy(),
    };
    const result = apply
      ? compactStorage({ ...input, dryRun: false })
      : planStorageCompaction(input);
    writeAudit(operation, result);
    if ("errors" in result && result.errors.length) process.exitCode = 2;
  } else {
    maintenanceError("Usage: storage-maintenance-cli.ts <status|check|rebuild|compact> [--apply]");
  }
} catch (error) {
  maintenanceError(error instanceof Error ? error.message : String(error));
}
