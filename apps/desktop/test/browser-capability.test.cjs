const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  BrowserCapabilityHost,
  assertPublicBrowserUrl,
  browserExecutableCandidates,
  isPrivateAddress,
  normalizeElementRef,
} = require("../src/browser-capability.cjs");

test("browser URL policy blocks local and private destinations", async () => {
  assert.equal(isPrivateAddress("127.0.0.1"), true);
  assert.equal(isPrivateAddress("10.1.2.3"), true);
  assert.equal(isPrivateAddress("::1"), true);
  assert.equal(isPrivateAddress("8.8.8.8"), false);
  await assert.rejects(() => assertPublicBrowserUrl("http://localhost/admin"), /private/u);
  await assert.rejects(
    () => assertPublicBrowserUrl("https://internal.example/", {
      lookup: async () => [{ address: "192.168.1.5", family: 4 }],
    }),
    /private/u,
  );
  const parsed = await assertPublicBrowserUrl("https://example.com/path", {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.equal(parsed.hostname, "example.com");
});

test("browser URL policy requires a pinned transport for proxy Fake-IP hostnames", async () => {
  const dohFetchImpl = async () => ({
    ok: true,
    json: async () => ({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }),
  });
  await assert.rejects(
    () => assertPublicBrowserUrl("https://public.example.org/", {
      lookup: async () => [{ address: "198.18.0.44", family: 4 }],
      dohFetchImpl,
    }),
    (error) => error?.code === "browser_fake_ip_requires_safe_transport",
  );
  await assert.rejects(
    () => assertPublicBrowserUrl("https://198.18.0.44/"),
    (error) => error?.code === "browser_url_private",
  );
  await assert.rejects(
    () => assertPublicBrowserUrl("https://public.example.org/", {
      lookup: async () => [{ address: "198.18.0.44", family: 4 }, { address: "93.184.216.34", family: 4 }],
    }),
    (error) => error?.code === "browser_url_private",
  );
});

test("isolated browser routes HTTP and WebSocket requests through its pinned proxy", async () => {
  let interceptor;
  let requestFilter;
  let loginHandler;
  let proxyClosed = false;
  let webRtcPolicy = "";
  const proxySettings = [];
  const isolatedSession = {
    setProxy: async (config) => { proxySettings.push(config); },
    closeAllConnections: async () => undefined,
    setPermissionCheckHandler: () => undefined,
    setPermissionRequestHandler: () => undefined,
    on: () => undefined,
    webRequest: { onBeforeRequest: (filter, handler) => { requestFilter = filter; interceptor = handler; } },
  };
  const session = {
    fromPartition: () => isolatedSession,
  };
  class BrowserWindow {
    constructor() {
      this.destroyed = false;
      this.webContents = {
        setWindowOpenHandler: () => undefined,
        setWebRTCIPHandlingPolicy: (policy) => { webRtcPolicy = policy; },
        on: (event, handler) => { if (event === "login") loginHandler = handler; },
      };
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  const host = new BrowserCapabilityHost({
    BrowserWindow,
    session,
    dialog: {},
    app: {},
    createPinnedBrowserProxy: async () => ({ host: "127.0.0.1", port: 43210, username: "test", password: "test", close: async () => { proxyClosed = true; } }),
  });
  const browser = await host.createIsolated("session-1");
  const fakeIp = await new Promise((resolve) => interceptor({ url: "https://198.18.0.44/redirect-target" }, resolve));
  const cancel = await new Promise((resolve) => interceptor({ url: "http://127.0.0.1/private" }, resolve));
  assert.deepEqual(fakeIp, { cancel: false });
  assert.deepEqual(cancel, { cancel: false });
  assert.deepEqual(requestFilter.urls, ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"]);
  let prevented = false;
  let credentials;
  loginHandler({ preventDefault: () => { prevented = true; } }, {}, { isProxy: true, host: "127.0.0.1", port: 43210 }, (...values) => { credentials = values; });
  assert.equal(prevented, true);
  assert.deepEqual(credentials, ["test", "test"]);
  assert.equal(webRtcPolicy, "disable_non_proxied_udp");
  host.sessions.set(browser.id, browser);
  await host.close(browser);
  assert.equal(proxySettings[0].mode, "fixed_servers");
  assert.equal(proxySettings.at(-1).mode, "direct");
  assert.equal(proxyClosed, true);
});

test("browser tools accept only snapshot references and known capabilities", async () => {
  assert.equal(normalizeElementRef("@e12"), "e12");
  assert.throws(() => normalizeElementRef("button.submit"), /snapshot/u);
  const host = new BrowserCapabilityHost({
    BrowserWindow: class {},
    session: {},
    dialog: {},
    app: {},
  });
  await assert.rejects(
    () => host.execute({ sessionId: "session-1", capabilityId: "browser_execute_script", arguments: {} }),
    /invalid/u,
  );
});

test("Chrome and Edge candidates use dedicated installed browser executables", () => {
  assert.equal(browserExecutableCandidates("chrome").some((value) => value.endsWith("chrome.exe")), true);
  assert.equal(browserExecutableCandidates("edge").some((value) => value.endsWith("msedge.exe")), true);
});

test("browser operation claims a pending service Preview before the next heartbeat", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-preview-claim-"));
  let releaseClaim;
  const claimReady = new Promise((resolve) => { releaseClaim = resolve; });
  let captured = false;
  const host = new BrowserCapabilityHost({
    app: { getPath: () => userData },
    ensureLocalPreview: async () => {
      await claimReady;
      host.registerLocalPreview({
        previewSessionId: "preview_pending01",
        ownerSessionId: "session-local",
        allowedOrigin: "http://127.0.0.1:4321",
        webContents: {
          getURL: () => "http://127.0.0.1:4321/",
          capturePage: async () => { captured = true; return { toPNG: () => Buffer.from("png") }; },
          executeJavaScript: async () => ({ title: "Preview" }),
        },
      });
    },
  });
  try {
    const screenshot = host.execute({
      sessionId: "session-local", capabilityId: "browser_screenshot",
      arguments: { preview_session_id: "preview_pending01" },
    });
    assert.equal(captured, false);
    releaseClaim();
    assert.equal((await screenshot).ok, true);
    assert.equal(captured, true);
    await assert.rejects(host.execute({
      sessionId: "session-other", capabilityId: "browser_screenshot",
      arguments: { preview_session_id: "preview_pending01" },
    }), (error) => error.code === "browser_session_not_found");
  } finally {
    await host.closeAll();
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test("registered local Preview uses the same task-owned WebContents without relaxing public URL policy", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-browser-preview-"));
  let currentUrl = "http://127.0.0.1:4321/nonce/";
  let viewport = "desktop";
  let closed = false;
  const webContents = {
    getURL: () => currentUrl,
    loadURL: async (url) => { currentUrl = url; },
    executeJavaScript: async (expression) => expression.includes("document.querySelectorAll")
      ? { url: currentUrl, title: "Preview", text: "Local preview", truncated: false, interactive: [] }
      : { url: currentUrl, title: "Preview" },
    reload: async () => undefined,
    capturePage: async () => ({ toPNG: () => Buffer.from("png") }),
    navigationHistory: { canGoBack: () => false },
  };
  const host = new BrowserCapabilityHost({
    BrowserWindow: class {},
    session: {},
    dialog: {},
    app: { getPath: () => userData },
  });
  host.registerLocalPreview({
    previewSessionId: "preview_12345678",
    ownerSessionId: "session-local",
    allowedOrigin: "http://127.0.0.1:4321",
    url: currentUrl,
    webContents,
    getConsole: () => [{ level: "error", message: "Bounded failure" }],
    getNetworkFailures: () => [{ code: "ERR_FAILED", url: currentUrl }],
    setViewport: (mode) => { viewport = mode; },
    close: () => { closed = true; },
  });
  try {
    const navigated = await host.execute({
      sessionId: "session-local",
      capabilityId: "browser_navigate",
      arguments: { preview_session_id: "preview_12345678", url: "http://127.0.0.1:4321/nonce/page.html" },
    });
    assert.equal(navigated.mode, "local-preview");
    await assert.rejects(
      () => host.execute({
        sessionId: "session-local",
        capabilityId: "browser_navigate",
        arguments: { preview_session_id: "preview_12345678", url: "http://127.0.0.1:6372/internal" },
      }),
      (error) => error?.code === "browser_url_private",
    );
    const consoleResult = await host.execute({ sessionId: "session-local", capabilityId: "browser_console", arguments: { browser_session_id: "preview_12345678" } });
    assert.equal(consoleResult.items.length, 1);
    const networkResult = await host.execute({ sessionId: "session-local", capabilityId: "browser_network_failures", arguments: { browser_session_id: "preview_12345678" } });
    assert.equal(networkResult.items.length, 1);
    await host.execute({ sessionId: "session-local", capabilityId: "browser_set_viewport", arguments: { browser_session_id: "preview_12345678", mode: "mobile" } });
    assert.equal(viewport, "mobile");
    const screenshot = await host.execute({ sessionId: "session-local", capabilityId: "browser_screenshot", arguments: { browser_session_id: "preview_12345678" } });
    assert.match(screenshot.evidence_reference, /^desktop-browser:\/\//u);
    assert.equal(Buffer.from(host.readScreenshotEvidence("session-local", screenshot).data, "base64").toString(), "png");
    assert.throws(() => host.readScreenshotEvidence("another-session", screenshot), error => error.code === "browser_screenshot_invalid");
    assert.throws(() => host.readScreenshotEvidence("session-local", { ...screenshot, evidence_reference: "desktop-browser://session-local/../foreign.png" }), error => error.code === "browser_screenshot_invalid");
    assert.throws(() => host.readScreenshotEvidence("session-local", { ...screenshot, sha256: "invalid" }), error => error.code === "browser_screenshot_invalid");
    await host.execute({ sessionId: "session-local", capabilityId: "browser_close", arguments: { browser_session_id: "preview_12345678" } });
    assert.equal(closed, true);
  } finally {
    await host.closeAll();
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test("bounded tools route a child Agent's preview_session_id to the registered local Preview", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-browser-preview-route-"));
  let viewport = "desktop";
  const webContents = {
    getURL: () => "http://127.0.0.1:4321/nonce/",
    loadURL: async () => undefined,
    executeJavaScript: async () => ({ url: "http://127.0.0.1:4321/nonce/", title: "Preview" }),
    reload: async () => undefined,
    capturePage: async () => ({ toPNG: () => Buffer.from("png") }),
  };
  const host = new BrowserCapabilityHost({
    BrowserWindow: class {},
    session: {},
    dialog: {},
    app: { getPath: () => userData },
  });
  host.registerLocalPreview({
    previewSessionId: "preview_route01",
    ownerSessionId: "session-root",
    allowedOrigin: "http://127.0.0.1:4321",
    url: "http://127.0.0.1:4321/nonce/",
    webContents,
    getConsole: () => [{ level: "error", message: "Bounded failure" }],
    getNetworkFailures: () => [{ code: "ERR_FAILED", url: "http://127.0.0.1:4321/nonce/" }],
    setViewport: (mode) => { viewport = mode; },
  });
  try {
    const reloaded = await host.execute({ sessionId: "session-root", capabilityId: "browser_reload", arguments: { preview_session_id: "preview_route01" } });
    assert.equal(reloaded.mode, "local-preview");
    const consoleResult = await host.execute({ sessionId: "session-root", capabilityId: "browser_console", arguments: { preview_session_id: "preview_route01" } });
    assert.equal(consoleResult.items.length, 1);
    assert.equal(consoleResult.captured, true);
    const networkResult = await host.execute({ sessionId: "session-root", capabilityId: "browser_network_failures", arguments: { preview_session_id: "preview_route01" } });
    assert.equal(networkResult.items.length, 1);
    assert.equal(networkResult.captured, true);
    const screenshot = await host.execute({ sessionId: "session-root", capabilityId: "browser_screenshot", arguments: { preview_session_id: "preview_route01" } });
    assert.match(screenshot.evidence_reference, /^desktop-browser:\/\//u);
    await host.execute({ sessionId: "session-root", capabilityId: "browser_set_viewport", arguments: { preview_session_id: "preview_route01", mode: "mobile" } });
    assert.equal(viewport, "mobile");
    // Ownership is still enforced after preview_session_id routing.
    await assert.rejects(
      () => host.execute({ sessionId: "session-other", capabilityId: "browser_console", arguments: { preview_session_id: "preview_route01" } }),
      (error) => error?.code === "browser_session_not_found",
    );
    // A preview_session_id that resolves to a non-Preview session is rejected like browser_navigate.
    host.sessions.set("browser_iso99", {
      id: "browser_iso99",
      ownerSessionId: "session-root",
      mode: "isolated",
      webContents,
      url: "",
      title: "",
    });
    await assert.rejects(
      () => host.execute({ sessionId: "session-root", capabilityId: "browser_console", arguments: { preview_session_id: "browser_iso99" } }),
      (error) => error?.code === "browser_preview_invalid",
    );
  } finally {
    await host.closeAll();
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test("read_only_extract on a user-visible local Preview does not stop page loading", async () => {
  const { EventEmitter } = require("node:events");
  class PreviewContents extends EventEmitter {
    constructor() {
      super();
      this.stopped = false;
      this.url = "http://127.0.0.1:4321/nonce/";
    }
    getURL() { return this.url; }
    async loadURL(url) {
      this.url = url;
      queueMicrotask(() => this.emit("dom-ready"));
    }
    stop() { this.stopped = true; }
    async executeJavaScript() { return { url: this.url, title: "Preview" }; }
  }
  const webContents = new PreviewContents();
  const host = new BrowserCapabilityHost({
    BrowserWindow: class {},
    session: {},
    dialog: {},
    app: {},
  });
  host.registerLocalPreview({
    previewSessionId: "preview_read01",
    ownerSessionId: "session-local",
    allowedOrigin: "http://127.0.0.1:4321",
    url: "http://127.0.0.1:4321/nonce/",
    webContents,
  });
  try {
    const result = await host.execute({
      sessionId: "session-local",
      capabilityId: "browser_navigate",
      arguments: { preview_session_id: "preview_read01", read_only_extract: true },
    });
    assert.equal(result.mode, "local-preview");
    assert.equal(webContents.stopped, false);
  } finally {
    await host.closeAll();
  }
});

test("browser_console and browser_network_failures flag sessions without debug capture", async () => {
  const host = new BrowserCapabilityHost({
    BrowserWindow: class {},
    session: {},
    dialog: {},
    app: {},
  });
  host.sessions.set("browser_cdp01", {
    id: "browser_cdp01",
    ownerSessionId: "session-cdp",
    mode: "chrome",
    url: "https://example.com/",
    title: "",
    client: {
      evaluate: async () => ({ url: "https://example.com/", title: "Example" }),
      send: async () => ({}),
      close: () => undefined,
    },
  });
  try {
    const consoleResult = await host.execute({ sessionId: "session-cdp", capabilityId: "browser_console", arguments: { browser_session_id: "browser_cdp01" } });
    assert.equal(consoleResult.captured, false);
    assert.deepEqual(consoleResult.items, []);
    const networkResult = await host.execute({ sessionId: "session-cdp", capabilityId: "browser_network_failures", arguments: { browser_session_id: "browser_cdp01" } });
    assert.equal(networkResult.captured, false);
    assert.deepEqual(networkResult.items, []);
  } finally {
    await host.closeAll();
  }
});
