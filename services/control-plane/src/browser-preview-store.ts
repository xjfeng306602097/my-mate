import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { BROWSER_PREVIEWS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { listPrimaryBrowserPreviews, readPrimaryBrowserPreview, writePrimaryBrowserPreview } from "./relational/artifact-governance/primary-store.js";
import type { BrowserPreviewSessionRecord, BrowserPreviewSessionProjection } from "./types.js";
import { ensureDir, nowIso, writeJsonAtomic } from "./utils.js";

function sessionDir(sessionId: string): string {
  return path.join(BROWSER_PREVIEWS_DIR, encodeURIComponent(sessionId));
}

function recordPath(sessionId: string, previewSessionId: string): string {
  return path.join(sessionDir(sessionId), `${encodeURIComponent(previewSessionId)}.json`);
}

function persistBrowserPreview(record: BrowserPreviewSessionRecord): void {
  writePrimaryBrowserPreview(record);
  writeJsonAtomic(recordPath(record.session_id, record.preview_session_id), record);
}

function bounded(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function publicPageUrl(value: unknown): string {
  try {
    const url = new URL(String(value || ""));
    if (!["http:", "https:"].includes(url.protocol)) return "";
    url.username = ""; url.password = ""; url.search = ""; url.hash = "";
    return url.href.slice(0, 2000);
  } catch { return ""; }
}

export function publicBrowserRuntimeState(runtime: Record<string, unknown>): NonNullable<BrowserPreviewSessionRecord["runtime_state"]> {
  const activeTabId = bounded(runtime.active_tab_id, 160);
  return {
    url: publicPageUrl(runtime.url), active_tab_id: activeTabId,
    tabs: (Array.isArray(runtime.tabs) ? runtime.tabs : []).slice(0, 12).filter((tab) => tab && typeof tab === "object").map((tab) => ({
      tab_id: bounded(tab.tab_id, 160), url: publicPageUrl(tab.url), title: bounded(tab.title, 200), active: tab.tab_id === activeTabId,
    })),
    paused: runtime.paused === true, control_owner: runtime.paused === true ? "user" : "agent",
    storage_scope: "task", login_retention: "persistent_task_profile", error: bounded(runtime.error, 240) || null,
  };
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
  persistBrowserPreview(record);
  return record;
}

/**
 * Registers an origin-only Preview for an agent-started Workspace service. A
 * service Preview has no static entry file: the Desktop navigates its embedded
 * surface directly to `allowed_origin`. The record is created unmounted so the
 * Desktop's next reconcile heartbeat or browser operation can claim it.
 */
export function registerServicePreview(input: {
  workspaceId: string;
  sessionId: string;
  allowedOrigin: string;
  workspaceBindingId: string;
  rootFingerprint: string;
  capabilityDigest: string;
  desktopInstanceId?: string;
}): BrowserPreviewSessionRecord {
  const previewSessionId = `preview_${randomUUID()}`;
  const allowedOrigin = normalizeOrigin(input.allowedOrigin);
  const workspaceBindingId = bounded(input.workspaceBindingId, 200);
  const rootFingerprint = bounded(input.rootFingerprint, 128);
  if (!workspaceBindingId || !/^[a-f0-9]{64}$/u.test(rootFingerprint)) throw new Error("BROWSER_PREVIEW_BINDING_INVALID");
  const rootRelativePath = ".";
  const previewRootFingerprint = createHash("sha256")
    .update(workspaceBindingId)
    .update("\0")
    .update(rootFingerprint)
    .update("\0")
    .update(rootRelativePath)
    .digest("hex");
  for (const preview of listBrowserPreviews(input.sessionId)) {
    if (preview.preview_session_id !== previewSessionId && preview.status !== "closed") {
      closeBrowserPreview(input.sessionId, preview.preview_session_id, "replaced_by_new_preview");
    }
  }
  const timestamp = nowIso();
  const record: BrowserPreviewSessionRecord = {
    preview_session_id: previewSessionId,
    workspace_id: input.workspaceId,
    session_id: input.sessionId,
    owner_session_id: input.sessionId,
    allowed_origin: allowedOrigin,
    entry_relative_path: "",
    root_relative_path: rootRelativePath,
    workspace_binding_id: workspaceBindingId,
    preview_root_fingerprint: previewRootFingerprint,
    desktop_instance_id: bounded(input.desktopInstanceId, 160),
    workspace_capability_digest: input.capabilityDigest,
    status: "ready",
    lifecycle_status: "active",
    mount_status: "unmounted",
    state_revision: 1,
    last_heartbeat_at: timestamp,
    close_reason: null,
    created_at: timestamp,
    updated_at: timestamp,
    closed_at: null,
  };
  ensureDir(sessionDir(input.sessionId));
  persistBrowserPreview(record);
  return record;
}

export function getBrowserPreview(sessionId: string, previewSessionId: string): BrowserPreviewSessionRecord | null {
  const relational = readPrimaryBrowserPreview(sessionId, previewSessionId);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  const file = recordPath(sessionId, previewSessionId);
  return storage.exists(file) ? storage.readJson<BrowserPreviewSessionRecord>(file) : null;
}

export function listBrowserPreviews(sessionId: string): BrowserPreviewSessionRecord[] {
  const relational = listPrimaryBrowserPreviews(sessionId);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  const directory = sessionDir(sessionId);
  return storage.listJsonFiles(directory)
    .map((file) => storage.readJson<BrowserPreviewSessionRecord>(file))
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
}

export function listAllBrowserPreviews(): BrowserPreviewSessionRecord[] {
  const relational = listPrimaryBrowserPreviews();
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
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
  persistBrowserPreview(record);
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

/**
 * Lists origin-only Workspace service Previews that a Desktop has not yet
 * claimed. A service Preview is identified by an empty `entry_relative_path`
 * (there is no static entry file) and has no runtime until the Desktop creates
 * its embedded surface. A claimed surface can remain hidden until Studio mounts it.
 */
export function listPendingServicePreviews(desktopInstanceId: string): BrowserPreviewSessionRecord[] {
  const instanceId = bounded(desktopInstanceId, 160);
  if (!instanceId) return [];
  return listAllBrowserPreviews()
    .filter((preview) =>
      preview.desktop_instance_id === instanceId &&
      preview.entry_relative_path === "" &&
      !preview.desktop_runtime_id &&
      ACTIVE_PREVIEW_STATUSES.has(preview.status),
    );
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
    // An origin-only service Preview is claimed by the Desktop through the
    // pending-preview mount flow, not through the static runtime heartbeat. It
    // has no Desktop runtime id until that claim arrives, so it must not be
    // staled as a "replaced runtime" while it is still waiting to mount.
    if (preview.entry_relative_path === "" && !preview.desktop_runtime_id) continue;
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
      persistBrowserPreview(preview);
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
  runtimeState?: Record<string, unknown>;
  sessionId: string;
  previewSessionId: string;
  status?: BrowserPreviewSessionRecord["status"];
  mounted?: boolean;
  expectedRevision?: number;
  terminalReason?: string;
  desktopRuntimeId?: string;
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
  if (typeof input.desktopRuntimeId === "string" && !record.desktop_runtime_id) {
    // First claim of an origin-only service Preview binds it to the Desktop
    // runtime that registered it, after which it participates in the normal
    // runtime-replacement and heartbeat lifecycle.
    record.desktop_runtime_id = input.desktopRuntimeId.trim();
  }
  if (Number.isFinite(input.consoleErrorCount)) record.console_error_count = Math.max(0, Math.floor(Number(input.consoleErrorCount)));
  if (Number.isFinite(input.consoleWarningCount)) record.console_warning_count = Math.max(0, Math.floor(Number(input.consoleWarningCount)));
  if (Number.isFinite(input.networkFailureCount)) record.network_failure_count = Math.max(0, Math.floor(Number(input.networkFailureCount)));
  if (input.viewport === "desktop" || input.viewport === "mobile") record.viewport = input.viewport;
  if (input.runtimeState) {
    record.runtime_state = publicBrowserRuntimeState(input.runtimeState);
  }
  record.state_revision = revision + 1;
  record.updated_at = nowIso();
  record.last_heartbeat_at = record.updated_at;
  persistBrowserPreview(record);
  return record;
}

export function publicBrowserPreview(record: BrowserPreviewSessionRecord): BrowserPreviewSessionProjection {
  return {
    ...(record.runtime_state ? { runtime_state: record.runtime_state } : {}),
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
