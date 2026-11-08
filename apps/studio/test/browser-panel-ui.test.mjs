import test from "node:test";
import assert from "node:assert/strict";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
import * as workspaceSnapshot from "../src/workspace-snapshot-model.js";
import { renderTaskFilesEntry } from "../src/task-files-view.js";
import { shouldMountTaskPreview } from "../src/task-workspace-model.js";

function snapshotHarness(globals = {}) {
  return createAppRenderHarness({
    functions: ["applyWorkspaceSnapshot", "unmountEmbeddedPreviewSurface"],
    exclude: ["getWorkspaceRenderSignature", "reconcileWorkspaceSelection", "syncTaskInventoryFromDetail"],
    state: createStudioState({ browserPreview: { expanded: false, panelSize: { width: 760, height: 800 } } }),
    globals: {
      ...workspaceSnapshot,
      getWorkspaceRenderSignature: () => "",
      readMissionProjection: () => null, readMissionSnapshot: () => null,
      readMissionSpec: () => null, readMissionSpecContract: () => null, readMissionView: () => null,
      mergeAgentDelegationSnapshots: (items) => items,
      workspaceReviewController: { syncChangeSet() {} },
      reconcileWorkspaceSelection() {}, syncTaskInventoryFromDetail() {},
      ...globals,
    },
  });
}

test("returning to a known chat restores its browser page, selected tab and panel intent", () => {
  const { fns, state } = snapshotHarness();
  const snapshot = (id) => ({ session: { session_id: id }, browser_sessions: [{ session_id: id, preview_session_id: `preview_${id}`, allowed_origin: "http://127.0.0.1:61038", status: "ready" }] });
  fns.applyWorkspaceSnapshot(snapshot("task-1"));
  Object.assign(state.browserPreview, { expanded: true, url: "http://127.0.0.1:61038/board", activeTabId: "tab-board", tabs: [{ tab_id: "tab-board", title: "Board" }], fullscreen: true });
  state.workspaceDetail = null;
  fns.applyWorkspaceSnapshot(snapshot("task-2"));
  assert.equal(state.browserPreview.expanded, false);
  assert.equal(state.browserPreview.activeTabId, "");
  state.workspaceDetail = null;
  fns.applyWorkspaceSnapshot(snapshot("task-1"));
  assert.equal(state.browserPreview.expanded, true);
  assert.equal(state.browserPreview.fullscreen, false);
  assert.equal(state.browserPreview.url, "http://127.0.0.1:61038/board");
  assert.equal(state.browserPreview.activeTabId, "tab-board");
});

test("workspace refresh and chat return preserve a selected public browser over a background preview", () => {
  const { fns, state } = snapshotHarness();
  const snapshot = id => ({ session: { session_id: id }, browser_sessions: [{ session_id: id, preview_session_id: `preview_${id}`, allowed_origin: "http://127.0.0.1:61038", status: "ready" }] });
  fns.applyWorkspaceSnapshot(snapshot("task-1"));
  Object.assign(state.browserPreview, { source: "browser", previewSessionId: "browser_public", expanded: true, url: "https://example.com/board", activeTabId: "tab-board", status: "ready" });
  fns.applyWorkspaceSnapshot(snapshot("task-1"));
  assert.equal(state.browserPreview.previewSessionId, "browser_public");
  state.workspaceDetail = null;
  fns.applyWorkspaceSnapshot(snapshot("task-2"));
  state.workspaceDetail = null;
  fns.applyWorkspaceSnapshot(snapshot("task-1"));
  assert.equal(state.browserPreview.previewSessionId, "browser_public");
  assert.equal(state.browserPreview.url, "https://example.com/board");
  assert.equal(state.browserPreview.activeTabId, "tab-board");
  assert.equal(state.browserPreview.expanded, true);
  assert.equal(state.browserPreview.mounted, false);
});

test("browser toolbar exposes shared tabs, address and history in the docked pane", () => {
  const state = createStudioState({ workspaceDetail: { session: { session_id: "task-1" } }, browserPreview: {
    taskId: "task-1", previewSessionId: "preview_shared", status: "ready", expanded: true, url: "https://example.com/board", canGoBack: true, canGoForward: false, activeTabId: "tab-two", tabs: [{ tab_id: "preview", title: "Home" }, { tab_id: "tab-two", title: "Board" }],
  } });
  const { fns } = createAppRenderHarness({ functions: ["renderTaskPreviewSurface", "mergeTaskPreviewState", "renderTaskWorkspaceTabs"], state });
  const html = fns.renderTaskPreviewSurface("panel");
  assert.ok(html.includes('data-task-preview-address aria-label="Browser address" value="https://example.com/board"'));
  assert.match(html, /data-action="task-preview-back"[^>]*aria-label="Back"/);
  assert.match(html, /data-action="task-preview-forward"[^>]*disabled/);
  const tabs = fns.renderTaskWorkspaceTabs();
  assert.match(tabs, /aria-selected="true"[^>]*data-action="browser-tab-switch" data-tab-id="tab-two"/);
  assert.match(tabs, /data-action="browser-tab-new"/);
  assert.match(tabs, /data-action="browser-tab-close"/);
  const native = { preview_session_id: "preview_shared", active_tab_id: "preview", tabs: [{ tab_id: "preview", title: "Home" }], can_go_back: false, can_go_forward: true };
  assert.equal(fns.mergeTaskPreviewState(native), true);
  assert.equal(state.browserPreview.activeTabId, "preview");
  assert.equal(state.browserPreview.canGoForward, true);
  assert.equal(fns.mergeTaskPreviewState(structuredClone(native)), false);
});

test("browser panel displays the concrete isolated navigation failure", () => {
  const state = createStudioState({ workspaceDetail: { session: { session_id: "task-1" } }, browserPreview: { source: "browser", taskId: "task-1", previewSessionId: "browser-1", status: "error", error: "browser_fake_ip_resolution_failed: Fake-IP DNS could not be verified.", allowedOrigin: "https://example.com" }, browserControl: { taskId: "task-1", sessions: [{ browser_session_id: "browser-1", embedded: true, shared_surface: true, surface: { preview_session_id: "browser-1", task_id: "task-1", status: "error" } }] } });
  const { fns } = createAppRenderHarness({ functions: ["renderTaskPreviewSurface"], state, globals: { desktopHost: { preview: {} } } });
  const html = fns.renderTaskPreviewSurface("panel");
  assert.match(html, /Browser unavailable/u);
  assert.match(html, /browser_fake_ip_resolution_failed: Fake-IP DNS could not be verified\./u);
});

test("shared browser controls show task ownership, user takeover and retained login scope", () => {
  const state = createStudioState({ workspaceDetail: { session: { session_id: "task-1" } }, browserPreview: { taskId: "task-1", status: "ready", previewSessionId: "preview_shared", fullscreen: true }, browserControl: { taskId: "task-1", sessions: [{ browser_session_id: "preview_shared", paused: true }] } });
  const { fns } = createAppRenderHarness({ functions: ["renderBrowserSessionStrip", "renderTaskBrowserPanel"], state, globals: { window: { innerWidth: 1440, innerHeight: 900 }, desktopHost: { browser: { sessions() {} } } } });
  const html = fns.renderBrowserSessionStrip("panel");
  assert.match(html, /data-browser-owner="task-1"/);
  assert.match(html, /You have control · model paused/);
  assert.match(html, /data-next="resume"/);
  assert.match(html, /Other chats and your system Chrome profile are separate/);
  assert.match(fns.renderTaskBrowserPanel(), /is-fullscreen/);
  assert.match(fns.renderTaskBrowserPanel(), /aria-label="Exit fullscreen"/);
});

test("late browser operation failures and session responses never overwrite another chat", async () => {
  let rejectOperation;
  const state = createStudioState({ workspaceDetail: { session: { session_id: "task-1" } }, browserPreview: { taskId: "task-1", previewSessionId: "preview_one", status: "ready" } });
  state.desktop.workspace = { capabilityId: "workspace-cap-1" };
  const { fns } = createAppRenderHarness({ functions: ["runTaskPreviewOperation", "applyBrowserSessions"], exclude: ["renderTaskWorkspaceSurface"], state, globals: { desktopHost: { preview: { navigate: () => new Promise((_resolve, reject) => { rejectOperation = reject; }) } }, renderTaskWorkspaceSurface() {} } });
  const pending = fns.runTaskPreviewOperation("navigate", { url: "https://example.com" });
  state.workspaceDetail = { session: { session_id: "task-2" } };
  state.browserPreview = { taskId: "task-2", previewSessionId: "preview_two", status: "ready" };
  rejectOperation(new Error("old task failure"));
  await pending;
  assert.equal(state.browserPreview.status, "ready");
  assert.equal(state.browserPreview.originNotice, undefined);
  assert.equal(fns.applyBrowserSessions({ task_id: "task-1", sessions: [{ browser_session_id: "old" }] }, "task-1"), false);
});

test("model-selected browser replaces the previously visible preview in the same task", () => {
  const state = createStudioState({ workspaceDetail: { session: { session_id: "task-1" } }, browserPreview: { taskId: "task-1", previewSessionId: "preview_old", source: "preview", status: "ready", expanded: true } });
  state.browserControl = { taskId: "task-1", sessions: [], modes: ["isolated"], defaultMode: "isolated" };
  const { fns } = createAppRenderHarness({ functions: ["applyBrowserSessions"], state });
  fns.applyBrowserSessions({ task_id: "task-1", active_browser_session_id: "browser_new", sessions: [{ browser_session_id: "browser_new", embedded: true, shared_surface: true, surface: { task_id: "task-1", preview_session_id: "browser_new", source: "browser", status: "ready", url: "https://example.com/", tabs: [{ tab_id: "main" }], active_tab_id: "main" } }] });
  assert.equal(state.browserPreview.previewSessionId, "browser_new");
  assert.equal(state.browserPreview.source, "browser");
  assert.equal(state.browserPreview.expanded, true);
});

test("registering or restoring a service preview never opens the browser panel", () => {
  for (const status of ["loading", "ready"]) {
    const { fns, state } = snapshotHarness();
    const snapshot = { session: { session_id: "task-1" }, browser_sessions: [
      { session_id: "task-1", preview_session_id: "preview_service", allowed_origin: "http://127.0.0.1:61038", status },
    ] };
    fns.applyWorkspaceSnapshot(snapshot);
    assert.equal(state.browserPreview.previewSessionId, "preview_service");
    assert.equal(state.browserPreview.expanded, false, `${status} registration must await a Preview click`);
    state.browserPreview.expanded = true;
    fns.applyWorkspaceSnapshot(snapshot);
    assert.equal(state.browserPreview.expanded, true, "refresh preserves a manually opened panel");
    fns.applyWorkspaceSnapshot({ ...snapshot, browser_sessions: snapshot.browser_sessions.map((item) => ({ ...item, status: "closed" })) });
    assert.equal(state.browserPreview.expanded, false, "stopping the service closes its panel");
    assert.equal(state.browserPreview.status, "closed");
    state.browserPreview.expanded = true;
    state.browserPreview.allowedOrigins = ["http://127.0.0.1:61038", "https://example.com"];
    state.browserPreview.allowOriginOpen = true;
    state.browserPreview.originNotice = { kind: "success", message: "Allowed https://example.com" };
    state.workspaceDetail = null;
    fns.applyWorkspaceSnapshot({ session: { session_id: "task-2" }, browser_sessions: [] });
    assert.equal(state.browserPreview.expanded, false, "switching tasks clears the previous panel intent");
    fns.applyWorkspaceSnapshot({ session: { session_id: "task-2" }, browser_sessions: [
      { session_id: "task-2", preview_session_id: "preview_other", allowed_origin: "http://127.0.0.1:61039", status: "ready" },
    ] });
    assert.deepEqual(Array.from(state.browserPreview.allowedOrigins), ["http://127.0.0.1:61039"], "the new preview starts with its own origins");
    assert.equal(state.browserPreview.allowOriginOpen, false);
    assert.equal(state.browserPreview.originNotice, null);
  }
});

test("restoring a mounted native preview detaches it while the panel awaits a click", async () => {
  const requests = [];
  const { fns, state } = snapshotHarness({ desktopHost: { preview: { unmount: async (input) => requests.push(input) } } });
  state.desktop.workspace = { capabilityId: "workspace-cap-1" };
  fns.applyWorkspaceSnapshot({ session: { session_id: "task-1" }, browser_sessions: [
    { session_id: "task-1", preview_session_id: "preview_service", allowed_origin: "http://127.0.0.1:61038", status: "ready", mount_status: "mounted" },
  ] });
  await fns.unmountEmbeddedPreviewSurface();
  assert.equal(state.browserPreview.expanded, false);
  assert.equal(requests.length, 1, "the old native page must be detached after renderer refresh");
  assert.equal(requests[0].previewSessionId, "preview_service");
  assert.equal(requests[0].taskId, "task-1");
  assert.equal(requests[0].workspaceCapabilityId, "workspace-cap-1");
});

test("the header has no Preview button and selection shows active loading, ready or error pages", () => {
  for (const status of [undefined, "idle", "loading", "ready", "error", "stale", "crashed", "closed"]) {
    const state = createStudioState({
      workspaceDetail: { session: { session_id: "task-1" } },
      browserPreview: { taskId: "task-1", previewSessionId: status ? "preview_service" : "", status, expanded: false },
    });
    const { fns } = createAppRenderHarness({
      functions: ["renderTaskFilesHeaderEntry", "selectTaskWorkbenchRailTab"], state,
      exclude: ["buildTaskResultItems", "taskRailIsCollapsed"],
      globals: {
        buildTaskResultItems: () => ({ resultItems: [] }), taskRailIsCollapsed: () => true,
        renderTaskFilesEntry,
        taskWorkbenchModel: { setActiveSession() {}, selectView() {}, openView: async () => {} },
      },
    });
    const html = fns.renderTaskFilesHeaderEntry(state.workspaceDetail);
    assert.doesNotMatch(html, /browser-panel-open|>Preview</, status);
    assert.doesNotMatch(html, />Browser</);
    fns.selectTaskWorkbenchRailTab("preview");
    assert.equal(state.browserPreview.expanded, ["loading", "ready", "error"].includes(status), status);
  }
});

test("the Preview toolbar can add another origin from the docked panel and the rail", () => {
  for (const location of ["panel", "rail"]) {
    const state = createStudioState({
      workspaceDetail: { session: { session_id: "task-1" } },
      browserPreview: {
        previewSessionId: "preview_service",
        taskId: "task-1",
        allowedOrigin: "http://127.0.0.1:61038",
        allowedOrigins: ["http://127.0.0.1:61038"],
        allowOriginOpen: false,
        menuOpen: true,
        originNotice: null,
        url: "http://127.0.0.1:61038",
        status: "ready",
        error: null,
        viewport: "desktop",
        expanded: false,
        panelSize: { width: 760, height: 800 },
        debugOpen: false,
        consoleItems: [],
        networkItems: [],
        consoleErrors: 0,
        consoleWarnings: 0,
        networkFailures: 0,
      },
    });
    const { fns } = createAppRenderHarness({ functions: ["renderTaskPreviewSurface"], state });
    const html = fns.renderTaskPreviewSurface(location);
    assert.match(html, /data-action="task-preview-allow-origin"/u, `${location} must expose the origin control`);
    assert.match(html, /role="menuitem" data-action="task-preview-allow-origin"/u, location);
    assert.doesNotMatch(html, /task-preview-origin-row/u, "the input row stays closed until requested");
  }
});

test("allow-origin outcomes are visible instead of vanishing", () => {
  const base = {
    workspaceDetail: { session: { session_id: "task-1" } },
    browserPreview: {
      previewSessionId: "preview_service",
      taskId: "task-1",
      allowedOrigin: "http://127.0.0.1:61038",
      allowOriginOpen: true,
      originNotice: { kind: "error", message: "Preview origin was not allowed." },
      status: "ready",
      expanded: false,
      panelSize: { width: 760, height: 800 },
      consoleItems: [],
      networkItems: [],
    },
  };
  const { fns } = createAppRenderHarness({ functions: ["renderTaskPreviewSurface"], state: createStudioState(base) });
  const html = fns.renderTaskPreviewSurface("panel");
  assert.match(html, /task-preview-origin-feedback is-error/u);
  assert.match(html, /Preview origin was not allowed\./u);
  assert.match(html, /data-task-preview-origin-input/u, "the input stays open so the user can retry");
});

test("browser dimensions fit the window, including small screens", () => {
  const { fns } = createAppRenderHarness({ functions: ["browserPanelSize"], state: createStudioState() });
  const size = (...args) => JSON.parse(JSON.stringify(fns.browserPanelSize(...args)));
  assert.deepEqual(size({ width: 900, height: 700 }, 1440, 1000), { width: 900, height: 700 });
  assert.deepEqual(size({ width: 2000, height: 2000 }, 1024, 768), { width: 992, height: 640 });
  assert.deepEqual(size({ width: 100, height: 100 }, 1440, 900), { width: 360, height: 280 });
  assert.deepEqual(size({ width: 760, height: 800 }, 320, 568), { width: 288, height: 440 });
});

test("conversation service links open the right panel at the linked path", () => {
  const state = createStudioState({
    workspaceDetail: { session: { session_id: "task-1" }, browser_sessions: [
      { session_id: "task-1", preview_session_id: "preview_service", allowed_origin: "http://127.0.0.1:61038", status: "ready" },
    ] },
    browserPreview: { expanded: false },
  });
  const opened = [], navigated = [];
  const { fns } = createAppRenderHarness({
    functions: ["openConversationPreviewLink"], state,
    exclude: ["openTaskActivityRail", "runTaskPreviewOperation"],
    globals: {
      URL, desktopHost: { preview: { navigate() {} } },
      openTaskActivityRail: (tab) => { opened.push(tab); state.browserPreview.expanded = true; },
      runTaskPreviewOperation: async (...args) => navigated.push(args),
    },
  });
  let prevented = 0;
  const click = (href, options = {}) => fns.openConversationPreviewLink({
    target: { closest: (selector) => selector === ".conversation-markdown a[href]" ? { href } : null },
    preventDefault: () => prevented++, ...options,
  });
  assert.equal(click("http://127.0.0.1:61038/board?view=week#today"), true);
  assert.equal(prevented, 1);
  assert.equal(state.browserPreview.previewSessionId, "preview_service");
  assert.equal(state.browserPreview.expanded, true);
  assert.deepEqual(opened, ["preview"]);
  assert.equal(navigated[0][0], "navigate");
  assert.equal(navigated[0][1].url, "http://127.0.0.1:61038/board?view=week#today");
  for (const href of ["https://example.com/", "http://127.0.0.1:61039/", "http://127.0.0.1:61038.evil.example/", "javascript:alert(1)"]) {
    assert.equal(click(href), false, href);
  }
  assert.equal(click("http://127.0.0.1:61038/", { ctrlKey: true }), false);
  state.browserPreview.status = "closed";
  state.workspaceDetail.browser_sessions[0].status = "closed";
  assert.equal(click("http://127.0.0.1:61038/"), false);
  assert.equal(prevented, 1);
});

test("newly allowed conversation links open the embedded browser only for their task", async () => {
  const origin = "http://127.0.0.1:61038";
  const state = createStudioState({
    workspaceDetail: { session: { session_id: "task-1" } },
    browserPreview: { taskId: "task-1", previewSessionId: "preview_service", allowedOrigin: origin, allowedOrigins: [origin], status: "ready" },
  });
  state.desktop.workspace = { capabilityId: "workspace-cap-1" };
  const opened = [], navigated = [];
  const native = { preview_session_id: "preview_service", allowed_origin: origin, allowed_origins: [origin, "https://example.com"], status: "ready" };
  const { fns } = createAppRenderHarness({
    functions: ["allowTaskPreviewOrigin", "openConversationPreviewLink"], state,
    exclude: ["openTaskActivityRail", "renderTaskWorkspaceSurface"],
    globals: {
      URL,
      desktopHost: { preview: {
        allowOrigin: async () => structuredClone(native),
        navigate: async (request) => { navigated.push(request); return structuredClone(native); },
      } },
      openTaskActivityRail: (tab) => opened.push(tab),
      renderTaskWorkspaceSurface() {},
    },
  });
  await fns.allowTaskPreviewOrigin("https://example.com");
  let prevented = 0;
  const click = (href) => fns.openConversationPreviewLink({
    target: { closest: () => ({ href }) }, preventDefault: () => prevented++,
  });
  const url = "https://example.com/review?view=week#today";
  assert.equal(click(url), true);
  assert.equal(prevented, 1);
  assert.deepEqual(opened, ["preview"]);
  assert.equal(navigated[0].url, url);
  assert.equal(navigated[0].taskId, "task-1");
  assert.equal(navigated[0].workspaceCapabilityId, "workspace-cap-1");
  for (const href of ["https://example.com.evil.test/", "http://example.com/", "https://example.com:8443/", "javascript:alert(1)"]) {
    assert.equal(click(href), false, href);
  }
  state.workspaceDetail = { session: { session_id: "task-2" }, browser_sessions: [
    { session_id: "task-2", preview_session_id: "preview_other", allowed_origin: "http://127.0.0.1:61039", status: "ready" },
  ] };
  assert.equal(click(url), false, "another task must not inherit the previous allowlist");
  assert.equal(prevented, 1);
});

test("the Browser tab returns from workflow inspection without starting a service", () => {
  const state = createStudioState({
    workspaceDetail: { session: { session_id: "task-1" } },
    browserPreview: { taskId: "task-1", previewSessionId: "preview_service", status: "ready" },
    workflowPreview: { embedded: true, sessionId: "task-1", dagId: "workflow-1" },
  });
  const calls = [];
  const { fns } = createAppRenderHarness({
    functions: ["openConversationBrowser"], state,
    exclude: ["openTaskActivityRail", "stopWorkflowPreviewPolling", "buildStudioLocationState"],
    globals: {
      openTaskActivityRail: (tab) => calls.push(tab),
      stopWorkflowPreviewPolling: () => calls.push("stop-polling"),
      buildStudioLocationState() {},
    },
  });
  assert.equal(fns.openConversationBrowser(), true);
  assert.equal(state.workflowPreview, null);
  assert.deepEqual(calls, ["stop-polling", "preview"]);
  state.browserPreview.status = "closed";
  assert.equal(fns.openConversationBrowser(), false);
  assert.equal(calls.length, 2);
});

test("browser opens as a docked pane with a width divider and one native page slot", () => {
  const state = createStudioState({ browserPreview: { expanded: true, viewport: "desktop", sizeOpen: true, panelSize: { width: 760, height: 700 } } });
  const { fns } = createAppRenderHarness({
    functions: ["renderTaskBrowserPanel"], state,
    exclude: ["activeTaskPreview"],
    globals: { activeTaskPreview: () => ({ status: "ready", allowedOrigin: "http://127.0.0.1:61038" }), window: { innerWidth: 1440, innerHeight: 1000 }, desktopHost: { preview: {} } },
  });
  const html = fns.renderTaskBrowserPanel();
  assert.match(html, /aria-label="Browser"/);
  assert.match(html, /data-browser-panel-resize="width"/);
  assert.doesNotMatch(html, /data-browser-panel-resize="both"/);
  assert.match(html, /aria-label="Browser width"/);
  assert.doesNotMatch(html, /aria-label="Browser height"/);
  assert.match(html, /data-browser-panel-dimension="width" value="760"/);
  assert.equal((html.match(/data-task-preview-slot/g) || []).length, 1);
  assert.match(html, /127\.0\.0\.1:61038/);
});

test("native mount notifications do not request another UI render when visible state is unchanged", () => {
  const origins = ["http://127.0.0.1:61038", "https://example.com"];
  const state = createStudioState({ browserPreview: { previewSessionId: "preview_panel", url: origins[0], allowedOrigin: origins[0], allowedOrigins: origins, status: "ready", error: null, viewport: "desktop", consoleErrors: 0, consoleWarnings: 0, networkFailures: 0 } });
  const { fns } = createAppRenderHarness({ functions: ["mergeTaskPreviewState"], state });
  const native = { preview_session_id: "preview_panel", allowed_origins: [...origins], status: "ready", viewport: "desktop", mounted: true };
  assert.equal(fns.mergeTaskPreviewState(native), false);
  assert.equal(fns.mergeTaskPreviewState(structuredClone(native)), false, "IPC clones must not count as a visible change");
  assert.equal(fns.mergeTaskPreviewState({ ...native, allowed_origins: [...origins], mounted: false }), false);
  assert.equal(fns.mergeTaskPreviewState({ ...native, status: "loading" }), true);
  assert.equal(state.browserPreview.status, "loading");
  assert.equal(fns.mergeTaskPreviewState({ ...native, preview_session_id: "preview_other" }), false);
  assert.equal(state.browserPreview.status, "loading");
  assert.equal(fns.mergeTaskPreviewState({ ...native, allowed_origins: [origins[0]], status: "loading" }), true, "removing an allowed origin is a real change");
  assert.equal(fns.mergeTaskPreviewState({ ...native, status: "loading" }), true, "adding an allowed origin is a real change");
  assert.equal(fns.mergeTaskPreviewState({ ...native, allowed_origins: [...origins], status: "loading" }), false);
});

test("cloned native mount events settle without remounting the browser", async () => {
  const origin = "http://127.0.0.1:61038";
  const state = createStudioState({
    workspaceDetail: { session: { session_id: "task-1" } },
    browserPreview: {
      previewSessionId: "preview_service", taskId: "task-1", allowedOrigin: origin, allowedOrigins: [origin],
      url: `${origin}/`, status: "ready", expanded: true, viewport: "desktop", error: null,
      consoleErrors: 0, consoleWarnings: 0, networkFailures: 0,
    },
  });
  state.desktop.workspace = { capabilityId: "workspace-cap-1" };
  const slot = { getBoundingClientRect: () => ({ left: 100, top: 100, width: 760, height: 700, right: 860, bottom: 800 }) };
  const native = { preview_session_id: "preview_service", allowed_origin: origin, allowed_origins: [origin], url: `${origin}/`, status: "ready", viewport: "desktop" };
  let mounts = 0, unmounts = 0, renders = 0, harness;
  const notify = (mounted) => {
    const result = structuredClone({ ...native, mounted });
    if (harness.fns.mergeTaskPreviewState(result)) {
      renders++;
      if (renders < 6) void harness.fns.syncEmbeddedPreviewSurface();
    }
    return result;
  };
  harness = createAppRenderHarness({
    functions: ["syncEmbeddedPreviewSurface", "mergeTaskPreviewState"], state,
    globals: {
      document: { querySelector: (selector) => selector === "[data-task-preview-slot]" ? slot : null },
      PREVIEW_BLOCKING_OVERLAY_SELECTOR: "dialog", browserPanelResize: null,
      embeddedPreviewSyncVersion: 0, embeddedPreviewSyncQueue: Promise.resolve(),
      previewObservedSlot: slot, previewSlotResizeObserver: null,
      shouldMountTaskPreview,
      desktopHost: { preview: {
        mount: async () => { mounts++; return notify(true); },
        unmount: async () => { unmounts++; return notify(false); },
        setBounds: async () => structuredClone(native),
      } },
    },
  });
  await harness.fns.syncEmbeddedPreviewSurface();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mounts, 1, "an unchanged native event must not restart the mount queue");
  assert.equal(unmounts, 0);
  assert.equal(renders, 0);
  assert.equal(state.browserPreview.mounted, true);
});

test("Task browsers surface mode, page, pause, tabs, idle time, and revocable sites", () => {
  const state = createStudioState({
    workspaceDetail: { session: { session_id: "task-1" } },
    browserControl: {
      taskId: "task-1",
      loading: false,
      error: "",
      modes: ["isolated", "chrome", "edge"],
      defaultMode: "chrome",
      sessions: [
        {
          browser_session_id: "browser-1",
          mode: "chrome",
          title: "Cart",
          url: "https://shop.example/cart",
          paused: true,
          tab_count: 2,
          idle_ms: 61_000,
          sites: ["https://shop.example", "https://pay.example"],
        },
      ],
    },
  });
  const { fns } = createAppRenderHarness({
    functions: ["renderBrowserSessionStrip"],
    state,
    globals: { desktopHost: { browser: { sessions: async () => ({}) } } },
  });
  const html = fns.renderBrowserSessionStrip("rail");
  assert.match(html, /aria-label="Task browsers"/);
  assert.match(html, /browser-session-mode">Chrome</u);
  assert.match(html, /<strong title="Cart">Cart<\/strong>/u);
  assert.match(html, /https:\/\/shop\.example\/cart/u);
  assert.match(html, /Paused for you/u);
  assert.match(html, /data-action="browser-session-toggle" data-session-id="browser-1" data-next="resume"/u);
  assert.match(html, /Resume for the Task/u);
  assert.match(html, /2 tabs/u);
  assert.match(html, /Idle 1m/u);
  assert.match(html, /data-action="browser-session-revoke" data-session-id="browser-1" data-origin="https:\/\/pay\.example"/u);
  assert.match(html, /<option value="chrome" selected>Chrome<\/option>/u);
  assert.match(html, /data-action="browser-sessions-refresh"/u);
  assert.match(html, /data-action="browser-session-close" data-session-id="browser-1"/u);
  assert.doesNotMatch(html, /Take control/u, "a paused browser offers Resume, not Take control");
});

test("Task browsers collapse out of the rail when idle and explain an empty panel", () => {
  const base = {
    workspaceDetail: { session: { session_id: "task-1" } },
    browserControl: { taskId: "task-1", sessions: [], modes: ["isolated"], defaultMode: "isolated", error: "" },
  };
  const { fns } = createAppRenderHarness({
    functions: ["renderBrowserSessionStrip"],
    state: createStudioState(base),
    globals: { desktopHost: { browser: { sessions: async () => ({}) } } },
  });
  assert.equal(fns.renderBrowserSessionStrip("rail"), "", "an idle Task keeps the rail clean");
  assert.match(fns.renderBrowserSessionStrip("panel"), /No browser is open for this Task yet\./u);

  const withoutDesktop = createAppRenderHarness({
    functions: ["renderBrowserSessionStrip"],
    state: createStudioState(base),
    globals: { desktopHost: null },
  });
  assert.equal(withoutDesktop.fns.renderBrowserSessionStrip("panel"), "", "the web build never claims Desktop browser control");
});

test("a blocked Preview navigation offers allow, open externally, and dismiss", () => {
  const state = createStudioState({
    workspaceDetail: { session: { session_id: "task-1" } },
    browserPreview: {
      previewSessionId: "preview_service",
      taskId: "task-1",
      allowedOrigin: "http://127.0.0.1:61038",
      status: "ready",
      expanded: true,
      panelSize: { width: 760, height: 800 },
      consoleItems: [],
      networkItems: [],
      blockedNavigation: {
        url: "https://docs.example/guide?from=preview",
        origin: "https://docs.example",
        at: "2026-10-22T10:00:00.000Z",
      },
    },
  });
  const { fns } = createAppRenderHarness({
    functions: ["renderTaskPreviewSurface"],
    state,
    globals: { desktopHost: { preview: {} } },
  });
  const html = fns.renderTaskPreviewSurface("panel");
  assert.match(html, /class="task-preview-blocked"/u);
  assert.match(html, /A link left the Preview/u);
  assert.match(html, /https:\/\/docs\.example\/guide\?from=preview/u);
  assert.match(html, /data-action="task-preview-allow-blocked-origin">Allow https:\/\/docs\.example</u);
  assert.match(html, /data-action="task-preview-open-blocked-external">Open in my browser/u);
  assert.match(html, /data-action="task-preview-blocked-dismiss"/u);
});
