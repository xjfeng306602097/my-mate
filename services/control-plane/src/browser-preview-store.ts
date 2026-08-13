import { createHash } from "node:crypto";
import path from "node:path";
import { BROWSER_PREVIEWS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type { BrowserPreviewSessionRecord, BrowserPreviewSessionProjection } from "./types.js";
import { ensureDir, nowIso, writeJsonAtomic } from "./utils.js";

function sessionDir(sessionId: string): string {
  return path.join(BROWSER_PREVIEWS_DIR, encodeURIComponent(sessionId));
}

function recordPath(sessionId: string, previewSessionId: string): string {
  return path.join(sessionDir(sessionId), `${encodeURIComponent(previewSessionId)}.json`);
}

function bounded(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function normalizeOrigin(value: string): string {
  const parsed = new URL(value);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error("BROWSER_PREVIEW_ORIGIN_INVALID");
  return parsed.origin;
}

function capabilityDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const TERMINAL_PREVIEW_STATUSES = new Set<BrowserPreviewSessionRecord["status"]>(["closed", "crashed", "stale"]);
const ACTIVE_PREVIEW_STATUSES = new Set<BrowserPreviewSessionRecord["status"]>(["loading", "ready"]);
export const BROWSER_PREVIEW_STALE_TIMEOUT_MS = 45_000;

export function registerBrowserPreview(input: {
  workspaceId: string;
  sessionId: string;
  previewSessionId: string;
  allowedOrigin: string;
  entryRelativePath?: string;
  rootRelativePath?: string;
  workspaceBindingId: string;
  previewRootFingerprint: string;
  desktopInstanceId?: string;
  desktopRuntimeId?: string;
  workspaceCapabilityId: string;
  status?: string;
}): BrowserPreviewSessionRecord {
  const previewSessionId = bounded(input.previewSessionId, 160);
  if (!/^preview_[A-Za-z0-9-]+$/u.test(previewSessionId)) throw new Error("BROWSER_PREVIEW_ID_INVALID");
  const allowedOrigin = normalizeOrigin(input.allowedOrigin);
  const existing = getBrowserPreview(input.sessionId, previewSessionId);
  const workspaceBindingId = bounded(input.workspaceBindingId, 200);
  const rootFingerprint = bounded(input.previewRootFingerprint, 128);
  if (!workspaceBindingId || !/^[a-f0-9]{64}$/u.test(rootFingerprint)) throw new Error("BROWSER_PREVIEW_BINDING_INVALID");
  if (existing) {
    if (TERMINAL_PREVIEW_STATUSES.has(existing.status)) throw new Error("BROWSER_PREVIEW_TERMINAL_REUSE");
    const sameIdentity =
      existing.workspace_id === input.workspaceId &&
      existing.session_id === input.sessionId &&
      existing.allowed_origin === allowedOrigin &&
      existing.entry_relative_path === bounded(input.entryRelativePath, 1_000) &&
      existing.root_relative_path === bounded(input.rootRelativePath, 1_000) &&
      existing.workspace_binding_id === workspaceBindingId &&
      existing.preview_root_fingerprint === rootFingerprint &&
      existing.desktop_instance_id === bounded(input.desktopInstanceId, 160) &&
      existing.desktop_runtime_id === bounded(input.desktopRuntimeId, 160) &&
      existing.workspace_capability_digest === capabilityDigest(input.workspaceCapabilityId);
    if (sameIdentity) return existing;
    throw new Error("BROWSER_PREVIEW_ID_CONFLICT");
  }
  const timestamp = nowIso();
  for (const preview of listBrowserPreviews(input.sessionId)) {
    if (preview.preview_session_id !== previewSessionId && preview.status !== "closed") {
      closeBrowserPreview(input.sessionId, preview.preview_session_id, "replaced_by_new_preview");
    }
  }
  const record: BrowserPreviewSessionRecord = {
    preview_session_id: previewSessionId,
    workspace_id: input.workspaceId,
    session_id: input.sessionId,
    owner_session_id: input.sessionId,
    allowed_origin: allowedOrigin,
    // New records deliberately never retain an absolute local path. Older records
    // may still include source_root and remain readable during migration.
    entry_relative_path: bounded(input.entryRelativePath, 1_000),
    root_relative_path: bounded(input.rootRelativePath, 1_000),
    workspace_binding_id: workspaceBindingId,
    preview_root_fingerprint: rootFingerprint,
    desktop_instance_id: bounded(input.desktopInstanceId, 160),
    desktop_runtime_id: bounded(input.desktopRuntimeId, 160),
    workspace_capability_digest: capabilityDigest(input.workspaceCapabilityId),
    status: input.status === "loading" || input.status === "error" || input.status === "crashed" ? input.status : "ready",
    lifecycle_status: input.status === "loading" ? "registering" : input.status === "error" ? "error" : input.status === "crashed" ? "crashed" : "active",
    mount_status: "unmounted",
    state_revision: 1,
    last_heartbeat_at: timestamp,
    close_reason: null,
    created_at: timestamp,
    updated_at: timestamp,
    closed_at: null,
  };
  ensureDir(sessionDir(input.sessionId));
  writeJsonAtomic(recordPath(input.sessionId, previewSessionId), record);
  return record;
}

export function getBrowserPreview(sessionId: string, previewSessionId: string): BrowserPreviewSessionRecord | null {
  const storage = getJsonStorageBackend();
  const file = recordPath(sessionId, previewSessionId);
  return storage.exists(file) ? storage.readJson<BrowserPreviewSessionRecord>(file) : null;
}

export function listBrowserPreviews(sessionId: string): BrowserPreviewSessionRecord[] {
  const storage = getJsonStorageBackend();
  const directory = sessionDir(sessionId);
  if (!storage.exists(directory)) return [];
  return storage.listJsonFiles(directory)
    .map((file) => storage.readJson<BrowserPreviewSessionRecord>(file))
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
}

export function listAllBrowserPreviews(): BrowserPreviewSessionRecord[] {
  const storage = getJsonStorageBackend();
  if (!storage.exists(BROWSER_PREVIEWS_DIR)) return [];
  return storage.listDirs(BROWSER_PREVIEWS_DIR)
    .flatMap((directory) => storage.listJsonFiles(directory))
    .map((file) => storage.readJson<BrowserPreviewSessionRecord>(file));
}

export function markBrowserPreviewsStale(input: {
  desktopInstanceId: string;
  activeRuntimeId: string;
}): BrowserPreviewSessionRecord[] {
  const changed: BrowserPreviewSessionRecord[] = [];
  for (const preview of listAllBrowserPreviews()) {
    if (
      preview.desktop_instance_id !== input.desktopInstanceId ||
      preview.desktop_runtime_id === input.activeRuntimeId ||
      TERMINAL_PREVIEW_STATUSES.has(preview.status)
    ) continue;
    const updated = updateBrowserPreviewState({
      sessionId: preview.session_id,
      previewSessionId: preview.preview_session_id,
      status: "stale",
    });
    if (updated) changed.push(updated);
  }
  return changed;
}

export function closeBrowserPreview(sessionId: string, previewSessionId: string, closeReason = "closed"): BrowserPreviewSessionRecord | null {
  const record = getBrowserPreview(sessionId, previewSessionId);
  if (!record || record.closed_at) return record;
  const timestamp = nowIso();
  record.status = "closed";
  record.lifecycle_status = "closed";
  record.mount_status = "unmounted";
  record.state_revision = Math.max(1, Number(record.state_revision || 0) + 1);
  record.updated_at = timestamp;
  record.close_reason = bounded(closeReason, 240) || "closed";
  record.closed_at = timestamp;
  writeJsonAtomic(recordPath(sessionId, previewSessionId), record);
  return record;
}

export function closeAllBrowserPreviews(sessionId: string, closeReason = "task_closed"): BrowserPreviewSessionRecord[] {
  return listBrowserPreviews(sessionId)
    .map((preview) => closeBrowserPreview(sessionId, preview.preview_session_id, closeReason))
    .filter((preview): preview is BrowserPreviewSessionRecord => Boolean(preview));
}

export function closeBrowserPreviewsForBinding(bindingId: string): BrowserPreviewSessionRecord[] {
  const normalizedBindingId = bounded(bindingId, 200);
  if (!normalizedBindingId) return [];
  return listAllBrowserPreviews()
    .filter((preview) => preview.workspace_binding_id === normalizedBindingId)
    .map((preview) => closeBrowserPreview(preview.session_id, preview.preview_session_id, "workspace_binding_revoked"))
    .filter((preview): preview is BrowserPreviewSessionRecord => Boolean(preview));
}

export function reconcileBrowserPreviews(input: {
  desktopInstanceId: string;
  activeRuntimeId: string;
  livePreviewSessionIds?: string[];
  staleAfterMs?: number;
  now?: number;
}): { stale: BrowserPreviewSessionRecord[]; heartbeated: BrowserPreviewSessionRecord[]; closePreviewSessionIds: string[] } {
  const stale: BrowserPreviewSessionRecord[] = [];
  const heartbeated: BrowserPreviewSessionRecord[] = [];
  const live = new Set((input.livePreviewSessionIds || []).map((value) => bounded(value, 160)).filter(Boolean));
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const staleAfterMs = Math.max(1_000, Number(input.staleAfterMs) || BROWSER_PREVIEW_STALE_TIMEOUT_MS);

  for (const preview of listAllBrowserPreviews()) {
    if (preview.desktop_instance_id !== input.desktopInstanceId || TERMINAL_PREVIEW_STATUSES.has(preview.status)) continue;
    if (preview.desktop_runtime_id !== input.activeRuntimeId) {
      const updated = updateBrowserPreviewState({
        sessionId: preview.session_id,
        previewSessionId: preview.preview_session_id,
        status: "stale",
        terminalReason: "desktop_runtime_replaced",
      });
      if (updated) stale.push(updated);
      continue;
    }
    if (live.has(preview.preview_session_id)) {
      // Heartbeats are liveness metadata, not a state transition. Keeping the
      // revision stable means an older state event cannot win a newer transition.
      preview.last_heartbeat_at = new Date(now).toISOString();
      preview.updated_at = preview.last_heartbeat_at;
      writeJsonAtomic(recordPath(preview.session_id, preview.preview_session_id), preview);
      heartbeated.push(preview);
      continue;
    }
    const lastHeartbeat = Date.parse(preview.last_heartbeat_at || preview.updated_at || "");
    if (ACTIVE_PREVIEW_STATUSES.has(preview.status) && (!Number.isFinite(lastHeartbeat) || now - lastHeartbeat >= staleAfterMs)) {
      const updated = updateBrowserPreviewState({
        sessionId: preview.session_id,
        previewSessionId: preview.preview_session_id,
        status: "stale",
        terminalReason: "desktop_heartbeat_timeout",
      });
      if (updated) stale.push(updated);
    }
  }
  return { stale, heartbeated, closePreviewSessionIds: stale.map((preview) => preview.preview_session_id) };
}

export function updateBrowserPreviewState(input: {
  sessionId: string;
  previewSessionId: string;
  status?: BrowserPreviewSessionRecord["status"];
  mounted?: boolean;
  expectedRevision?: number;
  terminalReason?: string;
  consoleErrorCount?: number;
  consoleWarningCount?: number;
  networkFailureCount?: number;
  viewport?: "desktop" | "mobile";
}): BrowserPreviewSessionRecord | null {
  const record = getBrowserPreview(input.sessionId, input.previewSessionId);
  if (!record) return null;
  const revision = Math.max(1, Number(record.state_revision || 1));
  if (Number.isFinite(input.expectedRevision) && Number(input.expectedRevision) !== revision) {
    throw new Error("BROWSER_PREVIEW_REVISION_CONFLICT");
  }
  if (record.lifecycle_status === "closed" || TERMINAL_PREVIEW_STATUSES.has(record.status)) return record;
  const status = input.status;
  if (status && ["loading", "ready", "error", "crashed", "stale"].includes(status)) {
    record.status = status;
    record.lifecycle_status = status === "loading" ? "registering" : status === "ready" ? "active" : status;
  }
  if ((status === "stale" || status === "crashed") && input.terminalReason) {
    record.close_reason = bounded(input.terminalReason, 240) || null;
  }
  if (typeof input.mounted === "boolean") record.mount_status = input.mounted ? "mounted" : "unmounted";
  if (Number.isFinite(input.consoleErrorCount)) record.console_error_count = Math.max(0, Math.floor(Number(input.consoleErrorCount)));
  if (Number.isFinite(input.consoleWarningCount)) record.console_warning_count = Math.max(0, Math.floor(Number(input.consoleWarningCount)));
  if (Number.isFinite(input.networkFailureCount)) record.network_failure_count = Math.max(0, Math.floor(Number(input.networkFailureCount)));
  if (input.viewport === "desktop" || input.viewport === "mobile") record.viewport = input.viewport;
  record.state_revision = revision + 1;
  record.updated_at = nowIso();
  record.last_heartbeat_at = record.updated_at;
  writeJsonAtomic(recordPath(input.sessionId, input.previewSessionId), record);
  return record;
}

export function publicBrowserPreview(record: BrowserPreviewSessionRecord): BrowserPreviewSessionProjection {
  return {
    preview_session_id: record.preview_session_id,
    session_id: record.session_id,
    allowed_origin: record.allowed_origin,
    status: record.status,
    lifecycle_status: record.lifecycle_status,
    mount_status: record.mount_status,
    state_revision: record.state_revision,
    console_error_count: record.console_error_count || 0,
    console_warning_count: record.console_warning_count || 0,
    network_failure_count: record.network_failure_count || 0,
    viewport: record.viewport || "desktop",
    created_at: record.created_at,
    updated_at: record.updated_at,
    closed_at: record.closed_at,
  };
}
