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
  setZoomFactor(value) { this.zoomFactor = value; }
  getZoomFactor() { return this.zoomFactor || 1; }
  async capturePage() { return { toPNG: () => Buffer.from("png") }; }
}

class FakeView {
  constructor(options) { this.options = options; this.webContents = new FakeWebContents(); }
  setBounds(bounds) { this.bounds = bounds; }
  setVisible(visible) { this.visible = visible; }
}

test("reopening reserves closed history without losing a tab closed during the load", async () => {
  for (const fails of [false, true]) {
    const { host, evidenceRoot } = fixture();
    try {
      const created = await host.create({ taskId: "session-reopen", workspaceCapabilityId: "workspace-cap-1", url: "http://127.0.0.1:4321/" });
      const request = { previewSessionId: created.preview_session_id, taskId: "session-reopen", workspaceCapabilityId: "workspace-cap-1" };
      const second = await host.newTab({ ...request, url: "http://127.0.0.1:4321/second" });
      const third = await host.newTab({ ...request, url: "http://127.0.0.1:4321/third" });
      await host.closeTab({ ...request, tabId: second.active_tab_id });
      const newTab = host.newTab.bind(host);
      let release;
      host.newTab = async input => {
        await new Promise(resolve => { release = resolve; });
        if (fails) throw new Error("Tab load failed");
        return newTab(input);
      };
      const reopening = host.reopenTab(request);
      await host.closeTab({ ...request, tabId: third.active_tab_id });
      release();
      if (fails) await assert.rejects(reopening, /Tab load failed/);
      else await reopening;
      assert.deepEqual(host.requireOwned(request).closedTabs, [
        ...(fails ? ["http://127.0.0.1:4321/second"] : []), "http://127.0.0.1:4321/third",
      ]);
    } finally { await host.closeAll(); fs.rmSync(evidenceRoot, { recursive: true, force: true }); }
  }
});

test("menu posters are bounded and stay in memory without writing screenshot evidence", async () => {
  const { host, evidenceRoot } = fixture();
  try {
    const created = await host.create({ taskId: "session-poster", workspaceCapabilityId: "workspace-cap-1", url: "http://127.0.0.1:4321/" });
    const request = { previewSessionId: created.preview_session_id, taskId: "session-poster", workspaceCapabilityId: "workspace-cap-1", displayOnly: true };
    const poster = await host.captureScreenshot(request);
    assert.equal(poster.poster_url, `data:image/png;base64,${Buffer.from("png").toString("base64")}`);
    assert.deepEqual(fs.readdirSync(evidenceRoot), []);
    await assert.rejects(host.captureScreenshot({ ...request, taskId: "session-other" }), error => error.code === "preview_session_not_found");
  } finally { await host.closeAll(); fs.rmSync(evidenceRoot, { recursive: true, force: true }); }
});

test("shared browser tabs retain the selected page and use one task-scoped login profile", async () => {
  const { host, contentView, registrations, evidenceRoot } = fixture();
  try {
    const created = await host.create({ taskId: "session-tabs", workspaceCapabilityId: "workspace-cap-1", url: "http://127.0.0.1:4321/" });
    const request = { previewSessionId: created.preview_session_id, taskId: "session-tabs", workspaceCapabilityId: "workspace-cap-1" };
    const first = host.requireOwned(request).webContents;
    await host.navigate({ ...request, url: "http://127.0.0.1:4321/board" });
    host.mount({ ...request, bounds: { x: 0, y: 0, width: 640, height: 480 } });
    const second = await host.newTab({ ...request, url: "http://127.0.0.1:4321/settings" });
    assert.equal(second.tabs.length, 2);
    assert.equal(contentView.children.length, 1);
    assert.equal(host.requireOwned(request).webContents.getURL(), "http://127.0.0.1:4321/settings");
    const root = host.requireOwned(request);
    assert.match(root.partition, /^persist:my-mate-task-/u);
    assert.equal(new Set(root.tabs.map(tab => tab.view.options.webPreferences.partition)).size, 1);
    host.switchTab({ ...request, tabId: created.active_tab_id });
    assert.equal(root.webContents, first, "the visible page and automation use the same WebContents");
    assert.equal(first.getURL(), "http://127.0.0.1:4321/board");
    host.unmount(request);
    host.mount({ ...request, bounds: { x: 0, y: 0, width: 640, height: 480 } });
    assert.equal(first.getURL(), "http://127.0.0.1:4321/board", "switching chats must not reload the page");
    assert.equal(registrations[0].getTabs().length, 2);
    const { BrowserCapabilityHost } = require("../src/browser-capability.cjs");
    const modelHost = new BrowserCapabilityHost({ BrowserWindow: class {}, session: {}, app: {} });
    modelHost.registerLocalPreview(registrations[0]);
    const modelRequest = { sessionId: "session-tabs", arguments: { preview_session_id: created.preview_session_id } };
    const modelTabs = await modelHost.execute({ ...modelRequest, capabilityId: "browser_tabs" });
    assert.equal(modelTabs.items.length, 2);
    await modelHost.execute({ ...modelRequest, capabilityId: "browser_switch_tab", arguments: { ...modelRequest.arguments, tab_id: second.active_tab_id } });
    assert.equal(host.requireOwned(request).webContents, contentView.children[0].webContents, "the model controls the visible native tab");
    assert.equal(host.state(request).active_tab_id, second.active_tab_id);
    host.openDevTools(request);
    assert.equal(root.webContents.devTools.mode, "detach");
    host.setZoom({ ...request, zoomFactor: 1.2 });
    assert.equal(root.webContents.getZoomFactor(), 1.2);
    host.switchTab({ ...request, tabId: created.active_tab_id });
    assert.equal(host.state(request).zoom_factor, first.getZoomFactor(), "toolbar reads the selected WebContents; Chromium shares zoom by origin");
    assert.equal(modelHost.requireSession("session-tabs", created.preview_session_id).webContents, contentView.children[0].webContents, "user tab changes select the model's exact WebContents");
    await host.closeTab({ ...request, tabId: second.active_tab_id });
    assert.equal(host.state(request).tabs.length, 1);
    assert.equal(host.state(request).can_reopen_tab, true);
    const reopened = await host.reopenTab(request);
    assert.equal(reopened.tabs.length, 2);
    assert.equal(root.webContents.getURL(), "http://127.0.0.1:4321/settings");
    assert.equal(reopened.can_reopen_tab, false);
    await assert.rejects(host.newTab({ ...request, url: "https://unapproved.example/" }), { code: "preview_navigation_blocked" });
    assert.throws(() => host.switchTab({ ...request, taskId: "session-other", tabId: created.active_tab_id }), { code: "preview_session_not_found" });
  } finally { await host.closeAll(); fs.rmSync(evidenceRoot, { recursive: true, force: true }); }
});

test("shared profile request filters retain each preview group's own origin grant", async () => {
  const { host, partition, evidenceRoot } = fixture();
  try {
    const base = { taskId: "session-grants", workspaceCapabilityId: "workspace-cap-1", allowedOrigin: "http://127.0.0.1:4321" };
    const first = await host.create({ ...base, url: base.allowedOrigin + "/one", allowedOrigins: [base.allowedOrigin] });
    const second = await host.create({ ...base, url: base.allowedOrigin + "/two", allowedOrigins: [base.allowedOrigin, "https://allowed.example"] });
    const request = id => ({ ...base, previewSessionId: id });
    host.requireOwned(request(first.preview_session_id)).webContents.id = 100;
    host.requireOwned(request(second.preview_session_id)).webContents.id = 200;
    const check = id => new Promise(resolve => partition.beforeRequest({ webContentsId: id, url: "https://allowed.example/script.js" }, resolve));
    assert.equal((await check(100)).cancel, true);
    assert.equal((await check(200)).cancel, false);
    await host.close(request(second.preview_session_id));
    assert.equal((await check(100)).cancel, true);
  } finally { await host.closeAll(); fs.rmSync(evidenceRoot, { recursive: true, force: true }); }
});

test("conversation link navigation keeps its full path within the task-owned preview origin", async () => {
  const { host, evidenceRoot } = fixture();
  try {
    const created = await host.create({ taskId: "session-1", workspaceCapabilityId: "workspace-cap-1", url: "http://127.0.0.1:4321/" });
    const request = { previewSessionId: created.preview_session_id, taskId: "session-1", workspaceCapabilityId: "workspace-cap-1" };
    const url = "http://127.0.0.1:4321/board?view=week#today";
    await host.navigate({ ...request, url });
    assert.equal(host.requireOwned(request).webContents.getURL(), url);
    await assert.rejects(host.navigate({ ...request, url: "http://127.0.0.1:4322/" }), { code: "preview_navigation_blocked" });
    await assert.rejects(host.navigate({ ...request, taskId: "session-2", url }), { code: "preview_session_not_found" });
    assert.equal(host.requireOwned(request).webContents.getURL(), url);
  } finally {
    await host.closeAll();
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});

function fixture(options = {}) {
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
    getParentWindow: () => ({ isDestroyed: () => false, contentView, webContents: { getZoomFactor: () => options.zoomFactor ?? 1 } }),
    shell: { openExternal: async (url) => options.openExternal?.(url) },
    evidenceRoot,
    onRegister: (value) => registrations.push(value),
    onEvent: (payload) => options.onEvent?.(payload),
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

test("PreviewSurfaceHost maps Studio CSS bounds to native bounds at the current page zoom", async () => {
  const options = { zoomFactor: 1.25 };
  const { host, contentView, evidenceRoot } = fixture(options);
  try {
    const created = await host.create({ taskId: "session-zoom", workspaceCapabilityId: "workspace-cap-zoom", url: "http://127.0.0.1:4321/" });
    const request = { previewSessionId: created.preview_session_id, taskId: "session-zoom", workspaceCapabilityId: "workspace-cap-zoom", bounds: { x: 120, y: 240, width: 640, height: 480 } };
    host.mount(request);
    assert.deepEqual(contentView.children[0].bounds, { x: 150, y: 300, width: 800, height: 600 });
    host.setViewport({ ...request, mode: "mobile" });
    assert.deepEqual(contentView.children[0].bounds, { x: 355, y: 300, width: 390, height: 600 });
    options.zoomFactor = 1 / 1.2;
    host.setBounds(request);
    assert.deepEqual(contentView.children[0].bounds, { x: 171, y: 200, width: 390, height: 400 });
    host.setViewport({ ...request, mode: "desktop" });
    assert.deepEqual(contentView.children[0].bounds, { x: 100, y: 200, width: 533, height: 400 });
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

test("PreviewSurfaceHost admits every registered origin and blocks the rest", async () => {
  const { host, partition, evidenceRoot } = fixture();
  try {
    const created = await host.create({
      taskId: "session-multi",
      workspaceCapabilityId: "workspace-cap-multi",
      url: "http://127.0.0.1:4321/",
      allowedOrigins: ["http://127.0.0.1:4321", "http://127.0.0.1:4322"],
    });
    const request = { previewSessionId: created.preview_session_id, taskId: "session-multi", workspaceCapabilityId: "workspace-cap-multi" };
    assert.equal(created.allowed_origin, "http://127.0.0.1:4321");
    assert.deepEqual(created.allowed_origins, ["http://127.0.0.1:4321", "http://127.0.0.1:4322"]);

    const allowed = await new Promise((resolve) => partition.beforeRequest({ url: "http://127.0.0.1:4322/api.js" }, resolve));
    const blocked = await new Promise((resolve) => partition.beforeRequest({ url: "http://127.0.0.1:4323/api.js" }, resolve));
    assert.equal(allowed.cancel, false);
    assert.equal(blocked.cancel, true);

    await host.navigate({ ...request, url: "http://127.0.0.1:4322/frame" });
    assert.equal(host.requireOwned(request).webContents.getURL(), "http://127.0.0.1:4322/frame");
    await assert.rejects(host.navigate({ ...request, url: "http://127.0.0.1:4323/frame" }), { code: "preview_navigation_blocked" });

    const surface = host.surfaces.get(created.preview_session_id);
    let prevented = false;
    surface.webContents.emit("will-navigate", { preventDefault: () => { prevented = true; } }, "http://127.0.0.1:4323/escape");
    assert.equal(prevented, true);
    prevented = false;
    surface.webContents.emit("will-navigate", { preventDefault: () => { prevented = true; } }, "http://127.0.0.1:4322/inside");
    assert.equal(prevented, false);

    const expanded = host.addAllowedOrigin({ ...request, origin: "http://127.0.0.1:4323" });
    assert.deepEqual(expanded.allowed_origins, ["http://127.0.0.1:4321", "http://127.0.0.1:4322", "http://127.0.0.1:4323"]);
    const nowAllowed = await new Promise((resolve) => partition.beforeRequest({ url: "http://127.0.0.1:4323/api.js" }, resolve));
    assert.equal(nowAllowed.cancel, false);
    await host.navigate({ ...request, url: "http://127.0.0.1:4323/frame" });
    assert.equal(host.requireOwned(request).webContents.getURL(), "http://127.0.0.1:4323/frame");
    assert.throws(() => host.addAllowedOrigin({ ...request, origin: "file:///etc/passwd" }), { code: "preview_origin_invalid" });
    assert.throws(() => host.addAllowedOrigin({ ...request, origin: "http://user:pass@127.0.0.1:4323" }), { code: "preview_origin_invalid" });
  } finally {
    await host.closeAll();
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});

test("PreviewSurfaceHost refuses a Preview URL outside its registered origin allowlist", async () => {
  const { host, evidenceRoot } = fixture();
  try {
    await assert.rejects(
      () => host.create({
        taskId: "session-allowlist",
        workspaceCapabilityId: "workspace-cap-allowlist",
        url: "http://127.0.0.1:4999/nonce/",
        allowedOrigins: ["http://127.0.0.1:4321", "http://127.0.0.1:4322"],
      }),
      { code: "preview_navigation_blocked" },
    );
    assert.equal(host.surfaces.size, 0);
  } finally {
    await host.closeAll();
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});

test("PreviewSurfaceHost only reuses a surface with an identical origin allowlist", async () => {
  const { host, evidenceRoot } = fixture();
  try {
    const first = await host.create({
      taskId: "session-reuse",
      workspaceCapabilityId: "workspace-cap-reuse",
      url: "http://127.0.0.1:4321/entry.html",
      allowedOrigins: ["http://127.0.0.1:4321"],
    });
    const same = await host.create({
      taskId: "session-reuse",
      workspaceCapabilityId: "workspace-cap-reuse",
      url: "http://127.0.0.1:4321/entry.html",
      allowedOrigins: ["http://127.0.0.1:4321"],
    });
    assert.equal(same.reused, true);
    assert.equal(same.preview_session_id, first.preview_session_id);
    const different = await host.create({
      taskId: "session-reuse",
      workspaceCapabilityId: "workspace-cap-reuse",
      url: "http://127.0.0.1:4321/entry.html",
      allowedOrigins: ["http://127.0.0.1:4321", "http://127.0.0.1:4322"],
    });
    assert.equal(different.reused, false);
    assert.notEqual(different.preview_session_id, first.preview_session_id);
  } finally {
    await host.closeAll();
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});

test("a blocked Preview navigation is reported and can be allowed or opened externally", async () => {
  const opened = [];
  const events = [];
  const { host, evidenceRoot } = fixture({
    openExternal: (url) => opened.push(url),
    onEvent: (payload) => events.push(payload),
  });
  const request = { taskId: "session-1", workspaceCapabilityId: "workspace-cap-1" };
  try {
    const created = await host.create({ ...request, url: "http://127.0.0.1:4321/" });
    const owned = { ...request, previewSessionId: created.preview_session_id };
    const surface = host.requireOwned(owned);
    assert.equal(host.state(owned).blocked_navigation, null);

    let prevented = false;
    surface.webContents.emit("will-navigate", { preventDefault() { prevented = true; } }, "https://elsewhere.example/docs?token=1");
    assert.equal(prevented, true, "the Preview must not navigate outside its allowlist");
    const state = host.state(owned);
    assert.equal(state.blocked_navigation.origin, "https://elsewhere.example");
    assert.equal(state.blocked_navigation.url, "https://elsewhere.example/docs");
    assert.equal(events.at(-1).state.blocked_navigation.url, "https://elsewhere.example/docs", "the Studio is told immediately");

    const external = await host.openExternal({ ...owned, url: "https://elsewhere.example/docs?token=1" });
    assert.deepEqual(opened, ["https://elsewhere.example/docs?token=1"]);
    assert.equal(external.blocked_navigation, null, "opening the link clears the notice");

    surface.webContents.emit("will-navigate", { preventDefault() {} }, "https://elsewhere.example/other");
    assert.equal(host.state(owned).blocked_navigation.origin, "https://elsewhere.example");
    host.addAllowedOrigin({ ...owned, origin: "https://elsewhere.example" });
    assert.equal(host.state(owned).blocked_navigation, null, "allowing the origin resolves the blocked link");

    await assert.rejects(
      () => host.openExternal({ ...owned, url: "file:///C:/Windows/System32/drivers/etc/hosts" }),
      (error) => error?.code === "preview_url_invalid",
    );
    await assert.rejects(
      () => host.openExternal({ ...owned, url: "https://user:secret@elsewhere.example/" }),
      (error) => error?.code === "preview_url_invalid",
    );
  } finally {
    await host.closeAll();
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});
