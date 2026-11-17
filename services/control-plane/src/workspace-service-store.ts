import path from "node:path";
import { WORKSPACE_SERVICES_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type { WorkspaceServiceRecord, WorkspaceServiceStatus } from "./types.js";
import { ensureDir, nowIso, writeJsonAtomic } from "./utils.js";
import { deletePrimaryWorkspaceService, listAllPrimaryWorkspaceServices, listPrimaryWorkspaceServices, readPrimaryWorkspaceService, writePrimaryWorkspaceService } from "./relational/conversation/primary-store.js";

function recordPath(serviceId: string): string {
  return path.join(WORKSPACE_SERVICES_DIR, `${encodeURIComponent(serviceId)}.json`);
}

export function createWorkspaceService(
  input: Omit<WorkspaceServiceRecord, "status" | "last_heartbeat_at" | "created_at" | "updated_at" | "stopped_at"> & {
    status?: WorkspaceServiceStatus;
  },
): WorkspaceServiceRecord {
  const timestamp = nowIso();
  const record: WorkspaceServiceRecord = {
    ...input,
    status: input.status || "starting",
    last_heartbeat_at: timestamp,
    created_at: timestamp,
    updated_at: timestamp,
    stopped_at: null,
  };
  const primary = readPrimaryWorkspaceService(record.service_id);
  if (primary !== undefined && !writePrimaryWorkspaceService(record)) throw new Error("CONVERSATION_RELATIONAL_PRIMARY_WRITE_FAILED");
  ensureDir(WORKSPACE_SERVICES_DIR);
  writeJsonAtomic(recordPath(record.service_id), record);
  return record;
}

export function getWorkspaceService(serviceId: string): WorkspaceServiceRecord | null {
  const primary = readPrimaryWorkspaceService(serviceId);
  if (primary !== undefined) return primary;
  const storage = getJsonStorageBackend();
  const file = recordPath(serviceId);
  return storage.exists(file) ? storage.readJson<WorkspaceServiceRecord>(file) : null;
}

export function listWorkspaceServices(sessionId: string): WorkspaceServiceRecord[] {
  const primary = listPrimaryWorkspaceServices(sessionId);
  if (primary !== undefined) return primary;
  const storage = getJsonStorageBackend();
  if (!storage.exists(WORKSPACE_SERVICES_DIR)) return [];
  return storage
    .listJsonFiles(WORKSPACE_SERVICES_DIR)
    .map((file) => storage.readJson<WorkspaceServiceRecord>(file))
    .filter((record) => record.session_id === sessionId)
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
}

export function listAllWorkspaceServices(): WorkspaceServiceRecord[] {
  const primary = listAllPrimaryWorkspaceServices();
  if (primary !== undefined) return primary;
  const storage = getJsonStorageBackend();
  if (!storage.exists(WORKSPACE_SERVICES_DIR)) return [];
  return storage
    .listJsonFiles(WORKSPACE_SERVICES_DIR)
    .map((file) => storage.readJson<WorkspaceServiceRecord>(file));
}

export function updateWorkspaceService(
  serviceId: string,
  patch: Partial<Omit<WorkspaceServiceRecord, "service_id">>,
): WorkspaceServiceRecord | null {
  const record = getWorkspaceService(serviceId);
  if (!record) return null;
  const updated: WorkspaceServiceRecord = {
    ...record,
    ...patch,
    service_id: record.service_id,
    updated_at: nowIso(),
  };
  const primary = readPrimaryWorkspaceService(serviceId);
  if (primary !== undefined && !writePrimaryWorkspaceService(updated)) throw new Error("CONVERSATION_RELATIONAL_PRIMARY_WRITE_FAILED");
  writeJsonAtomic(recordPath(serviceId), updated);
  return updated;
}

export function removeWorkspaceService(serviceId: string): boolean {
  const primary = deletePrimaryWorkspaceService(serviceId);
  if (primary !== undefined) {
    if (primary) getJsonStorageBackend().removeJson(recordPath(serviceId));
    return primary;
  }
  const storage = getJsonStorageBackend();
  const file = recordPath(serviceId);
  if (!storage.exists(file)) return false;
  storage.removeJson(file);
  return true;
}
