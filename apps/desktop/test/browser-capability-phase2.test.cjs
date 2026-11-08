const assert = require("node:assert/strict");
const test = require("node:test");
const { BrowserCapabilityHost } = require("../src/browser-capability.cjs");

function previewContents(url = "http://127.0.0.1:4321/preview/") {
  const state = { url, loaded: [] };
  return {
    state,
    getURL: () => state.url,
    async loadURL(next) { state.loaded.push(next); state.url = next; },
    async reload() { state.loaded.push(`${state.url}#reload`); },
    async executeJavaScript(expression) {
      if (expression.includes("document.querySelectorAll")) {
        return {
          url: state.url,
          title: "Preview",
          text: "Local preview body",
          truncated: false,
          interactive: [{ ref: "@e1", role: "button", name: "Continue", label: "Continue" }],
          elements_truncated: false,
        };
      }
      if (expression.includes("location.href")) return { url: state.url, title: "Preview" };
      return { ok: true, length: 4 };
    },
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    async capturePage() { return { toPNG: () => Buffer.from("png") }; },
  };
}

function registerPreview(host, contents, overrides = {}) {
  host.registerLocalPreview({
    previewSessionId: "preview_phase201",
    ownerSessionId: "session-phase2",
    allowedOrigin: "http://127.0.0.1:4321",
    url: contents.getURL(),
    webContents: contents,
    ...overrides,
  });
}

function createHost(options = {}) {
  return new BrowserCapabilityHost({
    BrowserWindow: class {},
    session: {},
    dialog: options.dialog || {},
    app: {},
    ...options,
  });
}

test("observed Chrome URLs refresh owned recovery tabs after navigation, redirect and background changes", async () => {
  const host = createHost({ fetchImpl: async () => ({ ok: true, json: async () => [
    { type: "page", id: "first", url: "https://example.com/current", title: "Current" },
    { type: "page", id: "second", url: "https://example.com/background", title: "Background" },
    { type: "page", id: "foreign", url: "https://foreign.example" },
  ] }) });
  const browser = { mode: "chrome", id: "external-recovery", ownerSessionId: "owner", activeTabId: "first",
    url: "https://example.com/old", tabs: [{ id: "first", url: "https://example.com/old" }, { id: "second", url: "https://example.com/old2" }],
    automation: { refs: new Map(), send: async () => ({}), waitFor: async () => {}, titleAndUrl: async () => ({ url: "https://example.com/redirect", title: "Redirect" }),
      snapshot: async () => ({ url: "https://example.com/snapshot", title: "Snapshot" }) } };
  await host.navigateSession(browser, "https://example.com/requested");
  assert.equal(browser.tabs[0].url, "https://example.com/requested");
  await host.state(browser);
  assert.equal(browser.tabs[0].url, "https://example.com/redirect");
  await host.snapshot(browser);
  assert.equal(browser.tabs[0].url, "https://example.com/snapshot");
  await host.tabs(browser);
  assert.equal(browser.tabs[1].url, "https://example.com/background");
  assert.equal(browser.tabs.length, 2, "discovery does not adopt another owner's tab");
});

test("user takeover fences queued navigation and cannot be overridden by model resume", async () => {
  const host = createHost();
  const contents = previewContents();
  registerPreview(host, contents);
  const browser = host.requireSession("session-phase2", "preview_phase201");
  let unlock;
  browser.queue = new Promise(resolve => { unlock = resolve; });
  const navigation = host.navigate("session-phase2", { preview_session_id: browser.id, url: "http://127.0.0.1:4321/queued" });
  const navigationRejected = assert.rejects(navigation, { code: "browser_paused_for_user" });
  const pause = host.pauseSession("session-phase2", browser.id);
  unlock();
  await navigationRejected;
  await pause;
  assert.equal(contents.state.loaded.length, 0);
  await assert.rejects(host.execute({ sessionId: "session-phase2", capabilityId: "browser_resume", arguments: { browser_session_id: browser.id } }), { code: "browser_paused_for_user" });
  await assert.rejects(host.execute({ sessionId: "session-phase2", capabilityId: "browser_close", arguments: { browser_session_id: browser.id } }), { code: "browser_paused_for_user" });
  await host.resumeSession("session-phase2", browser.id);
  assert.equal(browser.paused, false);
  await host.navigate("session-phase2", { preview_session_id: browser.id, url: "http://127.0.0.1:4321/resumed" });
  assert.equal(contents.state.loaded.length, 1);
});

test("takeover during driver initialization blocks hover, scroll and drag", async () => {
  for (const action of ["hover", "scroll", "drag"]) {
    const host = createHost();
    const contents = previewContents();
    registerPreview(host, contents);
    const browser = host.requireSession("session-phase2", "preview_phase201");
    let release;
    let inputs = 0;
    const automation = { requireRef: () => ({}), [action]: async () => { inputs++; } };
    host.ensureAutomation = () => new Promise(resolve => { release = () => { browser.automation = automation; resolve(automation); }; });
    const pending = host[action](browser, { ref: "@e1", from_ref: "@e1", to_ref: "@e2" });
    const rejected = assert.rejects(pending, { code: "browser_paused_for_user" });
    await host.pauseSession("session-phase2", browser.id);
    release();
    await rejected;
    assert.equal(inputs, 0);
    await host.closeAll();
  }
});

test("ordinary browser sessions mount the exact model-controlled tab and retain a task profile", async () => {
  const { EventEmitter } = require("node:events");
  const partitions = [];
  class View {
    constructor(options) {
      partitions.push(options.webPreferences.partition);
      let destroyed = false;
      this.webContents = Object.assign(new EventEmitter(), previewContents("https://example.com/"), { isDestroyed: () => destroyed, close() { destroyed = true; this.emit("destroyed"); }, setWindowOpenHandler() {}, setWebRTCIPHandlingPolicy() {}, getTitle: () => "Example" });
    }
    setVisible(value) { this.visible = value; }
    setBounds(value) { this.bounds = value; }
  }
  const children = [];
  const parent = { contentView: { addChildView(view) { children.push(view); }, removeChildView(view) { const index = children.indexOf(view); if (index >= 0) children.splice(index, 1); } }, webContents: { getZoomFactor: () => 1 } };
  const host = createHost({ WebContentsView: View, getParentWindow: () => parent, session: { fromPartition: () => ({ setProxy: async () => {}, closeAllConnections: async () => {}, setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, on() {}, webRequest: { onBeforeRequest() {} } }) }, createPinnedBrowserProxy: async () => ({ host: "127.0.0.1", port: 12345, close: async () => {} }) });
  const browser = await host.createIsolated("session-phase2");
  host.sessions.set(browser.id, browser);
  const request = { taskId: "session-phase2", previewSessionId: browser.id };
  try {
    host.mountSurface(browser, { x: 500, y: 100, width: 600, height: 600 });
    await host.surfaceOperation({ ...request, url: "https://example.com/board" }, "newTab");
    assert.equal(children.length, 1);
    assert.equal(children[0].webContents, browser.tabs.find(tab => tab.id === browser.activeTabId).webContents);
    assert.equal(host.surfaceState(browser).tabs.length, 2);
    assert.equal(new Set(partitions).size, 1);
    assert.match(partitions[0], /^persist:my-mate-web-task-/);
    await host.surfaceOperation({ ...request, tabId: "main" }, "switchTab");
    assert.equal(children[0].webContents, browser.tabs[0].webContents);
    host.unmountSurface(browser);
    host.mountSurface(browser, browser.mountBounds);
    assert.equal(browser.activeTabId, "main");
    await assert.rejects(host.surfaceOperation({ ...request, taskId: "another-task" }, "state"), { code: "browser_session_not_found" });
    await host.surfaceOperation({ ...request, tabId: "main" }, "closeTab");
    assert.equal(host.sessions.get(browser.id), browser, "closing the original tab must preserve its sibling");
    assert.equal(browser.tabs.length, 1);
    assert.equal(children.length, 1);
    assert.equal(children[0].webContents, browser.tabs[0].webContents);
    browser.tabs[0].webContents.close();
    assert.equal(host.sessions.has(browser.id), false, "destroying the last page releases the session");
  } finally { await host.closeAll(); }
});

test("embedded navigation reports a specific proxy failure to the model and shared surface", async () => {
  const { EventEmitter } = require("node:events");
  class View { constructor(options) { this.webContents = Object.assign(new EventEmitter(), previewContents("https://example.com/"), { isDestroyed: () => false, close() {}, setWindowOpenHandler() {}, setWebRTCIPHandlingPolicy() {} }); this.options = options; } setVisible() {} setBounds() {} }
  const failure = new Error("The proxy Fake-IP could not be verified through trusted public DNS.");
  failure.code = "browser_fake_ip_resolution_failed";
  const host = createHost({ WebContentsView: View, session: { fromPartition: () => ({ setProxy: async () => {}, closeAllConnections: async () => {}, setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, on() {}, webRequest: { onBeforeRequest() {} } }) }, createPinnedBrowserProxy: async () => ({ host: "127.0.0.1", port: 12345, close: async () => {}, failureForUrl: () => ({ code: failure.code, message: failure.message }), clearFailureForUrl() {} }) });
  try {
    const browser = await host.createIsolated("session-phase2");
    browser.proxy = { failureForUrl: () => ({ code: failure.code, message: failure.message }), clearFailureForUrl() {}, close: async () => {} };
    browser.tabs[0].webContents.loadURL = async () => { throw failure; };
    browser.embedded = true;
    host.sessions.set(browser.id, browser);
    const result = await host.execute({ sessionId: "session-phase2", capabilityId: "browser_navigate", arguments: { browser_session_id: browser.id, url: "https://example.com/private?token=secret" } }).catch(error => error);
    assert.equal(result.code, failure.code);
    assert.equal(result.message, failure.message);
    browser.tabs[0].webContents.emit("did-fail-load", {}, -336, "ERR_TUNNEL_CONNECTION_FAILED", "https://example.com/private?token=secret", true);
    assert.equal(host.surfaceState(browser).status, "error");
    assert.equal(host.surfaceState(browser).error, `${failure.code}: ${failure.message}`);
  } finally { await host.closeAll(); }
});

function isolatedSession(host, id, overrides = {}) {
  const destroyed = { window: false };
  const window = overrides.window || {
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    isVisible: () => false,
    show() { this.shown = true; },
    focus() { this.focused = true; },
    hide() { this.hidden = true; },
    destroy() { this.destroyed = true; destroyed.window = true; },
  };
  const browser = {
    id,
    ownerSessionId: overrides.ownerSessionId || "session-phase2",
    mode: "isolated",
    url: "https://example.com/",
    title: "Example",
    window,
    tabs: overrides.tabs || [],
    activeTabId: overrides.activeTabId || overrides.tabs?.[0]?.id || "",
    isolatedSession: { setProxy: async () => undefined, closeAllConnections: async () => undefined },
    proxy: { close: async () => undefined },
    console: [],
    networkFailures: [],
    sites: new Set(),
    paused: overrides.paused === true,
    queue: Promise.resolve(),
    lastUsedAt: overrides.lastUsedAt ?? 0,
    ...overrides,
  };
  host.sessions.set(id, browser);
  return { browser, destroyed };
}

function tab(id, url = "https://example.com/") {
  const tabWindow = {
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    destroy() { this.destroyed = true; },
  };
  return {
    id,
    url,
    title: "",
    window: tabWindow,
    webContents: { getURL: () => url, getTitle: () => `Tab ${id}` },
  };
}

test("browser_pause blocks interactive tools while observation tools stay available", async () => {
  const contents = previewContents();
  const host = createHost();
  registerPreview(host, contents);
  const request = { sessionId: "session-phase2" };
  try {
    const paused = await host.execute({ ...request, capabilityId: "browser_pause", arguments: { browser_session_id: "preview_phase201" } });
    assert.equal(paused.paused, true);
    assert.equal(paused.takeover, true);
    assert.match(paused.instruction, /browser_resume/u);

    for (const capabilityId of ["browser_click", "browser_type", "browser_press", "browser_hover", "browser_drag", "browser_navigate", "browser_new_tab"]) {
      await assert.rejects(
        () => host.execute({ ...request, capabilityId, arguments: { browser_session_id: "preview_phase201", ref: "@e1", from_ref: "@e1", to_ref: "@e2", text: "x", key: "Enter", url: "http://127.0.0.1:4321/next" } }),
        (error) => error?.code === "browser_paused_for_user",
        `${capabilityId} must not run while the user has taken over`,
      );
    }

    const snapshot = await host.execute({ ...request, capabilityId: "browser_snapshot", arguments: { browser_session_id: "preview_phase201" } });
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.interactive[0].ref, "@e1");
    const tabs = await host.execute({ ...request, capabilityId: "browser_tabs", arguments: { browser_session_id: "preview_phase201" } });
    assert.equal(tabs.items.length, 1);

    const resumed = await host.execute({ ...request, capabilityId: "browser_resume", arguments: { browser_session_id: "preview_phase201" } });
    assert.equal(resumed.paused, false);
    assert.equal(resumed.takeover, false);
    const clicked = await host.execute({ ...request, capabilityId: "browser_click", arguments: { browser_session_id: "preview_phase201", ref: "@e1" } });
    assert.equal(clicked.ok, true);
    assert.equal(clicked.paused, false);
  } finally {
    await host.closeAll();
  }
});

test("isolated pause reveals the window to the user and resume hides it", async () => {
  const host = createHost();
  const { browser } = isolatedSession(host, "browser_iso_pause");
  try {
    const paused = await host.execute({ sessionId: "session-phase2", capabilityId: "browser_pause", arguments: { browser_session_id: "browser_iso_pause" } });
    assert.equal(paused.paused, true);
    assert.equal(browser.window.shown, true);
    assert.equal(browser.window.focused, true);
    assert.equal(paused.visible, false, "hidden isolated windows still report isVisible until the platform shows them");
    const resumed = await host.execute({ sessionId: "session-phase2", capabilityId: "browser_resume", arguments: { browser_session_id: "browser_iso_pause" } });
    assert.equal(resumed.paused, false);
    assert.equal(browser.window.hidden, true);
  } finally {
    await host.closeAll();
  }
});

test("the idle sweep closes only isolated sessions the task has stopped using", async () => {
  let clock = 5_000_000;
  const host = createHost({ idleMs: 60_000, now: () => clock });
  const stale = isolatedSession(host, "browser_stale", { lastUsedAt: clock - 120_000 });
  const fresh = isolatedSession(host, "browser_fresh", { lastUsedAt: clock - 1_000 });
  const paused = isolatedSession(host, "browser_paused_idle", { lastUsedAt: clock - 500_000, paused: true });
  try {
    const closed = await host.sweepIdle();
    assert.deepEqual(closed, ["browser_stale"]);
    assert.equal(host.sessions.has("browser_stale"), false);
    assert.equal(host.sessions.has("browser_fresh"), true);
    assert.equal(host.sessions.has("browser_paused_idle"), true, "a session the user is holding must survive the sweep");
    assert.equal(stale.destroyed.window, true);
    assert.equal(fresh.destroyed.window, false);
  } finally {
    await host.closeAll();
  }
});

test("the per-task isolated cap reclaims one idle session and otherwise refuses", async () => {
  const clock = 9_000_000;
  const host = createHost({ maxIsolatedSessions: 2, idleMs: 60_000, now: () => clock });
  const first = isolatedSession(host, "browser_cap_a", { lastUsedAt: clock - 300_000 });
  const second = isolatedSession(host, "browser_cap_b", { lastUsedAt: clock - 1_000 });
  try {
    await host.enforceIsolatedLimit("session-phase2");
    assert.equal(host.sessions.has("browser_cap_a"), false, "the stalest session is reclaimed first");
    assert.equal(host.sessions.has("browser_cap_b"), true);
    assert.equal(first.destroyed.window, true);

    isolatedSession(host, "browser_cap_c", { lastUsedAt: clock - 500 });
    await assert.rejects(
      () => host.enforceIsolatedLimit("session-phase2"),
      (error) => error?.code === "browser_session_limit" && /2 active isolated/u.test(error.message),
    );
    assert.equal(host.sessions.has("browser_cap_b"), true);
    assert.equal(host.sessions.has("browser_cap_c"), true);
    assert.equal(second.destroyed.window, false);

    await host.enforceIsolatedLimit("session-other-task");
  } finally {
    await host.closeAll();
  }
});

test("chrome interaction grants remember a site but never wave through protected actions", async () => {
  const prompts = [];
  let response = 0;
  let checkboxChecked = true;
  const host = createHost({
    dialog: {
      showMessageBox: async (_parent, options) => {
        prompts.push(options);
        return { response, checkboxChecked };
      },
    },
  });
  const { browser } = isolatedSession(host, "browser_grant", {
    mode: "chrome",
    url: "https://shop.example/cart",
    window: null,
    sites: new Set(),
  });
  browser.tabs = [];
  try {
    await host.authorizeInteraction(browser, { action: "click", entry: { name: "Add to cart" } });
    assert.equal(prompts.length, 1);
    assert.match(prompts[0].message, /Allow this task to click on https:\/\/shop\.example/u);
    assert.match(prompts[0].checkboxLabel, /Remember this site for this task/u);
    assert.equal(browser.sites.has("https://shop.example"), true);

    await host.authorizeInteraction(browser, { action: "click", entry: { name: "View basket" } });
    assert.equal(prompts.length, 1, "a remembered origin must not prompt again");

    await host.authorizeInteraction(browser, { action: "click", entry: { name: "Delete account" } });
    assert.equal(prompts.length, 2);
    assert.match(prompts[1].title, /Confirm sensitive browser action/u);
    assert.equal(prompts[1].checkboxLabel, undefined, "protected actions cannot be remembered");

    await host.authorizeInteraction(browser, { action: "type", entry: { name: "Search", protected: true } });
    assert.equal(prompts.length, 3, "a protected field must prompt even for a remembered origin");

    response = 1;
    await assert.rejects(
      () => host.authorizeInteraction(browser, { action: "click", entry: { name: "Pay now" } }),
      (error) => error?.code === "browser_action_denied",
    );
  } finally {
    await host.closeAll();
  }
});

test("isolated and Preview interactions run without a prompt but sensitive ones always confirm", async () => {
  const prompts = [];
  const host = createHost({
    dialog: { showMessageBox: async (_parent, options) => { prompts.push(options); return { response: 0 }; } },
  });
  registerPreview(host, previewContents());
  const { browser: isolated } = isolatedSession(host, "browser_iso_grant");
  const preview = host.sessions.get("preview_phase201");
  try {
    await host.authorizeInteraction(isolated, { action: "click", entry: { name: "Continue" } });
    await host.authorizeInteraction(preview, { action: "click", entry: { name: "Continue" } });
    assert.equal(prompts.length, 0, "task-owned browsing does not interrupt the user for ordinary clicks");

    await host.authorizeInteraction(isolated, { action: "click", entry: { name: "Buy now" } });
    await host.authorizeInteraction(preview, { action: "type", entry: { name: "Password", protected: true } });
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) {
      assert.match(prompt.title, /Confirm sensitive browser action/u);
      assert.equal(prompt.checkboxLabel, undefined);
    }
  } finally {
    await host.closeAll();
  }
});

test("interactive tools return a fresh snapshot unless the caller opts out", async () => {
  const host = createHost();
  const contents = previewContents();
  registerPreview(host, contents);
  const request = { sessionId: "session-phase2" };
  try {
    await host.execute({ ...request, capabilityId: "browser_snapshot", arguments: { browser_session_id: "preview_phase201" } });
    const withSnapshot = await host.execute({ ...request, capabilityId: "browser_click", arguments: { browser_session_id: "preview_phase201", ref: "@e1" } });
    assert.equal(withSnapshot.snapshot?.interactive[0]?.ref, "@e1");
    assert.equal(withSnapshot.untrusted_content, true);

    const withoutSnapshot = await host.execute({
      ...request,
      capabilityId: "browser_click",
      arguments: { browser_session_id: "preview_phase201", ref: "@e1", include_snapshot: false },
    });
    assert.equal(withoutSnapshot.snapshot, undefined);
    assert.equal(withoutSnapshot.ok, true);
  } finally {
    await host.closeAll();
  }
});

test("isolated tabs are owned, switchable, and closed one at a time", async () => {
  const host = createHost();
  const first = tab("tab_one");
  const second = tab("tab_two", "https://example.com/second");
  const { browser } = isolatedSession(host, "browser_tabs", { tabs: [first, second], activeTabId: "tab_one" });
  try {
    const listed = await host.execute({ sessionId: "session-phase2", capabilityId: "browser_tabs", arguments: { browser_session_id: "browser_tabs" } });
    assert.deepEqual(listed.items.map((item) => item.tab_id), ["tab_one", "tab_two"]);
    assert.deepEqual(listed.items.map((item) => item.active), [true, false]);

    await assert.rejects(
      () => host.execute({ sessionId: "session-other", capabilityId: "browser_tabs", arguments: { browser_session_id: "browser_tabs" } }),
      (error) => error?.code === "browser_session_not_found",
    );
    await assert.rejects(
      () => host.execute({ sessionId: "session-phase2", capabilityId: "browser_switch_tab", arguments: { browser_session_id: "browser_tabs", tab_id: "tab_missing" } }),
      (error) => error?.code === "browser_tab_not_found",
    );

    const switched = await host.execute({ sessionId: "session-phase2", capabilityId: "browser_switch_tab", arguments: { browser_session_id: "browser_tabs", tab_id: "tab_two" } });
    assert.equal(switched.active_tab_id, "tab_two");
    assert.equal(browser.activeTabId, "tab_two");

    const closed = await host.execute({ sessionId: "session-phase2", capabilityId: "browser_close_tab", arguments: { browser_session_id: "browser_tabs", tab_id: "tab_one" } });
    assert.equal(closed.closed_tab_id, "tab_one");
    assert.equal(first.window.destroyed, true);
    await assert.rejects(
      () => host.execute({ sessionId: "session-phase2", capabilityId: "browser_close_tab", arguments: { browser_session_id: "browser_tabs", tab_id: "tab_two" } }),
      (error) => error?.code === "browser_last_tab",
    );
  } finally {
    await host.closeAll();
  }
});

test("the local Preview exposes a single tab and refuses tab management", async () => {
  const host = createHost();
  registerPreview(host, previewContents());
  const request = { sessionId: "session-phase2", arguments: { browser_session_id: "preview_phase201" } };
  try {
    const listed = await host.execute({ ...request, capabilityId: "browser_tabs" });
    assert.equal(listed.active_tab_id, "preview");
    assert.equal(listed.items.length, 1);
    await assert.rejects(
      () => host.execute({ ...request, capabilityId: "browser_switch_tab", arguments: { ...request.arguments, tab_id: "other" } }),
      (error) => error?.code === "browser_tabs_unsupported",
    );
    await assert.rejects(
      () => host.execute({ ...request, capabilityId: "browser_close_tab", arguments: { ...request.arguments, tab_id: "preview" } }),
      (error) => error?.code === "browser_tabs_unsupported",
    );
    await assert.rejects(
      () => host.execute({ ...request, capabilityId: "browser_new_tab", arguments: { ...request.arguments, url: "http://127.0.0.1:4321/another" } }),
      (error) => error?.code === "browser_tabs_unsupported",
    );
  } finally {
    await host.closeAll();
  }
});

test("closeOwner releases every browser a finished task owned and leaves other tasks alone", async () => {
  const host = createHost();
  registerPreview(host, previewContents());
  isolatedSession(host, "browser_owned_iso", { ownerSessionId: "session-phase2" });
  isolatedSession(host, "browser_other_iso", { ownerSessionId: "session-elsewhere" });
  try {
    const closed = await host.closeOwner("session-phase2");
    assert.deepEqual(closed.sort(), ["browser_owned_iso", "preview_phase201"].sort());
    assert.equal(host.sessions.has("preview_phase201"), false);
    assert.equal(host.sessions.has("browser_owned_iso"), false);
    assert.equal(host.sessions.has("browser_other_iso"), true);
  } finally {
    await host.closeAll();
  }
});

test("consent dialogs default to Cancel and never pre-check remembering a site", async () => {
  const prompts = [];
  const host = createHost({
    dialog: {
      showMessageBox: async (_parent, options) => {
        prompts.push(options);
        return { response: 0, checkboxChecked: false };
      },
    },
  });
  const { browser } = isolatedSession(host, "browser_defaults", {
    mode: "chrome",
    url: "https://shop.example/cart",
  });
  try {
    await host.authorizeInteraction(browser, { action: "click", entry: { name: "Add to cart" } });
    assert.equal(prompts[0].defaultId, 1, "Enter must not approve access");
    assert.equal(prompts[0].cancelId, 1);
    assert.equal(prompts[0].checkboxChecked, false, "remembering a site must be opt-in");
    assert.equal(browser.sites.has("https://shop.example"), false, "an unchecked box keeps the origin unremembered");

    await host.confirmNavigation(browser, new URL("https://other.example/"));
    assert.equal(prompts[1].defaultId, 1);
    assert.equal(prompts[1].checkboxChecked, false);

    await host.confirmProtectedAction("click", { name: "Pay now" }, true, browser);
    assert.equal(prompts[2].defaultId, 1);
    assert.equal(prompts[2].checkboxLabel, undefined);
  } finally {
    await host.closeAll();
  }
});

test("new tabs in a user browser require per-origin consent", async () => {
  const prompts = [];
  const requests = [];
  let response = 1;
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method || "GET" });
    if (String(url).includes("/json/new")) {
      return {
        ok: true,
        json: async () => ({ id: "tab_new", url: "https://new.example/", title: "New", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/tab_new" }),
      };
    }
    return { ok: true, json: async () => ({}) };
  };
  const host = createHost({
    fetchImpl,
    dialog: {
      showMessageBox: async (_parent, options) => {
        prompts.push(options);
        return { response, checkboxChecked: false };
      },
    },
  });
  const { browser } = isolatedSession(host, "browser_newtab", {
    mode: "chrome",
    url: "https://shop.example/",
    tabs: [],
    port: 9222,
  });
  try {
    await assert.rejects(
      () => host.newTab(browser, "https://new.example/"),
      (error) => error?.code === "browser_action_denied",
    );
    assert.equal(prompts.length, 1);
    assert.match(prompts[0].title, /Allow navigation to new\.example/u);
    assert.equal(requests.length, 0, "the tab must not be created before consent");

    response = 0;
    const created = await host.newTab(browser, "https://new.example/");
    assert.equal(created.created, true);
    assert.equal(browser.tabs.length, 1);
    assert.equal(browser.tabs[0].id, "tab_new");
  } finally {
    await host.closeAll();
  }
});

test("popup tabs are adopted only for origins the task may read", async () => {
  const pages = [
    { id: "p_evil", type: "page", url: "https://evil.example/", title: "Evil", webSocketDebuggerUrl: "ws://127.0.0.1:9223/devtools/page/p_evil" },
    { id: "p_same", type: "page", url: "https://shop.example/account", title: "Account", webSocketDebuggerUrl: "ws://127.0.0.1:9223/devtools/page/p_same" },
    { id: "p_granted", type: "page", url: "https://granted.example/", title: "Granted", webSocketDebuggerUrl: "ws://127.0.0.1:9223/devtools/page/p_granted" },
  ];
  const host = createHost({ fetchImpl: async () => ({ ok: true, json: async () => pages }) });
  const { browser } = isolatedSession(host, "browser_popup", {
    mode: "chrome",
    url: "https://shop.example/cart",
    tabs: [],
    port: 9223,
  });
  browser.sites.add("https://granted.example");
  try {
    await host.adoptPopupTarget(browser, { type: "page", targetId: "p_evil" });
    assert.equal(browser.tabs.length, 0, "a popup on an ungranted origin stays outside the task");
    await host.adoptPopupTarget(browser, { type: "page", targetId: "p_same" });
    await host.adoptPopupTarget(browser, { type: "page", targetId: "p_granted" });
    assert.deepEqual(browser.tabs.map((item) => item.id), ["p_same", "p_granted"]);
  } finally {
    await host.closeAll();
  }
});

function dragAutomation(calls) {
  return {
    refs: new Map(),
    requireRef(ref) { return { ref, backendNodeId: ref === "@e1" ? 101 : 202, sessionId: "" }; },
    async drag(from, to) { calls.push({ from, to }); return { method: "input", from_point: { x: 10, y: 10 }, to_point: { x: 90, y: 10 } }; },
    async snapshot() { return { url: "https://example.com/", title: "Example", interactive: [] }; },
    async titleAndUrl() { return { url: "https://example.com/", title: "Example" }; },
  };
}

test("browser_drag drives a pointer drag between two snapshot references", async () => {
  const calls = [];
  const host = createHost();
  const { browser } = isolatedSession(host, "browser_drag_1", { automation: dragAutomation(calls) });
  browser.automation.refs.set("@e1", { ref: "@e1" });
  try {
    const result = await host.execute({
      sessionId: "session-phase2",
      capabilityId: "browser_drag",
      arguments: { browser_session_id: "browser_drag_1", from_ref: "@e1", to_ref: "@e2", include_snapshot: false },
    });
    assert.deepEqual(calls, [{ from: "@e1", to: "@e2" }]);
    assert.equal(result.dragged_from_ref, "@e1");
    assert.equal(result.dragged_to_ref, "@e2");
    assert.equal(result.interaction_method, "input");

    await assert.rejects(
      () => host.execute({
        sessionId: "session-phase2",
        capabilityId: "browser_drag",
        arguments: { browser_session_id: "browser_drag_1", from_ref: "@e1", to_ref: "@e1" },
      }),
      (error) => error?.code === "browser_drag_invalid",
    );
    assert.equal(calls.length, 1, "an invalid drag never reaches the driver");
  } finally {
    await host.closeAll();
  }
});

test("task-owned browsers can be listed, paused, resumed, and closed without a tool call", async () => {
  const host = createHost();
  const { browser } = isolatedSession(host, "browser_control_1", { url: "https://example.com/dash" });
  try {
    const listed = host.listSessions("session-phase2");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].browser_session_id, "browser_control_1");
    assert.equal(listed[0].mode, "isolated");
    assert.equal(listed[0].url, "https://example.com/dash");
    assert.equal(listed[0].paused, false);
    // Another task must never see this browser.
    assert.deepEqual(host.listSessions("session-other"), []);

    const paused = await host.pauseSession("session-phase2", "browser_control_1");
    assert.equal(paused.paused, true);
    assert.equal(browser.paused, true);
    const resumed = await host.resumeSession("session-phase2", "browser_control_1");
    assert.equal(resumed.paused, false);

    await assert.rejects(
      () => host.pauseSession("session-other", "browser_control_1"),
      (error) => error?.code === "browser_session_not_found",
    );

    const closed = await host.closeSession("session-phase2", "browser_control_1");
    assert.equal(closed.closed, true);
    assert.deepEqual(host.listSessions("session-phase2"), []);
  } finally {
    await host.closeAll();
  }
});

test("closing a browser notifies the Studio so the session strip can drop it", async () => {
  const changes = [];
  const host = createHost({ onSessionChange: (browser) => changes.push(browser.id) });
  isolatedSession(host, "browser_closed_notice");
  const closed = await host.closeSession("session-phase2", "browser_closed_notice");
  assert.equal(closed.closed, true);
  assert.equal(host.sessions.has("browser_closed_notice"), false);
  assert.deepEqual(changes, ["browser_closed_notice"]);
});

test("per-origin grants can be revoked and only user-visible browsers keep them", () => {
  const host = createHost();
  const { browser } = isolatedSession(host, "browser_sites_1", { mode: "chrome", url: "https://shop.example/cart" });
  browser.sites.add("https://pay.example");
  const revoked = host.revokeSite("session-phase2", "browser_sites_1", "https://pay.example");
  assert.deepEqual(revoked.sites, []);
  assert.equal(browser.sites.has("https://pay.example"), false);
  assert.throws(
    () => host.revokeSite("session-phase2", "browser_sites_1", "not-a-url"),
    (error) => error?.code === "browser_origin_invalid",
  );
  const isolated = isolatedSession(host, "browser_sites_2").browser;
  assert.throws(
    () => host.revokeSite("session-phase2", "browser_sites_2", "https://example.com"),
    (error) => error?.code === "browser_sites_unsupported",
  );
  assert.deepEqual(host.sessionSummary(isolated).sites, []);
});

test("the user's preferred browser mode decides the mode of a new session", async () => {
  const host = createHost({ defaultBrowserMode: () => "chrome" });
  const created = [];
  host.createUserBrowser = async (ownerSessionId, mode, url) => {
    created.push({ ownerSessionId, mode, url });
    return {
      id: "browser_pref_1",
      ownerSessionId,
      mode,
      url,
      title: "",
      tabs: [],
      sites: new Set(),
      console: [],
      networkFailures: [],
      queue: Promise.resolve(),
      lastUsedAt: 0,
      automation: {
        refs: new Map(),
        async send() { return {}; },
        async waitFor() { return {}; },
        async titleAndUrl() { return { url, title: "Example" }; },
      },
    };
  };
  try {
    const state = await host.execute({
      sessionId: "session-phase2",
      capabilityId: "browser_navigate",
      arguments: { url: "https://example.com/" },
    });
    assert.equal(created.length, 1);
    assert.equal(created[0].mode, "chrome");
    assert.equal(state.mode, "chrome");
    assert.equal(state.created, true);
  } finally {
    await host.closeAll();
  }
});
