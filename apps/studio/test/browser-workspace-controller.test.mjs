import test from "node:test";
import assert from "node:assert/strict";
import { createBrowserWorkspace } from "../src/browser-workspace.js";

function controller() {
  const pending = Promise.withResolvers();
  const state = {
    selectedSessionId: "task-a",
    workspaceDetail: { session: { session_id: "task-a" } },
    desktop: { workspace: { capabilityId: "cap-a" } },
    browserPreview: { taskId: "task-a", previewSessionId: "page-a", status: "ready", expanded: true,
      blockedNavigation: { url: "https://example.com/" }, allowOriginOpen: true },
    ui: { taskRailTab: "preview" },
  };
  let renders = 0;
  const workspace = createBrowserWorkspace({ state,
    desktopHost: { preview: Object.fromEntries(["allowOrigin", "console", "networkFailures", "close", "openBlocked"]
      .map(name => [name, () => pending.promise])) },
    renderTaskWorkspaceSurface: () => { renders++; },
  });
  return { state, workspace, pending, renders: () => renders };
}

test("browser data operations ignore responses after changing only the loading task", async () => {
  const pending = Promise.withResolvers();
  const state = { selectedSessionId: 'task-a', workspaceDetail: { session: { session_id: 'task-a' } }, desktop: { workspace: { capabilityId: 'cap-a' } }, browserPreview: { taskId: 'task-a', url: 'https://example.com' }, browserControl: {} };
  let renders = 0;
  const workspace = createBrowserWorkspace({ state, desktopHost: { browser: { workspaceData: () => pending.promise } }, renderTaskWorkspaceSurface: () => { renders++; } });
  assert.equal(workspace.handleBrowserWorkspaceAction('browser-data-status', {}), true);
  state.workspaceLoadingSessionId = 'task-b';
  const expected = structuredClone(state);
  pending.resolve({ task_id: 'task-a', retain: false, sessions: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(state, expected);
  assert.equal(renders, 0);
});

const actions = [
  workspace => workspace.allowTaskPreviewOrigin("https://example.com"),
  workspace => workspace.refreshTaskPreviewDebug(),
  workspace => workspace.closeTaskPreview(),
  workspace => workspace.openBlockedNavigationExternally(),
];

test("late browser results and failures cannot modify another task or workspace", async () => {
  for (const action of actions) {
    for (const fail of [false, true]) {
      for (const switchTask of [false, true]) {
        const h = controller();
        const running = action(h.workspace);
        if (switchTask) {
          h.state.selectedSessionId = "task-b";
          h.state.workspaceDetail = { session: { session_id: "task-b" } };
          h.state.browserPreview = { taskId: "task-b", previewSessionId: "page-b", status: "ready", expanded: true };
        }
        h.state.desktop.workspace = { capabilityId: "cap-b" };
        const expected = structuredClone(h.state);
        if (fail) h.pending.reject(new Error("old page operation failed"));
        else h.pending.resolve({ preview_session_id: "page-a", items: [{ message: "old page" }] });
        await running;
        assert.deepEqual(h.state, expected);
        assert.equal(h.renders(), 0);
      }
    }
  }
});

test("failed browser close preserves the page and offers a visible retryable error", async () => {
  const h = controller();
  const running = h.workspace.closeTaskPreview();
  h.pending.reject(new Error("native browser could not close"));
  await running;
  assert.equal(h.state.browserPreview.previewSessionId, "page-a");
  assert.equal(h.state.browserPreview.expanded, true);
  assert.equal(h.state.ui.taskRailTab, "preview");
  assert.match(h.state.browserPreview.originNotice.message, /could not close/);
  assert.equal(h.renders(), 1);
});

test("browser responses cannot cross tasks that share the same workspace capability", async () => {
  for (const action of actions) {
    for (const fail of [false, true]) {
      const h = controller();
      const running = action(h.workspace);
      h.state.selectedSessionId = "task-b";
      h.state.workspaceDetail = { session: { session_id: "task-b" } };
      h.state.browserPreview = { taskId: "task-b", previewSessionId: "page-b", status: "ready", expanded: true };
      const expected = structuredClone(h.state);
      if (fail) h.pending.reject(new Error("old task operation failed"));
      else h.pending.resolve({ preview_session_id: "page-a", items: [] });
      await running;
      assert.deepEqual(h.state, expected);
      assert.equal(h.renders(), 0);
    }
  }
});

test("browser replies are ignored while a different selected task is still loading its snapshot", async () => {
  for (const action of actions) {
    for (const fail of [false, true]) {
      const h = controller();
      const running = action(h.workspace);
      h.state.selectedSessionId = "task-b";
      h.state.workspaceLoadingSessionId = "task-b";
      const expected = structuredClone(h.state);
      if (fail) h.pending.reject(new Error("old task operation failed"));
      else h.pending.resolve({ preview_session_id: "page-a", items: [] });
      await running;
      assert.deepEqual(h.state, expected);
      assert.equal(h.renders(), 0);
    }
  }
});

test("closing the final browser tab keeps the page visible if native close fails", async () => {
  const h = controller();
  h.state.ui.taskRailCollapsed = true;
  h.state.browserPreview.tabs = [{ tab_id: "tab-a" }];
  assert.equal(h.workspace.handleBrowserWorkspaceAction("browser-tab-close", { dataset: { tabId: "tab-a" } }), true);
  h.pending.reject(new Error("native close failed"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.state.browserPreview.previewSessionId, "page-a");
  assert.equal(h.state.browserPreview.expanded, true);
  assert.match(h.state.browserPreview.originNotice.message, /native close failed/);
  assert.equal(h.renders(), 1);
});

test("closing the final browser tab clears the page after native close succeeds", async () => {
  const h = controller();
  h.state.ui.taskRailCollapsed = true;
  h.state.browserPreview.tabs = [{ tab_id: "tab-a" }];
  assert.equal(h.workspace.handleBrowserWorkspaceAction("browser-tab-close", { dataset: { tabId: "tab-a" } }), true);
  assert.equal(h.state.browserPreview.expanded, true);
  h.pending.resolve({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.state.browserPreview.previewSessionId, "");
  assert.equal(h.state.browserPreview.expanded, false);
  assert.equal(h.state.browserPreview.status, "closed");
  assert.equal(h.state.browserPreview.originNotice, null);
  assert.equal(h.renders(), 1);
});

test("browser session controls and site revocation ignore receipts after a task or workspace switch", async () => {
  for (const action of ["pause", "revokeSite", "sessions"]) {
    for (const fail of [false, true]) {
      for (const changed of ["task", "workspace"]) {
        const pending = Promise.withResolvers();
        const state = { selectedSessionId: "task-a", workspaceDetail: { session: { session_id: "task-a" } },
          desktop: { workspace: { capabilityId: "cap-a" } },
          browserControl: { taskId: "task-a", sessions: [], loading: false, error: null },
          browserPreview: { taskId: "task-a", previewSessionId: "page-a", status: "ready" }, ui: {}, notice: null };
        let renders = 0, refreshes = 0;
        const workspace = createBrowserWorkspace({ state, desktopHost: { browser: {
          pause: () => pending.promise, revokeSite: () => pending.promise,
          sessions: () => { refreshes++; return pending.promise; },
        } }, renderTaskWorkspaceSurface: () => { renders++; } });
        const session = { browser_session_id: "page-a" };
        const running = action === "pause" ? workspace.controlBrowserSession(action, session)
          : action === "revokeSite" ? workspace.revokeBrowserSite(session, "https://example.com")
          : workspace.refreshBrowserSessions();
        if (changed === "task") {
          state.selectedSessionId = "task-b";
          state.workspaceDetail = { session: { session_id: "task-b" } };
          state.browserControl = { taskId: "task-b", sessions: [], loading: true };
        } else state.desktop.workspace = { capabilityId: "cap-b" };
        const expected = structuredClone(state), expectedRefreshes = refreshes;
        if (fail) pending.reject(new Error("old browser control failed"));
        else pending.resolve({ task_id: "task-a", sessions: [{ browser_session_id: "old-page" }] });
        await running;
        assert.deepEqual(state, expected);
        assert.equal(renders, 0);
        assert.equal(refreshes, expectedRefreshes);
      }
    }
  }
});

test("a preview started in one task cannot open inside a subsequently selected task", async () => {
  for (const fail of [false, true]) {
    const pending = Promise.withResolvers();
    const state = { selectedSessionId: "task-a", workspaceDetail: { session: { session_id: "task-a" } },
      desktop: { workspace: { capabilityId: "cap-a" }, error: null }, ui: {},
      browserPreview: { taskId: "task-a", previewSessionId: "page-a", status: "ready" } };
    let renders = 0;
    const workspace = createBrowserWorkspace({ state, desktopHost: { workspace: { preview: () => pending.promise } },
      render: () => { renders++; } });
    const running = workspace.previewDesktopWorkspaceSite("index.html");
    state.selectedSessionId = "task-b";
    state.workspaceDetail = { session: { session_id: "task-b" } };
    state.browserPreview = { taskId: "task-b", previewSessionId: "page-b", status: "ready" };
    const expected = structuredClone(state), initialRenders = renders;
    if (fail) pending.reject(new Error("old preview launch failed"));
    else pending.resolve({ preview_session_id: "page-a-new", allowed_origin: "https://example.com", url: "https://example.com" });
    await running;
    assert.deepEqual(state, expected);
    assert.equal(renders, initialRenders);
  }
});

test("a pending project selection does not launch a preview for a different task", async () => {
  const pending = Promise.withResolvers();
  const state = { selectedSessionId: "task-a", workspaceDetail: { session: { session_id: "task-a" } },
    desktop: { workspace: { capabilityId: "cap-a", projectId: "project-a" }, error: null }, ui: {},
    browserPreview: { taskId: "task-a", previewSessionId: "page-a", status: "ready" } };
  let launches = 0, renders = 0;
  const workspace = createBrowserWorkspace({ state, selectDesktopProject: () => pending.promise,
    desktopHost: { workspace: { preview: () => { launches++; return {}; } } }, render: () => { renders++; } });
  const running = workspace.previewDesktopWorkspaceSite("index.html", "project-target");
  state.selectedSessionId = "task-b";
  state.workspaceDetail = { session: { session_id: "task-b" } };
  state.desktop.workspace = { capabilityId: "cap-target", projectId: "project-target" };
  const expected = structuredClone(state), initialRenders = renders;
  pending.resolve();
  await running;
  assert.equal(launches, 0);
  assert.equal(renders, initialRenders);
  assert.deepEqual(state, expected);
});

test("late native mount and resize results cannot change another task or workspace", async () => {
  const previousDocument = globalThis.document;
  const slot = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }) };
  globalThis.document = { querySelector: selector => selector === "[data-task-preview-slot]" ? slot : null };
  try {
    for (const operation of ["mount", "setBounds"]) {
      for (const fail of [false, true]) {
        for (const changed of ["task", "workspace"]) {
          const pending = Promise.withResolvers(), started = Promise.withResolvers();
          const state = { selectedSessionId: "task-a", workspaceDetail: { session: { session_id: "task-a" } },
            desktop: { workspace: { capabilityId: "cap-a" } },
            browserPreview: { taskId: "task-a", previewSessionId: "page-a", status: "ready",
              ...(operation === "setBounds" ? { mounted: true, mountedTaskId: "task-a", mountedPreviewSessionId: "page-a" } : {}) } };
          const workspace = createBrowserWorkspace({ state, isBrowserPanelResizing: () => false,
            desktopHost: { preview: { [operation]: () => { started.resolve(); return pending.promise; }, unmount: async () => {} } } });
          const running = workspace.syncEmbeddedPreviewSurface();
          await started.promise;
          if (changed === "task") {
            state.selectedSessionId = "task-b";
            state.workspaceDetail = { session: { session_id: "task-b" } };
            state.browserPreview = { taskId: "task-b", previewSessionId: "page-b", status: "ready" };
          } else state.desktop.workspace = { capabilityId: "cap-b" };
          const expected = structuredClone(state);
          if (fail) pending.reject(new Error("old native surface failed"));
          else pending.resolve({ preview_session_id: "page-a", status: "ready" });
          await running;
          assert.deepEqual(state, expected);
        }
      }
    }
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("a layout update during native mount keeps the same browser attached", async () => {
  const previousDocument = globalThis.document;
  const slot = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }) };
  globalThis.document = { querySelector: selector => selector === "[data-task-preview-slot]" ? slot : null };
  try {
    const pending = Promise.withResolvers(), started = Promise.withResolvers();
    const state = { selectedSessionId: "task-a", workspaceDetail: { session: { session_id: "task-a" } },
      desktop: { workspace: { capabilityId: "cap-a" } },
      browserPreview: { taskId: "task-a", previewSessionId: "page-a", status: "ready", viewport: "desktop" } };
    let mounts = 0, unmounts = 0;
    const workspace = createBrowserWorkspace({ state, isBrowserPanelResizing: () => false,
      renderTaskWorkspaceSurface: () => {}, desktopHost: { preview: {
        mount: () => { mounts++; started.resolve(); return pending.promise; },
        unmount: async () => { unmounts++; },
        setBounds: async () => ({}),
      } } });
    const first = workspace.syncEmbeddedPreviewSurface();
    await started.promise;
    const layoutUpdate = workspace.syncEmbeddedPreviewSurface();
    pending.resolve({ preview_session_id: "page-a", status: "ready" });
    await Promise.all([first, layoutUpdate]);
    assert.equal(unmounts, 0, "a newer layout pass must not hide a still-owned browser");
    assert.equal(mounts, 1);
    assert.equal(state.browserPreview.mounted, true);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

for (const hiddenBy of ["overlay", "closed-panel"]) test(`a pending native mount still detaches when hidden by ${hiddenBy}`, async () => {
  const previousDocument = globalThis.document;
  let hidden = false;
  const slot = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }) };
  globalThis.document = { querySelector: selector => selector === "[data-task-preview-slot]"
    ? hidden && hiddenBy === "closed-panel" ? null : slot
    : hidden && hiddenBy === "overlay" ? {} : null };
  try {
    const pending = Promise.withResolvers(), started = Promise.withResolvers();
    const state = { selectedSessionId: "task-a", workspaceDetail: { session: { session_id: "task-a" } },
      desktop: { workspace: { capabilityId: "cap-a" } },
      browserPreview: { taskId: "task-a", previewSessionId: "page-a", status: "ready" } };
    let unmounts = 0;
    const workspace = createBrowserWorkspace({ state, isBrowserPanelResizing: () => false,
      desktopHost: { preview: { mount: () => { started.resolve(); return pending.promise; },
        unmount: async () => { unmounts++; } } } });
    const running = workspace.syncEmbeddedPreviewSurface();
    await started.promise;
    hidden = true;
    pending.resolve({ preview_session_id: "page-a", status: "ready" });
    await running;
    assert.equal(unmounts, 1);
    assert.equal(state.browserPreview.mounted, false);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});
