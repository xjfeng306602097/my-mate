import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  closeBrowserPreview,
  closeBrowserPreviewsForBinding,
  getBrowserPreview,
  listBrowserPreviews,
  listPendingServicePreviews,
  markBrowserPreviewsStale,
  publicBrowserPreview,
  reconcileBrowserPreviews,
  registerBrowserPreview,
  registerServicePreview,
  updateBrowserPreviewState,
} from "../src/browser-preview-store.js";
import { resetTestRoot } from "./helpers.js";

const PREVIEW_ROOT_FINGERPRINT = "a".repeat(64);

test("registered browser previews persist task ownership without exposing capability or source paths", () => {
  resetTestRoot();
  const record = registerBrowserPreview({
    workspaceId: "default",
    sessionId: "session-preview",
    previewSessionId: "preview_12345678-1234-1234-1234-123456789abc",
    allowedOrigin: "http://127.0.0.1:4321/path-is-not-stored-as-origin",
    entryRelativePath: "dist/index.html",
    rootRelativePath: "dist",
    workspaceBindingId: "wsbind_preview",
    previewRootFingerprint: PREVIEW_ROOT_FINGERPRINT,
    desktopInstanceId: "desktop-1",
    desktopRuntimeId: "runtime-old",
    workspaceCapabilityId: "workspace-capability-secret",
  });
  assert.equal(record.allowed_origin, "http://127.0.0.1:4321");
  assert.notEqual(record.workspace_capability_digest, "workspace-capability-secret");
  assert.equal(listBrowserPreviews("session-preview").length, 1);
  assert.equal(record.owner_session_id, "session-preview");
  assert.equal(record.lifecycle_status, "active");
  assert.equal(Object.hasOwn(record, "source_root"), false);
  assert.match(record.workspace_binding_id || "", /^wsbind_/u);
  assert.match(record.preview_root_fingerprint || "", /^[a-f0-9]{64}$/u);
  const idempotent = registerBrowserPreview({
    workspaceId: "default",
    sessionId: "session-preview",
    previewSessionId: record.preview_session_id,
    allowedOrigin: "http://127.0.0.1:4321",
    entryRelativePath: "dist/index.html",
    rootRelativePath: "dist",
    workspaceBindingId: "wsbind_preview",
    previewRootFingerprint: PREVIEW_ROOT_FINGERPRINT,
    desktopInstanceId: "desktop-1",
    desktopRuntimeId: "runtime-old",
    workspaceCapabilityId: "workspace-capability-secret",
  });
  assert.equal(idempotent.state_revision, record.state_revision);

  const mounted = updateBrowserPreviewState({
    sessionId: "session-preview",
    previewSessionId: record.preview_session_id,
    mounted: true,
    expectedRevision: record.state_revision,
  });
  assert.equal(mounted?.mount_status, "mounted");
  assert.equal(mounted?.state_revision, Number(record.state_revision) + 1);
  const stale = markBrowserPreviewsStale({ desktopInstanceId: "desktop-1", activeRuntimeId: "runtime-new" });
  assert.equal(stale.length, 1);
  assert.equal(stale[0].status, "stale");

  const replacement = registerBrowserPreview({
    workspaceId: "default",
    sessionId: "session-preview",
    previewSessionId: "preview_87654321-4321-4321-4321-cba987654321",
    allowedOrigin: "http://127.0.0.1:4999",
    entryRelativePath: "dist/index.html",
    rootRelativePath: "dist",
    workspaceBindingId: "wsbind_replacement",
    previewRootFingerprint: PREVIEW_ROOT_FINGERPRINT,
    workspaceCapabilityId: "workspace-capability-secret",
    desktopInstanceId: "desktop-1",
    desktopRuntimeId: "runtime-new",
  });
  assert.equal(replacement.status, "ready");
  assert.equal(listBrowserPreviews("session-preview").filter((item) => item.status !== "closed").length, 1);

  const projection = publicBrowserPreview(record) as unknown as Record<string, unknown>;
  assert.equal(Object.hasOwn(projection, "source_root"), false);
  assert.equal(Object.hasOwn(projection, "workspace_capability_digest"), false);
  assert.equal(Object.hasOwn(projection, "entry_relative_path"), false);

  const closed = closeBrowserPreview("session-preview", replacement.preview_session_id, "test_close_reason");
  assert.equal(closed?.status, "closed");
  assert.equal(closed?.close_reason, "test_close_reason");
  assert.ok(closed?.closed_at);
  assert.throws(() => updateBrowserPreviewState({
    sessionId: "session-preview",
    previewSessionId: record.preview_session_id,
    status: "ready",
    expectedRevision: record.state_revision,
  }), /BROWSER_PREVIEW_REVISION_CONFLICT/u);
});

test("browser Preview lifecycle rejects stale revisions and late nonterminal events", () => {
  resetTestRoot();
  const record = registerBrowserPreview({
    workspaceId: "default",
    sessionId: "session-lifecycle",
    previewSessionId: "preview_22345678-1234-1234-1234-123456789abc",
    allowedOrigin: "http://127.0.0.1:4321",
    entryRelativePath: "dist/index.html",
    rootRelativePath: "dist",
    workspaceBindingId: "wsbind_lifecycle",
    previewRootFingerprint: PREVIEW_ROOT_FINGERPRINT,
    desktopInstanceId: "desktop-1",
    desktopRuntimeId: "runtime-1",
    workspaceCapabilityId: "workspace-capability-secret",
  });
  const stale = updateBrowserPreviewState({
    sessionId: record.session_id,
    previewSessionId: record.preview_session_id,
    status: "stale",
    expectedRevision: record.state_revision,
  });
  assert.equal(stale?.status, "stale");
  assert.equal(updateBrowserPreviewState({
    sessionId: record.session_id,
    previewSessionId: record.preview_session_id,
    mounted: true,
    expectedRevision: stale?.state_revision,
  })?.mount_status, "unmounted");
  assert.throws(() => updateBrowserPreviewState({
    sessionId: record.session_id,
    previewSessionId: record.preview_session_id,
    status: "ready",
    expectedRevision: record.state_revision,
  }), /BROWSER_PREVIEW_REVISION_CONFLICT/u);
  const ignoredLateReady = updateBrowserPreviewState({
    sessionId: record.session_id,
    previewSessionId: record.preview_session_id,
    status: "ready",
    expectedRevision: stale?.state_revision,
  });
  assert.equal(ignoredLateReady?.status, "stale");
  assert.equal(ignoredLateReady?.state_revision, stale?.state_revision);
  assert.throws(() => registerBrowserPreview({
    workspaceId: "default",
    sessionId: record.session_id,
    previewSessionId: record.preview_session_id,
    allowedOrigin: "http://127.0.0.1:4321",
    entryRelativePath: "dist/index.html",
    rootRelativePath: "dist",
    workspaceBindingId: "wsbind_lifecycle",
    previewRootFingerprint: PREVIEW_ROOT_FINGERPRINT,
    desktopInstanceId: "desktop-1",
    desktopRuntimeId: "runtime-1",
    workspaceCapabilityId: "workspace-capability-secret",
  }), /BROWSER_PREVIEW_TERMINAL_REUSE/u);

  const crashed = registerBrowserPreview({
    workspaceId: "default",
    sessionId: "session-crashed",
    previewSessionId: "preview_32345678-1234-1234-1234-123456789abc",
    allowedOrigin: "http://127.0.0.1:4321",
    entryRelativePath: "dist/index.html",
    rootRelativePath: "dist",
    workspaceBindingId: "wsbind_crashed",
    previewRootFingerprint: PREVIEW_ROOT_FINGERPRINT,
    desktopInstanceId: "desktop-1",
    desktopRuntimeId: "runtime-1",
    workspaceCapabilityId: "workspace-capability-secret",
    status: "crashed",
  });
  assert.equal(updateBrowserPreviewState({
    sessionId: crashed.session_id,
    previewSessionId: crashed.preview_session_id,
    status: "loading",
    expectedRevision: crashed.state_revision,
  })?.status, "crashed");
});

test("browser Preview reconcile refreshes live native surfaces and stales missed heartbeats", () => {
  resetTestRoot();
  const record = registerBrowserPreview({
    workspaceId: "default",
    sessionId: "session-heartbeat",
    previewSessionId: "preview_42345678-1234-1234-1234-123456789abc",
    allowedOrigin: "http://127.0.0.1:4321",
    entryRelativePath: "dist/index.html",
    rootRelativePath: "dist",
    workspaceBindingId: "wsbind_heartbeat",
    previewRootFingerprint: PREVIEW_ROOT_FINGERPRINT,
    desktopInstanceId: "desktop-heartbeat",
    desktopRuntimeId: "runtime-heartbeat",
    workspaceCapabilityId: "workspace-capability-secret",
  });
  const baseline = Date.parse(record.last_heartbeat_at || record.updated_at);
  const live = reconcileBrowserPreviews({
    desktopInstanceId: "desktop-heartbeat",
    activeRuntimeId: "runtime-heartbeat",
    livePreviewSessionIds: [record.preview_session_id],
    now: baseline + 15_000,
  });
  assert.equal(live.heartbeated.length, 1);
  assert.equal(live.stale.length, 0);
  const stale = reconcileBrowserPreviews({
    desktopInstanceId: "desktop-heartbeat",
    activeRuntimeId: "runtime-heartbeat",
    livePreviewSessionIds: [],
    staleAfterMs: 45_000,
    now: baseline + 61_000,
  });
  assert.equal(stale.stale.length, 1);
  assert.equal(getBrowserPreview(record.session_id, record.preview_session_id)?.status, "stale");

  const byBinding = registerBrowserPreview({
    workspaceId: "default",
    sessionId: "session-binding-close",
    previewSessionId: "preview_52345678-1234-1234-1234-123456789abc",
    allowedOrigin: "http://127.0.0.1:4321",
    entryRelativePath: "dist/index.html",
    rootRelativePath: "dist",
    workspaceBindingId: "wsbind_close",
    previewRootFingerprint: PREVIEW_ROOT_FINGERPRINT,
    desktopInstanceId: "desktop-heartbeat",
    desktopRuntimeId: "runtime-heartbeat",
    workspaceCapabilityId: "workspace-capability-secret",
  });
  assert.equal(closeBrowserPreviewsForBinding("wsbind_close")[0]?.preview_session_id, byBinding.preview_session_id);
  assert.equal(getBrowserPreview(byBinding.session_id, byBinding.preview_session_id)?.status, "closed");
});

test("origin-only service Previews mount via pending reconciliation without a static entry", () => {
  resetTestRoot();
  const capabilityId = "workspace-capability-secret";
  const capabilityDigest = createHash("sha256").update(capabilityId).digest("hex");

  const preview = registerServicePreview({
    workspaceId: "default",
    sessionId: "session-service",
    allowedOrigin: "http://127.0.0.1:49999",
    workspaceBindingId: "wsbind_service",
    rootFingerprint: PREVIEW_ROOT_FINGERPRINT,
    capabilityDigest,
    desktopInstanceId: "desktop-service",
  });
  assert.match(preview.preview_session_id, /^preview_[A-Za-z0-9-]+$/u);
  assert.equal(preview.entry_relative_path, "");
  assert.equal(preview.root_relative_path, ".");
  assert.equal(preview.allowed_origin, "http://127.0.0.1:49999");
  assert.equal(preview.workspace_capability_digest, capabilityDigest);
  assert.equal(preview.mount_status, "unmounted");
  assert.equal(preview.status, "ready");

  // An unclaimed service Preview must not be staled as a replaced runtime
  // before the Desktop mounts it through the pending-preview flow.
  const reconciled = reconcileBrowserPreviews({
    desktopInstanceId: "desktop-service",
    activeRuntimeId: "runtime-service",
    livePreviewSessionIds: [],
  });
  assert.equal(reconciled.stale.some((item) => item.preview_session_id === preview.preview_session_id), false);
  assert.equal(getBrowserPreview("session-service", preview.preview_session_id)?.status, "ready");

  // A service Preview is pending only for its own Desktop instance, while a
  // static-file Preview registered for the same Desktop must not be offered.
  registerBrowserPreview({
    workspaceId: "default",
    sessionId: "session-static",
    previewSessionId: "preview_52345678-1234-1234-1234-123456789abc",
    allowedOrigin: "http://127.0.0.1:4321",
    entryRelativePath: "dist/index.html",
    rootRelativePath: "dist",
    workspaceBindingId: "wsbind_static",
    previewRootFingerprint: PREVIEW_ROOT_FINGERPRINT,
    desktopInstanceId: "desktop-service",
    desktopRuntimeId: "runtime-service",
    workspaceCapabilityId: capabilityId,
  });

  const pending = listPendingServicePreviews("desktop-service");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].preview_session_id, preview.preview_session_id);

  const otherDesktop = listPendingServicePreviews("desktop-other");
  assert.equal(otherDesktop.length, 0);

  // Marking the service Preview mounted removes it from the pending set and
  // binds it to the claiming Desktop runtime.
  updateBrowserPreviewState({
    sessionId: "session-service",
    previewSessionId: preview.preview_session_id,
    mounted: true,
    desktopRuntimeId: "runtime-service",
  });
  assert.equal(listPendingServicePreviews("desktop-service").length, 0);
  assert.equal(getBrowserPreview("session-service", preview.preview_session_id)?.desktop_runtime_id, "runtime-service");
});
