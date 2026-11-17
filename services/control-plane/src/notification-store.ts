import { randomUUID } from "node:crypto";
import path from "node:path";
import { NOTIFICATIONS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { listPrimaryNotifications, readPrimaryNotification, writePrimaryNotification } from "./relational/artifact-governance/primary-store.js";
import { readPrimaryNotificationProjectionCursor, writePrimaryNotificationProjectionCursor } from "./relational/artifact-governance/extended-primary-store.js";
import { nowIso } from "./utils.js";

export type NotificationKind =
  | "schedule_completed"
  | "schedule_failed"
  | "approval_required"
  | "human_input_required"
  | "human_gate_required"
  | "workspace_authorization_required"
  | "task_completed";

export interface NotificationRecord {
  notification_id: string;
  workspace_id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  severity: "info" | "success" | "warning" | "error";
  schedule_id: string | null;
  schedule_run_id: string | null;
  session_id: string | null;
  resource_type: string | null;
  resource_id: string | null;
  read_at: string | null;
  dismissed_at: string | null;
  created_at: string;
}

export interface NotificationProjectionCursor {
  schema_version: 1;
  workspace_id: string;
  projection: string;
  cursor_at: string;
  cursor_id: string;
  initialized_at: string;
  updated_at: string;
}

function notificationDir(workspaceId: string): string {
  return path.join(NOTIFICATIONS_DIR, workspaceId);
}

function notificationPath(workspaceId: string, notificationId: string): string {
  return path.join(notificationDir(workspaceId), `${notificationId.replace(/[^A-Za-z0-9_.-]/gu, "_")}.json`);
}

function storedNotificationPath(workspaceId: string, notificationId: string): string {
  const storage = getJsonStorageBackend();
  const current = notificationPath(workspaceId, notificationId);
  if (storage.exists(current)) return current;
  // Older POSIX installs could persist ':' in deterministic notification ids.
  const legacy = path.join(
    notificationDir(workspaceId),
    `${notificationId.replace(/[^A-Za-z0-9_.:-]/gu, "_")}.json`,
  );
  return legacy !== current && storage.exists(legacy) ? legacy : current;
}

function notificationProjectionPath(workspaceId: string, projection: string): string {
  const safeProjection = projection.replace(/[^A-Za-z0-9_.-]/gu, "_");
  return path.join(notificationDir(workspaceId), "_projections", `${safeProjection}.json`);
}

export function createNotification(input: Omit<NotificationRecord, "notification_id" | "read_at" | "dismissed_at" | "created_at"> & { notificationId?: string }): NotificationRecord {
  const storage = getJsonStorageBackend();
  storage.ensureDir(notificationDir(input.workspace_id));
  const record: NotificationRecord = {
    ...input,
    notification_id: input.notificationId || `notification_${randomUUID()}`,
    read_at: null,
    dismissed_at: null,
    created_at: nowIso(),
  };
  const existing = getNotification(record.workspace_id, record.notification_id);
  if (existing) return existing;
  writePrimaryNotification(record);
  storage.writeJson(notificationPath(record.workspace_id, record.notification_id), record);
  return record;
}

export function getNotification(workspaceId: string, notificationId: string): NotificationRecord | null {
  const relational = readPrimaryNotification(workspaceId, notificationId);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  const file = storedNotificationPath(workspaceId, notificationId);
  return storage.exists(file) ? storage.readJson<NotificationRecord>(file) : null;
}

export function listNotifications(workspaceId: string, status: "active" | "unread" | "all" = "active"): NotificationRecord[] {
  const relational = listPrimaryNotifications(workspaceId, status);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  return storage.listJsonFiles(notificationDir(workspaceId))
    .map((file) => storage.readJson<NotificationRecord>(file))
    .filter((item) => status === "all" || (!item.dismissed_at && (status !== "unread" || !item.read_at)))
    .sort((left, right) => right.created_at.localeCompare(left.created_at));
}

export function updateNotificationState(
  workspaceId: string,
  notificationId: string,
  action: "read" | "dismiss",
): NotificationRecord | null {
  const record = getNotification(workspaceId, notificationId);
  if (!record) return null;
  const timestamp = nowIso();
  if (action === "read") record.read_at = record.read_at || timestamp;
  else record.dismissed_at = record.dismissed_at || timestamp;
  writePrimaryNotification(record);
  getJsonStorageBackend().writeJson(storedNotificationPath(workspaceId, notificationId), record);
  return record;
}

/** Reuse an attention notice when a task enters that state again. */
export function reopenNotification(workspaceId: string, notificationId: string): NotificationRecord | null {
  const record = getNotification(workspaceId, notificationId);
  if (!record || !record.dismissed_at) return record;
  record.read_at = null;
  record.dismissed_at = null;
  writePrimaryNotification(record);
  getJsonStorageBackend().writeJson(storedNotificationPath(workspaceId, notificationId), record);
  return record;
}

export function getNotificationProjectionCursor(
  workspaceId: string,
  projection: string,
): NotificationProjectionCursor | null {
  const relational = readPrimaryNotificationProjectionCursor<NotificationProjectionCursor>(workspaceId, projection);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  const file = notificationProjectionPath(workspaceId, projection);
  if (!storage.exists(file)) return null;
  const stored = storage.readJson<Partial<NotificationProjectionCursor>>(file);
  if (
    stored.schema_version !== 1 ||
    stored.workspace_id !== workspaceId ||
    stored.projection !== projection ||
    typeof stored.cursor_at !== "string" ||
    typeof stored.cursor_id !== "string" ||
    typeof stored.initialized_at !== "string" ||
    typeof stored.updated_at !== "string"
  ) {
    return null;
  }
  return stored as NotificationProjectionCursor;
}

export function saveNotificationProjectionCursor(input: {
  workspaceId: string;
  projection: string;
  cursorAt: string;
  cursorId?: string;
  initializedAt?: string;
  updatedAt?: string;
}): NotificationProjectionCursor {
  const existing = getNotificationProjectionCursor(input.workspaceId, input.projection);
  const timestamp = input.updatedAt || nowIso();
  const record: NotificationProjectionCursor = {
    schema_version: 1,
    workspace_id: input.workspaceId,
    projection: input.projection,
    cursor_at: input.cursorAt,
    cursor_id: input.cursorId || "",
    initialized_at: existing?.initialized_at || input.initializedAt || timestamp,
    updated_at: timestamp,
  };
  writePrimaryNotificationProjectionCursor(record);
  getJsonStorageBackend().writeJson(
    notificationProjectionPath(input.workspaceId, input.projection),
    record,
  );
  return record;
}
