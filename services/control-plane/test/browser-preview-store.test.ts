import assert from "node:assert/strict";
import test from "node:test";
import {
  closeBrowserPreview,
  closeBrowserPreviewsForBinding,
  getBrowserPreview,
  listBrowserPreviews,
  markBrowserPreviewsStale,
  publicBrowserPreview,
  reconcileBrowserPreviews,
  registerBrowserPreview,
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
