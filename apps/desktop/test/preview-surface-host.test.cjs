const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  MAX_DEBUG_ENTRIES,
  PreviewSurfaceHost,
  boundedText,
  normalizeBounds,
} = require("../src/preview-surface-host.cjs");

class FakeWebContents extends EventEmitter {
  constructor() {
    super();
    this.id = 77;
    this.url = "";
    this.closed = false;
    this.bounds = null;
    this.navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => undefined,
      goForward: () => undefined,
    };
  }
  setWindowOpenHandler(handler) { this.windowHandler = handler; }
  async loadURL(url) { this.url = url; this.emit("did-finish-load"); }
  getURL() { return this.url; }
  async reload() { this.emit("did-finish-load"); }
  isDestroyed() { return this.closed; }
  close() { this.closed = true; }
  openDevTools(options) { this.devTools = options; }
  async capturePage() { return { toPNG: () => Buffer.from("png") }; }
}

class FakeView {
  constructor() { this.webContents = new FakeWebContents(); }
  setBounds(bounds) { this.bounds = bounds; }
  setVisible(visible) { this.visible = visible; }
}

function fixture() {
  const partition = {
    webRequest: {
      onBeforeRequest: (_filter, handler) => { partition.beforeRequest = handler; },
      onErrorOccurred: (_filter, handler) => { partition.onError = handler; },
    },
    setPermissionCheckHandler: (handler) => { partition.permissionCheck = handler; },
    setPermissionRequestHandler: (handler) => { partition.permissionRequest = handler; },
    on: (name, handler) => { partition[name] = handler; },
  };
  const contentView = {
    children: [],
    addChildView(view) { this.children.push(view); },
    removeChildView(view) { this.children = this.children.filter((item) => item !== view); },
  };
  const evidenceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-preview-evidence-"));
  const registrations = [];
  const host = new PreviewSurfaceHost({
    WebContentsView: FakeView,
    session: { fromPartition: () => partition },
    getParentWindow: () => ({ isDestroyed: () => false, contentView }),
    shell: { openExternal: async () => undefined },
    evidenceRoot,
    onRegister: (value) => registrations.push(value),
  });
  return { host, partition, contentView, registrations, evidenceRoot };
}

test("PreviewSurfaceHost enforces task ownership, registered origin, bounds, and cleanup", async () => {
  const { host, partition, contentView, registrations, evidenceRoot } = fixture();
  try {
    const created = await host.create({
      taskId: "session-1",
      workspaceCapabilityId: "workspace-cap-1",
      url: "http://127.0.0.1:4321/nonce/",
    });
    assert.match(created.preview_session_id, /^preview_/u);
    assert.equal(created.allowed_origin, "http://127.0.0.1:4321");
    assert.equal(registrations.length, 1);
    assert.equal(partition.permissionCheck(), false);
    assert.equal(registrations[0].ownerSessionId, "session-1");

    const allowed = await new Promise((resolve) => partition.beforeRequest(
      { url: "http://127.0.0.1:4321/nonce/app.js" },
      resolve,
    ));
    const blocked = await new Promise((resolve) => partition.beforeRequest(
      { url: "http://localhost:6372/internal" },
      resolve,
    ));
    assert.equal(allowed.cancel, false);
    assert.equal(blocked.cancel, true);

    const mounted = host.mount({
      previewSessionId: created.preview_session_id,
      taskId: "session-1",
      workspaceCapabilityId: "workspace-cap-1",
      bounds: { x: 10, y: 20, width: 640, height: 480 },
    });
    assert.equal(mounted.mounted, true);
    assert.equal(contentView.children.length, 1);

    host.setViewport({ previewSessionId: created.preview_session_id, taskId: "session-1", workspaceCapabilityId: "workspace-cap-1", mode: "mobile" });
    assert.deepEqual(contentView.children[0].bounds, { x: 135, y: 20, width: 390, height: 480 });
    assert.throws(
      () => host.state({ previewSessionId: created.preview_session_id, taskId: "session-2", workspaceCapabilityId: "workspace-cap-1" }),
      (error) => error?.code === "preview_session_not_found",
    );
    assert.throws(
      () => host.state({ previewSessionId: created.preview_session_id, taskId: "session-1" }),
      /Workspace capability is invalid/u,
    );
    assert.throws(
      () => host.state({ previewSessionId: created.preview_session_id, taskId: "session-1", workspaceCapabilityId: "wrong-capability" }),
      (error) => error?.code === "preview_workspace_mismatch",
    );
    assert.throws(() => normalizeBounds({ x: -1, y: 0, width: 500, height: 500 }), /outside/u);

    const closed = await host.close({ previewSessionId: created.preview_session_id, taskId: "session-1", workspaceCapabilityId: "workspace-cap-1" });
    assert.equal(closed.closed, true);
    assert.equal(contentView.children.length, 0);
  } finally {
    await host.closeAll();
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});

test("PreviewSurfaceHost exposes only live, non-crashed native Preview ids for heartbeat", async () => {
  const { host, evidenceRoot } = fixture();
  try {
    const created = await host.create({
      taskId: "session-heartbeat",
      workspaceCapabilityId: "workspace-cap-heartbeat",
      url: "http://127.0.0.1:4321/heartbeat/",
    });
    assert.deepEqual(host.livePreviewSessionIds(), [created.preview_session_id]);
    host.surfaces.get(created.preview_session_id).webContents.emit("render-process-gone", {}, { reason: "crashed" });
    assert.deepEqual(host.livePreviewSessionIds(), []);
  } finally {
    await host.closeAll();
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});

test("PreviewSurfaceHost closes exact Preview ids during a root Workspace binding revoke", async () => {
  const { host, evidenceRoot } = fixture();
  try {
    const child = await host.create({
      taskId: "child-session",
      workspaceCapabilityId: "workspace-cap-root",
      url: "http://127.0.0.1:4321/child/",
    });
    const unrelated = await host.create({
      taskId: "other-session",
      workspaceCapabilityId: "workspace-cap-root",
      url: "http://127.0.0.1:4321/other/",
    });
    await host.closePreviewSessions([child.preview_session_id], "workspace-cap-root");
    assert.equal(host.surfaces.has(child.preview_session_id), false);
    assert.equal(host.surfaces.has(unrelated.preview_session_id), true);
  } finally {
    await host.closeAll();
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});

test("PreviewSurfaceHost bounds and redacts debug output and writes screenshot evidence", async () => {
  const { host, registrations, evidenceRoot } = fixture();
  try {
    const created = await host.create({
      taskId: "session-debug",
      workspaceCapabilityId: "workspace-cap-debug",
      url: "http://127.0.0.1:4999/nonce/",
    });
    const browser = registrations[0];
    const surface = host.surfaces.get(created.preview_session_id);
    for (let index = 0; index < MAX_DEBUG_ENTRIES + 5; index += 1) {
      surface.webContents.emit("console-message", {}, "error", `authorization: bearer-${index}`, 10, "app.js");
    }
    const result = host.consoleEntries({ previewSessionId: created.preview_session_id, taskId: "session-debug", workspaceCapabilityId: "workspace-cap-debug" });
    assert.equal(result.items.length, MAX_DEBUG_ENTRIES);
    assert.equal(result.items.some((item) => item.message.includes("bearer-")), false);
    assert.equal(boundedText("cookie=session-secret"), "cookie=[redacted]");

    const screenshot = await host.captureScreenshot({ previewSessionId: created.preview_session_id, taskId: "session-debug", workspaceCapabilityId: "workspace-cap-debug" });
    assert.match(screenshot.evidence_reference, /^desktop-preview:\/\//u);
    assert.equal(screenshot.size_bytes, 3);
    assert.equal(fs.readdirSync(path.join(evidenceRoot, "session-debug")).length, 1);
    assert.equal(browser.getConsole().length, MAX_DEBUG_ENTRIES);
  } finally {
    await host.closeAll();
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});

test("boundedText redacts credential values through the end of the line", () => {
  assert.equal(
    boundedText("Authorization: Bearer eyJhbGciOi.test-token.payload"),
    "Authorization: [redacted]",
  );
  const cookie = boundedText("Cookie: session=abc123; theme=dark");
  assert.equal(cookie, "Cookie: [redacted]");
  assert.equal(cookie.includes("abc123"), false);
  assert.equal(boundedText("x-api-key: fake-key-123"), "x-api-key: [redacted]");
  assert.equal(boundedText("proxy-authorization: Basic dGVzdA=="), "proxy-authorization: [redacted]");
  // Existing no-space forms must stay redacted.
  assert.equal(boundedText("cookie=session-secret"), "cookie=[redacted]");
  assert.equal(boundedText("authorization: bearer-0"), "authorization: [redacted]");
  // Lines after the credential line are left intact.
  assert.equal(boundedText("token: abc\nstatus ok"), "token: [redacted]\nstatus ok");
});

test("PreviewSurfaceHost keeps only the newly mounted task visible", async () => {
  const { host, contentView, evidenceRoot } = fixture();
  try {
    const first = await host.create({
      taskId: "session-first",
      workspaceCapabilityId: "workspace-cap-first",
      url: "http://127.0.0.1:4101/first/",
    });
    const second = await host.create({
      taskId: "session-second",
      workspaceCapabilityId: "workspace-cap-second",
      url: "http://127.0.0.1:4102/second/",
    });
    host.mount({
      previewSessionId: first.preview_session_id,
      taskId: "session-first",
      workspaceCapabilityId: "workspace-cap-first",
      bounds: { x: 0, y: 0, width: 600, height: 400 },
    });
    host.mount({
      previewSessionId: second.preview_session_id,
      taskId: "session-second",
      workspaceCapabilityId: "workspace-cap-second",
      bounds: { x: 20, y: 30, width: 700, height: 500 },
    });

    assert.equal(contentView.children.length, 1);
    assert.equal(contentView.children[0], host.surfaces.get(second.preview_session_id).view);
    assert.equal(host.state({ previewSessionId: first.preview_session_id, taskId: "session-first", workspaceCapabilityId: "workspace-cap-first" }).mounted, false);
    assert.equal(host.surfaces.get(first.preview_session_id).view.visible, false);
    await host.closeTask("session-first", "wrong-capability");
    assert.equal(host.surfaces.has(first.preview_session_id), true);
    await host.closeTask("session-first", "workspace-cap-first");
    assert.equal(host.surfaces.has(first.preview_session_id), false);
  } finally {
    await host.closeAll();
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});

test("PreviewSurfaceHost does not reuse a same-origin Preview for a different HTML entry", async () => {
  const { host, evidenceRoot } = fixture();
  try {
    const first = await host.create({
      taskId: "session-html",
      workspaceCapabilityId: "workspace-cap-html",
      url: "http://127.0.0.1:4321/nonce/landing.html",
    });
    const second = await host.create({
      taskId: "session-html",
      workspaceCapabilityId: "workspace-cap-html",
      url: "http://127.0.0.1:4321/nonce/legacy.htm",
    });
    assert.equal(first.reused, false);
    assert.equal(second.reused, false);
    assert.notEqual(first.preview_session_id, second.preview_session_id);
    assert.equal(host.surfaces.size, 2);
    assert.equal(host.findReusablePreview({
      taskId: "session-html",
      workspaceCapabilityId: "workspace-cap-html",
      url: "http://127.0.0.1:4321/nonce/landing.html",
    })?.preview_session_id, first.preview_session_id);
  } finally {
    await host.closeAll();
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});
