const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const dns = require("node:dns");
const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const WebSocket = require("ws");
const { boundedText, sanitizedUrl } = require("./browser-text.cjs");
const { pruneEvidenceDirectory } = require("./evidence-gc.cjs");
const { createPinnedBrowserProxy, isFakeIpAddress, isPrivateAddress, resolvePublicBrowserUrl } = require("./browser-network-proxy.cjs");
const {
  LegacyDomAutomation,
  clickRisk,
  createElectronAutomation,
  createWebSocketAutomation,
  DEFAULT_MAX_CHARS,
  DEFAULT_MAX_ELEMENTS,
  MAX_MAX_CHARS,
  MAX_MAX_ELEMENTS,
  MIN_MAX_CHARS,
  MIN_MAX_ELEMENTS,
} = require("./browser-automation.cjs");

const CDP_START_TIMEOUT_MS = 15_000;
const BROWSER_SNAPSHOT_TIMEOUT_MS = 30_000;
const BROWSER_NAVIGATION_TIMEOUT_MS = 60_000;
const MAX_BROWSER_DEBUG_ENTRIES = 100;
const MAX_BROWSER_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const MAX_BROWSER_TEXT = 4_000;
const MAX_TABS_PER_SESSION = 12;
const DEFAULT_IDLE_MS = 10 * 60_000;
const IDLE_SWEEP_INTERVAL_MS = 60_000;
const MAX_ISOLATED_SESSIONS_PER_OWNER = 3;
const POST_ACTION_SETTLE_MS = 300;
const POST_ACTION_SNAPSHOT_CHARS = 8_000;

const CAPABILITY_IDS = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_upload_file",
  "browser_press",
  "browser_hover",
  "browser_drag",
  "browser_scroll",
  "browser_select",
  "browser_back",
  "browser_reload",
  "browser_wait_for",
  "browser_tabs",
  "browser_switch_tab",
  "browser_new_tab",
  "browser_close_tab",
  "browser_screenshot",
  "browser_console",
  "browser_network_failures",
  "browser_set_viewport",
  "browser_pause",
  "browser_resume",
  "browser_close",
]);

// While the user has taken over, the task may observe but must not act.
const PAUSED_ALLOWED = new Set([
  "browser_snapshot",
  "browser_console",
  "browser_network_failures",
  "browser_screenshot",
  "browser_tabs",
  "browser_wait_for",
  "browser_pause",
  "browser_resume",
]);

function capabilityError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function withTimeout(promise, timeoutMs, code, message) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(capabilityError(code, message)), timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function originOf(value) {
  try {
    return new URL(String(value || "")).origin;
  } catch {
    return "";
  }
}

function clampNumber(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.round(number)));
}

async function assertPublicBrowserUrl(value, options = {}) {
  const resolved = await resolvePublicBrowserUrl(value, options);
  if (resolved.usesFakeIp && options.allowFakeIp !== true) {
    throw capabilityError("browser_fake_ip_requires_safe_transport", "Browser navigation through a proxy Fake-IP requires a pinned safe transport.");
  }
  return resolved.url;
}

/**
 * User-visible Chrome/Edge uses the host network stack rather than the pinned
 * proxy, so a local Fake-IP (Clash/Surge) is a normal condition and must not
 * fail closed. Literal private destinations and DNS answers that include a
 * real private address are still blocked.
 */
async function assertUserBrowserUrl(value, options = {}) {
  let parsed;
  try {
    parsed = new URL(String(value || "").trim());
  } catch {
    throw capabilityError("browser_url_invalid", "Browser URL must be an absolute HTTP or HTTPS URL.");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw capabilityError("browser_url_blocked", "Only credential-free public HTTP and HTTPS URLs are allowed.");
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw capabilityError("browser_url_private", "Local and private browser destinations are blocked.");
  }
  const literalFamily = net.isIP(hostname);
  if (literalFamily) {
    if (isPrivateAddress(hostname) || isFakeIpAddress(hostname, literalFamily)) {
      throw capabilityError("browser_url_private", "Local and private browser destinations are blocked.");
    }
    return parsed;
  }
  let addresses = [];
  try {
    addresses = await (options.lookup || dns.promises.lookup)(hostname, { all: true, verbatim: true });
  } catch {
    // The user-visible browser may resolve through a proxy/VPN after launch.
    return parsed;
  }
  const blocked = addresses.filter((entry) =>
    !isFakeIpAddress(entry.address, entry.family) && isPrivateAddress(entry.address),
  );
  if (blocked.length) throw capabilityError("browser_url_private", "Local and private browser destinations are blocked.");
  return parsed;
}

function assertIsolatedBrowserUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value || "").trim());
  } catch {
    throw capabilityError("browser_url_invalid", "Browser URL must be an absolute HTTP or HTTPS URL.");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw capabilityError("browser_url_blocked", "Only credential-free public HTTP and HTTPS URLs are allowed.");
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  const literalFamily = net.isIP(hostname);
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || (literalFamily && isPrivateAddress(hostname))) {
    throw capabilityError("browser_url_private", "Local and private browser destinations are blocked.");
  }
  return parsed;
}

function normalizeElementRef(value) {
  const ref = String(value || "").trim();
  if (!/^@e[1-9][0-9]{0,3}$/u.test(ref)) {
    throw capabilityError("browser_ref_invalid", "Browser element reference must come from the latest page snapshot.");
  }
  return ref.slice(1);
}

function browserExecutableCandidates(mode, env = process.env) {
  const executable = mode === "edge" ? "msedge.exe" : "chrome.exe";
  const candidates = mode === "edge"
    ? [
        path.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", executable),
        path.join(env.ProgramFiles || "C:\\Program Files", "Microsoft", "Edge", "Application", executable),
        path.join(env.LOCALAPPDATA || "", "Microsoft", "Edge", "Application", executable),
      ]
    : [
        path.join(env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", executable),
        path.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", executable),
        path.join(env.LOCALAPPDATA || "", "Google", "Chrome", "Application", executable),
      ];
  return [...new Set(candidates.filter(Boolean))];
}

function findBrowserExecutable(mode, fsImpl = fs) {
  return browserExecutableCandidates(mode).find((candidate) => fsImpl.existsSync(candidate)) || null;
}

async function reserveLoopbackPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  if (!port) throw capabilityError("browser_port_unavailable", "Could not reserve a local browser automation port.");
  return port;
}

async function waitForCdpPage(port, fetchImpl, timeoutMs = CDP_START_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        const pages = await response.json();
        const page = Array.isArray(pages) ? pages.find((item) => item?.type === "page" && item.webSocketDebuggerUrl) : null;
        if (page) return page;
      }
    } catch {}
    await sleep(150);
  }
  throw capabilityError("browser_launch_timeout", "Chrome/Edge did not expose its task-scoped automation connection in time.");
}

async function createCdpPage(port, url, fetchImpl) {
  const response = await fetchImpl(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: "PUT",
  });
  if (!response.ok) throw capabilityError("browser_tab_create_failed", "Could not create a controlled Chrome/Edge tab.");
  const page = await response.json();
  if (!page?.webSocketDebuggerUrl) throw capabilityError("browser_tab_create_failed", "Chrome/Edge did not return a controlled tab.");
  return page;
}

async function listCdpPages(port, fetchImpl) {
  const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`);
  if (!response.ok) throw capabilityError("browser_tabs_unavailable", "Could not read Chrome/Edge tabs.");
  const pages = await response.json();
  return (Array.isArray(pages) ? pages : [])
    .filter((page) => page?.type === "page" && !String(page.url || "").startsWith("devtools://"))
    .map((page) => ({
      id: String(page.id || ""),
      url: sanitizedUrl(page.url || ""),
      title: boundedText(page.title || "", 200),
      webSocketDebuggerUrl: String(page.webSocketDebuggerUrl || ""),
    }))
    .filter((page) => page.id);
}

async function closeCdpPage(port, targetId, fetchImpl) {
  try {
    await fetchImpl(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`);
  } catch {}
}

async function activateCdpPage(port, targetId, fetchImpl) {
  try {
    await fetchImpl(`http://127.0.0.1:${port}/json/activate/${encodeURIComponent(targetId)}`);
  } catch {}
}

function activeContents(browser) {
  if (browser.mode === "local-preview") return browser.webContents;
  const tab = (browser.tabs || []).find((item) => item.id === browser.activeTabId);
  return tab?.webContents || browser.webContents || null;
}

function activeTab(browser) {
  return (browser.tabs || []).find((item) => item.id === browser.activeTabId) || null;
}

function makeTab(input) {
  return {
    id: input.id,
    url: sanitizedUrl(input.url || ""),
    title: boundedText(input.title || "", 200),
    webSocketDebuggerUrl: String(input.webSocketDebuggerUrl || ""),
    webContents: input.webContents || null,
    window: input.window || null,
    automation: input.automation || null,
    owned: input.owned !== false,
  };
}

class BrowserCapabilityHost {
  constructor(options) {
    this.BrowserWindow = options.BrowserWindow;
    this.WebContentsView = options.WebContentsView;
    this.electronSession = options.session;
    this.dialog = options.dialog;
    this.app = options.app;
    this.workspaceData = options.workspaceData;
    this.getParentWindow = options.getParentWindow || (() => null);
    this.fetchImpl = options.fetchImpl || fetch;
    this.createPinnedBrowserProxy = options.createPinnedBrowserProxy || createPinnedBrowserProxy;
    this.ensureLocalPreview = options.ensureLocalPreview || (async () => undefined);
    // A user preference may change the default mode for new sessions; an
    // explicit tool argument always wins.
    this.defaultBrowserMode = options.defaultBrowserMode || (() => "isolated");
    this.onSurfaceEscape = options.onSurfaceEscape || (() => undefined);
    // Fired when the user closes a takeover window themselves, so the Studio
    // strip can drop the session without waiting for the next tool call.
    this.onSessionChange = options.onSessionChange || (() => undefined);
    this.WebSocketImpl = options.WebSocketImpl || WebSocket;
    this.sessions = new Map();
    this.userBrowsers = new Map();
    this.idleMs = Number.isFinite(options.idleMs)
      ? Math.max(1_000, options.idleMs)
      : Math.max(1_000, Number(process.env.MY_MATE_BROWSER_IDLE_MS) || DEFAULT_IDLE_MS);
    this.maxIsolatedSessions = Number.isFinite(options.maxIsolatedSessions)
      ? Math.max(1, Math.floor(options.maxIsolatedSessions))
      : MAX_ISOLATED_SESSIONS_PER_OWNER;
    this.now = options.now || (() => Date.now());
    this.maintenanceTimer = null;
  }

  startMaintenance() {
    if (this.maintenanceTimer) return;
    this.maintenanceTimer = setInterval(() => {
      this.sweepIdle().catch(() => undefined);
    }, IDLE_SWEEP_INTERVAL_MS);
    this.maintenanceTimer.unref?.();
  }

  stopMaintenance() {
    if (!this.maintenanceTimer) return;
    clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = null;
  }

  async sweepIdle() {
    const closed = [];
    const now = this.now();
    for (const browser of [...this.sessions.values()]) {
      if (browser.mode !== "isolated") continue;
      if (browser.paused || browser.embedded) continue;
      if (now - (browser.lastUsedAt || now) < this.idleMs) continue;
      closed.push(browser.id);
      await this.close(browser).catch(() => null);
    }
    return closed;
  }

  registerLocalPreview(input = {}) {
    const id = String(input.previewSessionId || "").trim();
    const ownerSessionId = String(input.ownerSessionId || "").trim();
    if (!id || !ownerSessionId || !input.webContents || !input.allowedOrigin) {
      throw capabilityError("browser_preview_invalid", "Registered local Preview is invalid.");
    }
    const allowedOrigin = new URL(input.allowedOrigin).origin;
    // Reuse the surface's live Set so an origin added through the Preview UI
    // immediately applies to task-owned browser navigation as well.
    const allowedOrigins = input.allowedOriginSet instanceof Set
      ? input.allowedOriginSet
      : new Set();
    for (const value of Array.isArray(input.allowedOrigins) && input.allowedOrigins.length
      ? input.allowedOrigins
      : [allowedOrigin]) {
      allowedOrigins.add(new URL(String(value)).origin);
    }
    allowedOrigins.add(allowedOrigin);
    this.sessions.set(id, {
      id,
      ownerSessionId,
      mode: "local-preview",
      allowedOrigin,
      allowedOrigins,
      webContents: input.webContents,
      getConsole: input.getConsole || (() => []),
      getNetworkFailures: input.getNetworkFailures || (() => []),
      setViewport: input.setViewport || (() => undefined),
      closeSurface: input.close || (() => undefined),
      tabs: [makeTab({ id: "preview", url: input.url || input.webContents.getURL?.() || allowedOrigin, title: "" })],
      activeTabId: "preview",
      url: input.url || input.webContents.getURL?.() || allowedOrigin,
      title: "",
      console: [],
      networkFailures: [],
      sites: new Set(allowedOrigins),
      userTakeover: input.userTakeover === true,
      paused: input.userTakeover === true,
      queue: Promise.resolve(),
      lastUsedAt: this.now(),
    });
    const registered = this.sessions.get(id);
    registered.tabs[0].webContents = input.webContents;
    if (input.getTabs && input.getActiveTabId) {
      Object.defineProperties(registered, {
        tabs: { get: input.getTabs },
        activeTabId: { get: input.getActiveTabId },
        webContents: { get: () => input.getTabs().find(tab => tab.id === input.getActiveTabId())?.webContents },
        automation: { get: () => input.getTabs().find(tab => tab.id === input.getActiveTabId())?.automation || null, set: value => { const tab = input.getTabs().find(tab => tab.id === input.getActiveTabId()); if (tab) tab.automation = value; } },
      });
      registered.sharedPreview = input;
    }
    return id;
  }

  unregisterLocalPreview(previewSessionId, ownerSessionId = "") {
    const browser = this.sessions.get(String(previewSessionId || ""));
    if (!browser || browser.mode !== "local-preview") return false;
    if (ownerSessionId && browser.ownerSessionId !== ownerSessionId) return false;
    this.sessions.delete(browser.id);
    browser.automation?.dispose?.().catch?.(() => undefined);
    browser.automation = null;
    return true;
  }

  async execute(request) {
    const capabilityId = String(request?.capabilityId || "").trim();
    const sessionId = String(request?.sessionId || "").trim();
    const args = request?.arguments && typeof request.arguments === "object" && !Array.isArray(request.arguments)
      ? request.arguments
      : {};
    if (!CAPABILITY_IDS.has(capabilityId) || !sessionId) {
      throw capabilityError("browser_capability_invalid", "Browser capability request is invalid.");
    }
    if (!["browser_close", "browser_pause"].includes(capabilityId)) this.workspaceData?.assertReady(sessionId);
    // A service can register its Preview between Desktop heartbeats. Claim it
    // before the first browser operation rather than failing the model's turn.
    if (args.preview_session_id) await this.ensureLocalPreview();
    if (capabilityId === "browser_navigate") return await this.navigate(sessionId, args);
    const browser = this.requireSession(sessionId, args.browser_session_id || args.preview_session_id);
    if (args.preview_session_id && browser.mode !== "local-preview") {
      throw capabilityError("browser_preview_invalid", "Preview Session is not a registered local Preview.");
    }
    browser.lastUsedAt = this.now();
    if (browser.paused && !PAUSED_ALLOWED.has(capabilityId)) {
      throw capabilityError("browser_paused_for_user", "The browser is paused for user takeover. Call browser_resume after the user finishes.");
    }
    return await this.withLock(browser, () => {
      if (browser.paused && !PAUSED_ALLOWED.has(capabilityId)) throw capabilityError("browser_paused_for_user", "User control is active. Wait for the user to resume the browser.");
      return this.dispatch(browser, capabilityId, args);
    });
  }

  async dispatch(browser, capabilityId, args) {
    switch (capabilityId) {
      case "browser_snapshot": return await this.snapshot(browser, args);
      case "browser_click": return await this.click(browser, args);
      case "browser_type": return await this.type(browser, args);
      case "browser_upload_file": {
        if (!this.workspaceData) throw capabilityError("browser_upload_unavailable", "The native file chooser is unavailable.");
        normalizeElementRef(args.ref);
        const automation = await this.ensureAutomation(browser);
        const entry = automation.requireRef(args.ref);
        await this.authorizeInteraction(browser, { action: "upload", entry, protectedAction: true });
        const result = await this.workspaceData.upload(automation, args.ref, () => this.assertActiveInput(browser, automation));
        return this.afterAction(browser, automation, args, result);
      }
      case "browser_press": return await this.press(browser, args);
      case "browser_hover": return await this.hover(browser, args);
      case "browser_drag": return await this.drag(browser, args);
      case "browser_scroll": return await this.scroll(browser, args);
      case "browser_select": return await this.select(browser, args);
      case "browser_back": return await this.back(browser);
      case "browser_reload": return await this.reload(browser);
      case "browser_wait_for": return await this.waitFor(browser, args);
      case "browser_tabs": return await this.tabs(browser);
      case "browser_switch_tab": return await this.switchTab(browser, args.tab_id);
      case "browser_new_tab": return await this.newTab(browser, args.url);
      case "browser_close_tab": return await this.closeTab(browser, args.tab_id);
      case "browser_screenshot": return await this.screenshot(browser);
      case "browser_console": return await this.consoleEntries(browser);
      case "browser_network_failures": return await this.networkFailures(browser);
      case "browser_set_viewport": return await this.setViewport(browser, args.mode);
      case "browser_pause": return await this.pause(browser);
      case "browser_resume": return await this.resume(browser);
      default: return await this.close(browser);
    }
  }

  withLock(browser, operation) {
    const run = Promise.resolve(browser.queue).then(operation, operation);
    browser.queue = run.catch(() => undefined);
    return run;
  }

  requireSession(ownerSessionId, browserSessionId) {
    const id = String(browserSessionId || "").trim();
    const browser = this.sessions.get(id);
    if (!browser || browser.ownerSessionId !== ownerSessionId) {
      throw capabilityError("browser_session_not_found", "Browser session is unavailable for this task.");
    }
    return browser;
  }

  async navigate(ownerSessionId, args) {
    this.workspaceData?.assertReady(ownerSessionId);
    const existing = args.browser_session_id
      ? this.requireSession(ownerSessionId, args.browser_session_id)
      : !args.preview_session_id && (!args.mode || args.mode === "isolated") ? [...this.sessions.values()].find(item => item.embedded && item.ownerSessionId === ownerSessionId) || null : null;
    const previewSessionId = String(
      args.preview_session_id || (existing?.mode === "local-preview" ? existing.id : ""),
    ).trim();
    if (previewSessionId) {
      const browser = existing?.mode === "local-preview"
        ? existing
        : this.requireSession(ownerSessionId, previewSessionId);
      if (browser.mode !== "local-preview") {
        throw capabilityError("browser_preview_invalid", "Preview Session is not a registered local Preview.");
      }
      browser.lastUsedAt = this.now();
      if (browser.paused) {
        throw capabilityError("browser_paused_for_user", "The browser is paused for user takeover. Call browser_resume after the user finishes.");
      }
      const primary = browser.allowedOrigin;
      const current = activeContents(browser)?.getURL?.() || browser.url || primary;
      const target = new URL(String(args.url || current), primary);
      if (!browser.allowedOrigins.has(target.origin)) {
        throw capabilityError("browser_url_private", "Registered local Preview navigation is restricted to its allowed origins.");
      }
      return await this.withLock(browser, async () => {
        if (browser.paused) throw capabilityError("browser_paused_for_user", "User control is active. Wait for the user to resume the browser.");
        await this.navigateSession(browser, target.href, args.read_only_extract === true);
        return await this.state(browser, { created: false, preview_session_id: browser.id });
      });
    }

    const preferredMode = (() => {
      try { return this.defaultBrowserMode(); } catch { return "isolated"; }
    })();
    const requestedMode = ["isolated", "chrome", "edge"].includes(args.mode)
      ? args.mode
      : existing
        ? existing.mode
        : ["chrome", "edge"].includes(preferredMode) ? preferredMode : "isolated";
    if (existing && existing.mode !== requestedMode) {
      throw capabilityError("browser_mode_mismatch", "Browser session mode cannot be changed after creation.");
    }
    if (existing?.paused) {
      throw capabilityError("browser_paused_for_user", "The browser is paused for user takeover. Call browser_resume after the user finishes.");
    }
    const parsed = requestedMode === "isolated"
      ? assertIsolatedBrowserUrl(args.url)
      : await assertUserBrowserUrl(args.url);
    let browser = existing;
    if (!browser) {
      browser = requestedMode === "isolated"
        ? await this.createIsolated(ownerSessionId)
        : await this.createUserBrowser(ownerSessionId, requestedMode, parsed.href);
      try { this.workspaceData?.assertReady(ownerSessionId); }
      catch (failure) { await this.close(browser); throw failure; }
      this.sessions.set(browser.id, browser);
      this.onSessionChange(browser);
    } else if (browser.mode !== "isolated" && !browser.sites.has(parsed.origin)) {
      await this.confirmNavigation(browser, parsed);
    }
    browser.lastUsedAt = this.now();
    return await this.withLock(browser, async () => {
      if (browser.paused) throw capabilityError("browser_paused_for_user", "User control is active. Wait for the user to resume the browser.");
      try {
        await this.navigateSession(browser, parsed.href, args.read_only_extract === true);
        return await this.state(browser, { created: !existing });
      } finally { this.onSessionChange(browser, { active_browser_session_id: browser.id }); }
    });
  }

  createBrowserWindow(options) {
    if (!this.WebContentsView) return new this.BrowserWindow(options);
    const view = new this.WebContentsView({ webPreferences: options.webPreferences });
    const contents = view.webContents;
    view.setVisible(false);
    return {
      view, webContents: contents,
      isDestroyed: () => contents.isDestroyed(),
      isVisible: () => false,
      destroy: () => { if (!contents.isDestroyed()) contents.close(); },
      on: (name, handler) => { if (name === "closed") contents.on("destroyed", handler); },
      setContentSize: (width, height) => view.setBounds({ x: 0, y: 0, width, height }),
    };
  }

  trackEmbeddedTab(browser, tab) {
    this.workspaceData?.track(browser.ownerSessionId, browser.partition, browser.isolatedSession, tab.webContents);
    if (!browser.embedded) return;
    tab.status = "loading";
    const notify = () => this.onSessionChange(browser);
    tab.webContents.on("did-start-loading", () => { tab.status = "loading"; tab.error = null; notify(); });
    tab.webContents.on("did-finish-load", () => { tab.status = "ready"; tab.error = null; notify(); });
    tab.webContents.on("did-fail-load", (_event, code, description, failedUrl, isMainFrame) => { if (code !== -3 && isMainFrame !== false) { const failure = browser.proxy?.failureForUrl?.(failedUrl); tab.status = "error"; tab.error = failure ? `${failure.code}: ${failure.message}` : `${code}: ${boundedText(description, 200)}`; notify(); } });
    tab.webContents.on("render-process-gone", (_event, details) => { tab.status = "crashed"; tab.error = boundedText(details.reason, 240); notify(); });
    for (const event of ["did-navigate", "did-navigate-in-page", "page-title-updated"]) tab.webContents.on(event, notify);
    tab.webContents.on("destroyed", () => {
      if (this.sessions.get(browser.id) !== browser) return;
      const mounted = browser.mounted;
      const active = browser.activeTabId === tab.id;
      if (active && mounted) this.unmountSurface(browser);
      browser.tabs = browser.tabs.filter(item => item !== tab);
      if (!browser.tabs.length) {
        void this.close(browser).catch(() => undefined);
        return;
      }
      if (active) {
        browser.activeTabId = browser.tabs[0].id;
        browser.automation = browser.tabs[0].automation || null;
        browser.automation?.refs?.clear?.();
        if (mounted) this.mountSurface(browser, browser.mountBounds);
      }
      notify();
    });
    tab.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && (input.key === "F12" || ((input.control || input.meta) && input.shift && input.key.toLowerCase() === "i"))) {
        event.preventDefault();
        tab.webContents.openDevTools({ mode: "detach", activate: true });
      }
      if (input.type === "keyDown" && input.key === "Escape") this.onSurfaceEscape?.(browser);
    });
  }

  surfaceState(browser) {
    const tab = browser.tabs.find(item => item.id === browser.activeTabId);
    const history = tab?.webContents?.navigationHistory;
    return { ok: true, preview_session_id: browser.id, task_id: browser.ownerSessionId, source: "browser",
      url: sanitizedUrl(tab?.webContents?.getURL?.() || tab?.url || browser.url), status: tab?.status || "ready", error: tab?.error || browser.error || null,
      allowed_origin: originOf(tab?.webContents?.getURL?.() || browser.url), allowed_origins: [],
      active_tab_id: browser.activeTabId, tabs: browser.tabs.map(item => ({ tab_id: item.id, url: sanitizedUrl(item.webContents?.getURL?.() || item.url), title: boundedText(item.webContents?.getTitle?.() || item.title || "", 200), active: item.id === browser.activeTabId })),
      zoom_factor: tab?.webContents?.getZoomFactor?.() || 1, can_reopen_tab: Boolean(browser.closedTabs?.length),
      mounted: browser.mounted === true, viewport: browser.viewport || "desktop", can_go_back: Boolean(history?.canGoBack?.()), can_go_forward: Boolean(history?.canGoForward?.()),
      paused: browser.paused === true, control_owner: browser.paused ? "user" : "agent", storage_scope: "task", login_retention: "persistent_task_profile",
      console_errors: browser.console.filter(item => item.level === "error").length, console_warnings: browser.console.filter(item => item.level === "warning").length, network_failures: browser.networkFailures.length,
    };
  }

  mountSurface(browser, bounds) {
    const parent = this.getParentWindow();
    if (!parent || parent.isDestroyed?.()) throw capabilityError("browser_parent_unavailable", "The Studio window is unavailable.");
    if (!bounds || !["x", "y", "width", "height"].every(key => Number.isFinite(bounds[key])) || bounds.x < 0 || bounds.y < 0 || bounds.width < 120 || bounds.height < 120 || bounds.width > 8192 || bounds.height > 8192) throw capabilityError("browser_bounds_invalid", "Browser bounds are invalid.");
    for (const other of this.sessions.values()) if (other.embedded && other.mounted) this.unmountSurface(other);
    const view = browser.tabs.find(tab => tab.id === browser.activeTabId)?.window?.view;
    if (!view) throw capabilityError("browser_page_unavailable", "The active browser tab is unavailable.");
    browser.mountBounds = bounds;
    const zoom = parent.webContents?.getZoomFactor?.() || 1;
    const target = { ...bounds };
    if (browser.viewport === "mobile") { target.width = Math.min(390, bounds.width); target.x += (bounds.width - target.width) / 2; }
    view.setBounds(Object.fromEntries(Object.entries(target).map(([key, value]) => [key, Math.round(value * zoom)])));
    parent.contentView.addChildView(view);
    view.setVisible(true);
    browser.mountedView = view; browser.mounted = true;
    return this.surfaceState(browser);
  }

  unmountSurface(browser) {
    if (browser.mountedView) {
      const parent = this.getParentWindow();
      if (parent && !parent.isDestroyed?.()) parent.contentView.removeChildView(browser.mountedView);
      browser.mountedView.setVisible(false);
    }
    browser.mountedView = null; browser.mounted = false;
    return this.surfaceState(browser);
  }

  async surfaceOperation(input, operation) {
    const browser = this.requireSession(input.taskId, input.previewSessionId);
    if (!browser.embedded) throw capabilityError("browser_not_embedded", "This browser opens in its own installed browser window.");
    browser.lastUsedAt = this.now();
    if (operation === "state") return this.surfaceState(browser);
    if (operation === "mount" || operation === "setBounds") return this.mountSurface(browser, input.bounds);
    if (operation === "unmount") return this.unmountSurface(browser);
    return this.withLock(browser, async () => {
      if (operation === "navigate") await this.navigateSession(browser, assertIsolatedBrowserUrl(input.url).href);
      else if (operation === "newTab") await this.newTab(browser, input.url || browser.url);
      else if (operation === "switchTab") await this.switchTab(browser, input.tabId);
      else if (operation === "closeTab") await this.closeTab(browser, input.tabId);
      else if (operation === "reopenTab") {
        const url = browser.closedTabs?.at(-1);
        if (!url) throw capabilityError("browser_no_closed_tab", "There is no closed tab to reopen in this task.");
        await this.newTab(browser, url);
        browser.closedTabs.pop();
      }
      else if (operation === "setZoom") {
        const value = Number(input.zoomFactor);
        if (!Number.isFinite(value) || value < 0.5 || value > 2) throw capabilityError("browser_zoom_invalid", "Page zoom must be between 50% and 200%.");
        activeContents(browser)?.setZoomFactor(value);
      }
      else if (operation === "back") await this.back(browser);
      else if (operation === "forward") { const history = activeContents(browser)?.navigationHistory; if (history?.canGoForward?.()) history.goForward(); }
      else if (operation === "reload") await this.reload(browser);
      else if (operation === "setViewport") { browser.viewport = input.mode === "mobile" ? "mobile" : "desktop"; if (browser.mounted) this.mountSurface(browser, browser.mountBounds); }
      else if (operation === "consoleEntries") return { ...this.surfaceState(browser), items: browser.console };
      else if (operation === "networkFailures") return { ...this.surfaceState(browser), items: browser.networkFailures };
      else if (operation === "openDevTools") activeContents(browser)?.openDevTools({ mode: "detach", activate: true });
      else if (operation === "captureScreenshot") {
        if (input.displayOnly === true) {
          const bytes = (await activeContents(browser).capturePage()).toPNG();
          if (!bytes.length || bytes.length > MAX_BROWSER_SCREENSHOT_BYTES) throw capabilityError("browser_screenshot_too_large", "Browser screenshot exceeded the bounded display limit.");
          return { ...this.surfaceState(browser), poster_url: `data:image/png;base64,${bytes.toString("base64")}` };
        }
        return this.screenshot(browser);
      }
      else if (operation === "close") return this.close(browser);
      else throw capabilityError("browser_operation_unavailable", `Browser operation ${operation} is unavailable.`);
      this.onSessionChange(browser);
      return this.surfaceState(browser);
    });
  }

  async createIsolated(ownerSessionId) {
    if (!this.workspaceData) return this.createIsolatedProfile(ownerSessionId);
    return this.workspaceData.createGuarded(ownerSessionId, () => this.createIsolatedProfile(ownerSessionId), browser => this.close(browser));
  }

  async createIsolatedProfile(ownerSessionId) {
    await this.enforceIsolatedLimit(ownerSessionId);
    const id = `browser_${randomUUID()}`;
    const partition = this.WebContentsView ? `persist:my-mate-web-task-${createHash("sha256").update(ownerSessionId).digest("hex").slice(0, 32)}` : `my-mate-isolated-${randomUUID()}`;
    const isolatedSession = this.electronSession.fromPartition(partition, { cache: false });
    const proxy = await this.createPinnedBrowserProxy();
    try {
      await isolatedSession.setProxy({
        mode: "fixed_servers",
        proxyRules: `http=${proxy.host}:${proxy.port};https=${proxy.host}:${proxy.port}`,
        proxyBypassRules: "<-loopback>",
      });
      await isolatedSession.closeAllConnections?.();
    } catch (error) {
      await isolatedSession.setProxy?.({ mode: "direct" }).catch(() => null);
      await isolatedSession.closeAllConnections?.().catch(() => null);
      await proxy.close();
      throw error;
    }
    isolatedSession.setPermissionCheckHandler(() => false);
    isolatedSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    if (!this.workspaceData) isolatedSession.on("will-download", (event) => event.preventDefault());
    isolatedSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (details, callback) => {
      try {
        callback({ cancel: !["http:", "https:", "ws:", "wss:"].includes(new URL(details.url).protocol) });
      } catch {
        callback({ cancel: true });
      }
    });
    let window;
    try {
      window = this.createBrowserWindow({
        show: false,
        width: 1280,
        height: 900,
        webPreferences: {
          partition,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
        },
      });
    } catch (error) {
      await isolatedSession.setProxy?.({ mode: "direct" }).catch(() => null);
      await isolatedSession.closeAllConnections?.().catch(() => null);
      await proxy.close();
      throw error;
    }
    window.webContents.on?.("login", (event, details, authInfo, callback) => {
      event.preventDefault();
      this.completeProxyLogin(proxy, details, authInfo, callback);
    });
    window.webContents.setWebRTCIPHandlingPolicy?.("disable_non_proxied_udp");
    window.webContents.setWindowOpenHandler((details) => this.windowOpenDecision(browser, details, partition));
    window.webContents.on("will-navigate", (event, url) => {
      try {
        if (!["http:", "https:"].includes(new URL(url).protocol)) event.preventDefault();
      } catch {
        event.preventDefault();
      }
    });
    const browser = {
      id,
      ownerSessionId,
      mode: "isolated",
      embedded: Boolean(window.view),
      mounted: false,
      window,
      webContents: window.webContents,
      proxy,
      isolatedSession,
      partition,
      url: "",
      title: "",
      console: [],
      networkFailures: [],
      tabs: [makeTab({ id: "main", webContents: window.webContents, window })],
      activeTabId: "main",
      sites: new Set(),
      paused: false,
      queue: Promise.resolve(),
      lastUsedAt: this.now(),
    };
    // A user may close the takeover window themselves. Release the session so
    // the next tool call reports "not found" instead of driving a dead window.
    window.on?.("closed", () => {
      if (browser.embedded) return;
      if (this.sessions.get(browser.id) !== browser) return;
      browser.closedByUser = true;
      this.close(browser).catch(() => undefined);
    });
    this.attachDebugCapture(browser, isolatedSession);
    this.trackEmbeddedTab(browser, browser.tabs[0]);
    this.startMaintenance();
    return browser;
  }

  windowOpenDecision(browser, details, partition) {
    if (!browser) return { action: "deny" };
    if (browser.embedded) {
      void this.withLock(browser, () => this.newTab(browser, details.url)).catch(error => { browser.error = boundedText(error.message, 240); this.onSessionChange(browser); });
      return { action: "deny" };
    }
    try {
      const protocol = new URL(details.url).protocol;
      if (!["http:", "https:"].includes(protocol)) return { action: "deny" };
    } catch {
      return { action: "deny" };
    }
    if ((browser.tabs || []).length >= MAX_TABS_PER_SESSION) return { action: "deny" };
    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        show: false,
        width: 1280,
        height: 900,
        webPreferences: {
          partition,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
        },
      },
    };
  }

  trackPopup(browser, childWindow, details) {
    if (!childWindow?.webContents) return;
    if (browser.tabs.some((tab) => tab.webContents === childWindow.webContents)) return;
    if (browser.tabs.length >= MAX_TABS_PER_SESSION) {
      childWindow.destroy?.();
      return;
    }
    const tab = makeTab({
      id: `popup_${randomUUID()}`,
      url: details?.url || childWindow.webContents.getURL?.() || "",
      webContents: childWindow.webContents,
      window: childWindow,
    });
    childWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    childWindow.webContents.setWebRTCIPHandlingPolicy?.("disable_non_proxied_udp");
    this.attachProxyLogin(childWindow.webContents, browser.proxy);
    childWindow.webContents.on("will-navigate", (event, url) => {
      try {
        if (!["http:", "https:"].includes(new URL(url).protocol)) event.preventDefault();
      } catch {
        event.preventDefault();
      }
    });
    childWindow.webContents.on("did-fail-load", (_event, code, description, url) => {
      this.appendNetworkFailure(browser, { code: Number(code), description: boundedText(description, 240), url: sanitizedUrl(url) });
    });
    childWindow.on?.("closed", () => {
      browser.tabs = browser.tabs.filter((item) => item !== tab);
      if (browser.activeTabId === tab.id) browser.activeTabId = browser.tabs[0]?.id || "";
      tab.automation?.dispose?.().catch?.(() => undefined);
    });
    browser.tabs.push(tab);
  }

  completeProxyLogin(proxy, _details, authInfo, callback) {
    if (!proxy) {
      callback();
      return;
    }
    if (authInfo?.isProxy && authInfo.host === proxy.host && Number(authInfo.port) === proxy.port) {
      callback(proxy.username, proxy.password);
      return;
    }
    callback();
  }

  attachProxyLogin(contents, proxy) {
    if (!contents?.on || !proxy) return;
    contents.on("login", (event, details, authInfo, callback) => {
      event.preventDefault();
      this.completeProxyLogin(proxy, details, authInfo, callback);
    });
  }

  async enforceIsolatedLimit(ownerSessionId) {
    const owned = [...this.sessions.values()].filter((browser) => browser.ownerSessionId === ownerSessionId && browser.mode === "isolated");
    if (owned.length < this.maxIsolatedSessions) return;
    const now = this.now();
    const idle = owned
      .filter((browser) => !browser.paused && now - (browser.lastUsedAt || now) >= this.idleMs)
      .sort((left, right) => (left.lastUsedAt || 0) - (right.lastUsedAt || 0))[0];
    if (idle) {
      await this.close(idle).catch(() => null);
      return;
    }
    throw capabilityError("browser_session_limit", `This task already has ${this.maxIsolatedSessions} active isolated browser sessions. Close one before opening another.`);
  }

  attachDebugCapture(browser, browserSession) {
    const attach = (contents) => {
      if (!contents?.on) return;
      contents.on("console-message", (...args) => {
        const details = args.find((item) => item && typeof item === "object" && Object.hasOwn(item, "message"));
        const message = boundedText(details?.message || args[2] || "");
        if (!message) return;
        this.appendConsole(browser, {
          level: boundedText(details?.level || args[1] || "info", 24),
          message,
          source: boundedText(details?.sourceId || args[4] || "", 240),
          line: Math.max(0, Number(details?.lineNumber || args[3] || 0)),
        });
      });
      contents.on("did-fail-load", (_event, code, description, url) => {
        if (code === -3) return;
        this.appendNetworkFailure(browser, { code: Number(code), description: boundedText(description, 240), url: sanitizedUrl(url) });
      });
    };
    attach(browser.webContents);
    browser.webContents?.on?.("did-create-window", (childWindow, details) => this.trackPopup(browser, childWindow, details));
    browserSession?.webRequest?.onErrorOccurred?.({ urls: ["http://*/*", "https://*/*"] }, (details) => {
      if (details.webContentsId && !(browser.tabs || []).some(tab => tab.webContents?.id === details.webContentsId)) return;
      this.appendNetworkFailure(browser, {
        code: boundedText(details.error || "request_failed", 80),
        description: boundedText(details.error || "Request failed.", 240),
        url: sanitizedUrl(details.url),
        resource_type: boundedText(details.resourceType || "other", 40),
      });
    });
  }

  appendConsole(browser, entry) {
    const recent = browser.console.slice(-4);
    // Electron's console-message and CDP's Runtime.consoleAPICalled can report
    // the same entry; keep one copy for the model.
    if (recent.some((item) => item.level === entry.level && item.message === entry.message && item.source === entry.source && item.line === entry.line)) return;
    browser.console.push({ ...entry, at: new Date().toISOString() });
    if (browser.console.length > MAX_BROWSER_DEBUG_ENTRIES) {
      browser.console.splice(0, browser.console.length - MAX_BROWSER_DEBUG_ENTRIES);
    }
  }

  appendNetworkFailure(browser, entry) {
    const recent = browser.networkFailures.slice(-4);
    if (recent.some((item) => item.code === entry.code && item.url === entry.url)) return;
    browser.networkFailures.push({ ...entry, at: new Date().toISOString() });
    if (browser.networkFailures.length > MAX_BROWSER_DEBUG_ENTRIES) {
      browser.networkFailures.splice(0, browser.networkFailures.length - MAX_BROWSER_DEBUG_ENTRIES);
    }
  }

  async createUserBrowser(ownerSessionId, mode, initialUrl, { maintenance = false } = {}) {
    if (!this.workspaceData || maintenance) return this.createUserBrowserProfile(ownerSessionId, mode, initialUrl, { maintenance });
    return this.workspaceData.createGuarded(ownerSessionId, () => this.createUserBrowserProfile(ownerSessionId, mode, initialUrl, { maintenance }), browser => this.close(browser));
  }

  async createUserBrowserProfile(ownerSessionId, mode, initialUrl, { maintenance = false } = {}) {
    const executable = findBrowserExecutable(mode);
    if (!executable) throw capabilityError("browser_not_installed", `${mode === "edge" ? "Microsoft Edge" : "Google Chrome"} is not installed.`);
    if (!maintenance) await this.confirm({
      title: `Connect My Mate ${mode === "edge" ? "Edge" : "Chrome"}`,
      message: `Allow this task to open and control a dedicated My Mate ${mode === "edge" ? "Edge" : "Chrome"} window?`,
      detail: `Destination: ${new URL(initialUrl).hostname}. This uses a separate persistent browser profile, not your normal browser profile. You can sign in there, and this task can read pages opened in its controlled tab.`,
      approveLabel: "Open browser",
    });
    const runtimeKey = `${mode}:${ownerSessionId}`;
    let runtime = this.userBrowsers.get(runtimeKey) || null;
    let page = null;
    if (runtime) {
      try {
        page = await createCdpPage(runtime.port, initialUrl, this.fetchImpl);
      } catch {
        this.userBrowsers.delete(runtimeKey);
        runtime = null;
      }
    }
    if (!runtime) {
      const port = await reserveLoopbackPort();
      const profilePath = this.workspaceData?.externalProfile(ownerSessionId, mode) || path.join(this.app.getPath("userData"), "browser-profiles", mode, createHash("sha256").update(ownerSessionId).digest("hex").slice(0, 32));
      fs.mkdirSync(profilePath, { recursive: true });
      const child = spawn(executable, [
        `--remote-debugging-port=${port}`,
        "--remote-debugging-address=127.0.0.1",
        `--user-data-dir=${profilePath}`,
        "--no-first-run",
        "--no-default-browser-check",
        ...(maintenance ? ["--headless=new", "--disable-gpu"] : []),
        initialUrl,
      ], { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
      page = await waitForCdpPage(port, this.fetchImpl);
      runtime = { port, processId: child.pid || null, exited: new Promise(resolve => child.once("exit", resolve)) };
      this.userBrowsers.set(runtimeKey, runtime);
    }
    const tab = makeTab({
      id: String(page.id || `tab_${randomUUID()}`),
      url: page.url || initialUrl,
      title: page.title || "",
      webSocketDebuggerUrl: page.webSocketDebuggerUrl,
    });
    const browser = {
      id: `browser_${randomUUID()}`,
      ownerSessionId,
      mode,
      runtimeKey,
      port: runtime.port,
      processId: runtime.processId,
      runtime,
      tabs: [tab],
      activeTabId: tab.id,
      url: tab.url || initialUrl,
      title: tab.title || "",
      console: [],
      networkFailures: [],
      sites: new Set([new URL(initialUrl).origin]),
      paused: false,
      queue: Promise.resolve(),
      lastUsedAt: this.now(),
    };
    return browser;
  }

  async clearExternalSiteData(ownerSessionId, mode, origin) {
    const browser = await this.createUserBrowser(ownerSessionId, mode, "about:blank", { maintenance: true });
    browser.paused = true;
    browser.userTakeover = true;
    this.sessions.set(browser.id, browser);
    try {
      const automation = await this.ensureAutomation(browser);
      await automation.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" });
    } finally { await this.close(browser); }
  }

  async ensureAutomation(browser) {
    if (browser.automation) return browser.automation;
    if (browser.mode === "isolated" || browser.mode === "local-preview") {
      const contents = activeContents(browser);
      const automationTab = activeTab(browser);
      if (!contents) throw capabilityError("browser_session_not_found", "Browser page is unavailable.");
      if (contents.debugger?.attach) {
        try {
          const automation = await createElectronAutomation(contents, {
            mode: browser.mode,
            maxChars: DEFAULT_MAX_CHARS,
            maxElements: DEFAULT_MAX_ELEMENTS,
            onConsole: browser.mode === "local-preview" ? undefined : (entry) => this.appendConsole(browser, entry),
            onNetworkFailure: browser.mode === "local-preview" ? undefined : (entry) => this.appendNetworkFailure(browser, entry),
            onDialog: (dialog) => { browser.lastDialog = dialog; },
            onClosed: () => {
              if (browser.automation === automation) browser.automation = null;
            },
          });
          if (browser.mode === "isolated" && automationTab) { automationTab.automation = automation; if (activeContents(browser) === contents) browser.automation = automation; }
          else if (browser.sharedPreview) { const tab = browser.tabs.find(item => item.webContents === contents); if (tab) tab.automation = automation; }
          else browser.automation = automation;
          if (activeContents(browser) !== contents) throw capabilityError("browser_tab_changed", "The active tab changed. Take a new browser_snapshot.");
          return automation;
        } catch (error) {
          if (error?.code === "browser_tab_changed") throw error;
          // Fall through to the bounded DOM driver when the debugger is
          // unavailable or DevTools already owns it.
        }
      }
      const automation = new LegacyDomAutomation({ webContents: contents, mode: browser.mode });
      browser.automation = automation;
      if (browser.mode === "isolated" && automationTab) automationTab.automation = automation;
      return automation;
    }
    const tab = this.requireActiveCdpTab(browser);
    if (tab.automation) {
      browser.automation = tab.automation;
      return tab.automation;
    }
    const automation = await createWebSocketAutomation(tab.webSocketDebuggerUrl, {
      mode: browser.mode,
      maxChars: DEFAULT_MAX_CHARS,
      maxElements: DEFAULT_MAX_ELEMENTS,
      WebSocketImpl: this.WebSocketImpl,
      onConsole: (entry) => this.appendConsole(browser, entry),
      onNetworkFailure: (entry) => this.appendNetworkFailure(browser, entry),
      onDialog: (dialog) => {
        browser.lastDialog = dialog;
        this.appendConsole(browser, { level: "warning", message: `JavaScript ${dialog.type}: ${dialog.message}`, source: dialog.url, line: 0 });
      },
      onTarget: (targetInfo) => this.adoptPopupTarget(browser, targetInfo).catch(() => undefined),
      onNavigation: (url) => {
        if (!browser.tabs.includes(tab)) return;
        tab.url = url;
        if (browser.activeTabId === tab.id) browser.url = url;
        this.onSessionChange(browser);
      },
      onClosed: () => {
        browser.tabs = browser.tabs.filter((item) => item !== tab);
        if (browser.activeTabId === tab.id) browser.activeTabId = browser.tabs[0]?.id || "";
        if (browser.automation === tab.automation) browser.automation = null;
      },
    });
    tab.automation = automation;
    tab.url = tab.url || "";
    browser.automation = automation;
    return automation;
  }

  requireActiveCdpTab(browser) {
    const tab = activeTab(browser);
    if (!tab) throw capabilityError("browser_tab_not_found", "The browser session has no active tab.");
    if (tab.webSocketDebuggerUrl) return tab;
    throw capabilityError("browser_cdp_unavailable", "The active Chrome/Edge tab no longer exposes automation.");
  }

  async adoptPopupTarget(browser, targetInfo) {
    if (browser.mode === "isolated" || browser.mode === "local-preview") return;
    if (targetInfo?.type !== "page" || !targetInfo.targetId) return;
    if (browser.tabs.some((tab) => tab.id === targetInfo.targetId)) return;
    if (browser.tabs.length >= MAX_TABS_PER_SESSION) return;
    try {
      const pages = await listCdpPages(browser.port, this.fetchImpl);
      const page = pages.find((item) => item.id === targetInfo.targetId);
      if (!page) return;
      // A popup may navigate anywhere. Only adopt it when the task is already
      // allowed on that origin; otherwise it stays a user-owned tab the task
      // cannot read or drive.
      const origin = originOf(page.url);
      const currentOrigin = originOf(browser.url);
      if (!origin || (origin !== currentOrigin && !browser.sites.has(origin))) return;
      browser.tabs.push(makeTab(page));
    } catch {}
  }

  async confirm({ title, message, detail, approveLabel }) {
    const response = await this.dialog.showMessageBox(this.getParentWindow(), {
      type: "question",
      title,
      message,
      detail,
      buttons: [approveLabel, "Cancel"],
      // Consent dialogs never approve on Enter; the user must choose the action.
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response.response !== 0) throw capabilityError("browser_action_denied", "Browser action was cancelled by the user.");
  }

  async confirmNavigation(browser, parsed) {
    const label = browser.mode === "edge" ? "Edge" : "Chrome";
    const current = sanitizedUrl(browser.url || "") || "no page yet";
    const response = await this.dialog.showMessageBox(this.getParentWindow(), {
      type: "warning",
      title: `Allow navigation to ${parsed.hostname}`,
      message: `Allow this task to navigate the My Mate ${label} profile to ${parsed.hostname}?`,
      detail: `The task can read and interact with that site for the rest of this task.\n\nCurrent page: ${current}\nBrowser: My Mate ${label} (dedicated profile)`,
      buttons: ["Allow", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      checkboxLabel: `Remember ${parsed.hostname} for this task`,
      // Remembering is a separate decision; never pre-check it.
      checkboxChecked: false,
    });
    if (response.response !== 0) throw capabilityError("browser_action_denied", "Browser action was cancelled by the user.");
    if (response.checkboxChecked !== false) browser.sites.add(parsed.origin);
  }

  async authorizeInteraction(browser, { action, entry, protectedAction = false }) {
    const protectedRisk = protectedAction || entry?.protected === true || (action === "click" && clickRisk(entry));
    if (browser.mode === "isolated" || browser.mode === "local-preview") {
      if (!protectedRisk) return;
    } else {
      const origin = originOf(browser.url);
      if (!protectedRisk && origin && browser.sites.has(origin)) return;
      if (!origin) {
        await this.confirmProtectedAction(action, entry, protectedRisk, browser);
        return;
      }
    }
    await this.confirmProtectedAction(action, entry, protectedRisk, browser);
  }

  async confirmProtectedAction(action, entry, protectedRisk, browser) {
    const origin = originOf(browser.url) || "the current site";
    const label = boundedText(entry?.name || entry?.label || action, 160);
    const ref = boundedText(entry?.ref || "", 32);
    const pageTitle = boundedText(browser.title || "", 120);
    const target = [label, ref ? `(${ref})` : ""].filter(Boolean).join(" ");
    const context = [
      pageTitle ? `Page: ${pageTitle}` : "",
      `Browser: ${browser.mode === "isolated" ? "isolated" : browser.mode === "local-preview" ? "local Preview" : `My Mate ${browser.mode === "edge" ? "Edge" : "Chrome"}`}`,
    ].filter(Boolean).join(" · ");
    const response = await this.dialog.showMessageBox(this.getParentWindow(), {
      type: "warning",
      title: protectedRisk ? "Confirm sensitive browser action" : "Allow browser interaction",
      message: protectedRisk
        ? `Allow this task to ${action} "${target}" on ${origin}?`
        : `Allow this task to ${action} on ${origin}?`,
      detail: `${
        protectedRisk
          ? "This looks like a password, secret, payment, or destructive control. Review the page before approving."
          : "Interactions can submit forms or change data on the current site."
      }\n\n${context}`,
      buttons: ["Allow", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      ...(protectedRisk ? {} : { checkboxLabel: "Remember this site for this task", checkboxChecked: false }),
    });
    if (response.response !== 0) throw capabilityError("browser_action_denied", "Browser action was cancelled by the user.");
    if (!protectedRisk && response.checkboxChecked !== false) {
      const originValue = originOf(browser.url);
      if (originValue) browser.sites.add(originValue);
    }
  }

  async navigateSession(browser, url, readOnlyExtract = false) {
    browser.proxy?.clearFailureForUrl?.(url);
    const contents = activeContents(browser);
    if (browser.mode === "isolated" || browser.mode === "local-preview") {
      if (!contents?.loadURL) throw capabilityError("browser_session_not_found", "Browser page is unavailable.");
      const tab = activeTab(browser);
      if (tab) tab.url = url;
      browser.url = url;
      if (readOnlyExtract && !browser.embedded && browser.mode !== "local-preview") {
        const domReady = new Promise((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(capabilityError("browser_dom_ready_timeout", "Browser page DOM did not become ready in time.")),
            15_000,
          );
          contents.once("dom-ready", () => {
            clearTimeout(timeout);
            resolve();
          });
        });
        void contents.loadURL(url).catch(() => undefined);
        await domReady;
        await sleep(350);
        // A local Preview is a user-visible surface; freezing it with stop()
        // would interrupt the page the user is watching. Hidden isolated
        // windows still stop nonessential loading after DOM readiness.
        if (browser.mode !== "local-preview" && !browser.embedded && contents.isLoading?.() === true) contents.stop?.();
      } else {
        await withTimeout(
          contents.loadURL(url).catch(error => {
            const failure = browser.proxy?.failureForUrl?.(url);
            const reason = capabilityError(failure?.code || "browser_navigate_failed", failure?.message || boundedText(error.message, 240));
            if (tab) { tab.status = "error"; tab.error = `${reason.code}: ${reason.message}`; }
            this.onSessionChange(browser);
            throw reason;
          }),
          BROWSER_NAVIGATION_TIMEOUT_MS,
          "browser_navigate_timeout",
          "Browser navigation timed out.",
        );
      }
    } else {
      const automation = await this.ensureAutomation(browser);
      const result = await automation.send("Page.navigate", { url }, { timeoutMs: BROWSER_NAVIGATION_TIMEOUT_MS });
      if (result?.errorText) throw capabilityError("browser_navigate_failed", boundedText(result.errorText, 240));
      await automation.waitFor({ loaded: true, timeoutMs: 15_000 }).catch(() => null);
      await sleep(250);
    }
    browser.url = url;
    const navigatedTab = activeTab(browser);
    if (navigatedTab) navigatedTab.url = url;
    browser.automation?.refs?.clear?.();
  }

  async evaluate(browser, expression) {
    if (browser.automation) {
      try {
        return await browser.automation.evaluate(expression);
      } catch {}
    }
    if (browser.client?.evaluate) return await browser.client.evaluate(expression);
    const contents = activeContents(browser);
    if (contents?.executeJavaScript) return await contents.executeJavaScript(expression, true);
    return null;
  }

  async state(browser, extra = {}) {
    let state = null;
    if (browser.automation) {
      state = await browser.automation.titleAndUrl().catch(() => null);
    }
    if (!state && browser.client?.evaluate) {
      state = await browser.client.evaluate(`({ url: location.href, title: document.title || "" })`).catch(() => null);
    }
    const contents = activeContents(browser);
    const currentUrl = contents?.getURL?.() || "";
    browser.url = currentUrl || state?.url || browser.url || "";
    browser.title = state?.title || browser.title || "";
    if (browser.mode === "local-preview" && !browser.allowedOrigins.has(originOf(browser.url))) {
      browser.url = browser.allowedOrigin;
    }
    const currentTab = activeTab(browser);
    if (currentTab) { currentTab.url = browser.url; currentTab.title = browser.title; }
    return {
      ok: true,
      browser_session_id: browser.id,
      mode: browser.mode,
      owner_task_id: browser.ownerSessionId,
      active_tab_id: browser.activeTabId,
      control_owner: browser.paused ? "user" : "agent",
      url: sanitizedUrl(browser.url),
      title: boundedText(browser.title || "", 300),
      visible: browser.sharedPreview ? browser.sharedPreview.getState().mounted : browser.embedded ? browser.mounted === true : browser.mode !== "isolated" || Boolean(browser.window?.isVisible?.()),
      paused: browser.paused === true,
      tab_count: (browser.tabs || []).length,
      ...(browser.embedded ? { shared_surface: true, page_status: this.surfaceState(browser).status, storage_scope: "task", login_retention: "persistent_task_profile", mounted: browser.mounted === true } : {}),
      ...(browser.sharedPreview ? { shared_surface: true, page_status: browser.sharedPreview.getState().status, storage_scope: "task", login_retention: "persistent_task_profile" } : {}),
      ...(browser.mode === "local-preview" ? { allowed_origins: [...browser.allowedOrigins] } : {}),
      ...(browser.lastDialog ? { pending_dialog: browser.lastDialog } : {}),
      untrusted_content: true,
      ...extra,
    };
  }

  async snapshot(browser, args = {}) {
    const automation = await this.ensureAutomation(browser);
    const maxChars = clampNumber(args.max_chars, MIN_MAX_CHARS, MAX_MAX_CHARS, DEFAULT_MAX_CHARS);
    const maxElements = clampNumber(args.max_elements, MIN_MAX_ELEMENTS, MAX_MAX_ELEMENTS, DEFAULT_MAX_ELEMENTS);
    const result = await withTimeout(
      automation.snapshot({ maxChars, maxElements }),
      BROWSER_SNAPSHOT_TIMEOUT_MS,
      "browser_snapshot_timeout",
      "Browser page snapshot timed out after 30000 ms.",
    );
    if (!result || typeof result !== "object") throw capabilityError("browser_snapshot_failed", "Browser page could not be read.");
    browser.url = result.url || browser.url;
    browser.title = result.title || browser.title;
    const currentTab = activeTab(browser);
    if (currentTab) { currentTab.url = browser.url; currentTab.title = browser.title; }
    return {
      ok: true,
      browser_session_id: browser.id,
      mode: browser.mode,
      ...result,
      untrusted_content: true,
    };
  }

  async afterAction(browser, automation, args, extra) {
    await sleep(POST_ACTION_SETTLE_MS);
    const state = await this.state(browser, extra);
    if (args.include_snapshot === false) return state;
    const maxChars = clampNumber(args.snapshot_max_chars, MIN_MAX_CHARS, MAX_MAX_CHARS, POST_ACTION_SNAPSHOT_CHARS);
    try {
      const snapshot = await withTimeout(
        automation.snapshot({ maxChars, maxElements: DEFAULT_MAX_ELEMENTS }),
        BROWSER_SNAPSHOT_TIMEOUT_MS,
        "browser_snapshot_timeout",
        "Browser page snapshot timed out after 30000 ms.",
      );
      browser.url = snapshot.url || browser.url;
      browser.title = snapshot.title || browser.title;
      const currentTab = activeTab(browser);
      if (currentTab) { currentTab.url = browser.url; currentTab.title = browser.title; }
      return { ...state, snapshot, untrusted_content: true };
    } catch (error) {
      return {
        ...state,
        snapshot_error: { code: error?.code || "browser_snapshot_failed", message: boundedText(error?.message || "Snapshot failed.", 240) },
      };
    }
  }

  assertActiveInput(browser, automation) {
    if (browser.paused) throw capabilityError("browser_paused_for_user", "User control is active. Wait for the user to resume the browser.");
    if (browser.automation !== automation) throw capabilityError("browser_tab_changed", "The active tab changed. Take a new browser_snapshot before acting.");
  }

  async click(browser, args) {
    normalizeElementRef(args.ref);
    const automation = await this.ensureAutomation(browser);
    const entry = automation.requireRef(args.ref);
    await this.authorizeInteraction(browser, { action: "click", entry });
    this.assertActiveInput(browser, automation);
    const result = await automation.click(args.ref, {
      button: args.button,
      clickCount: args.click_count,
    });
    return await this.afterAction(browser, automation, args, {
      clicked_ref: args.ref,
      interaction_method: result?.method || "input",
    });
  }

  async type(browser, args) {
    normalizeElementRef(args.ref);
    const content = String(args.text ?? "");
    if (content.length > MAX_BROWSER_TEXT) throw capabilityError("browser_text_too_long", "Browser input is limited to 4000 characters.");
    const automation = await this.ensureAutomation(browser);
    const entry = automation.requireRef(args.ref);
    await this.authorizeInteraction(browser, {
      action: "type into",
      entry,
      protectedAction: entry?.protected === true || entry?.sensitive === true,
    });
    this.assertActiveInput(browser, automation);
    const result = await automation.type(args.ref, content);
    return await this.afterAction(browser, automation, args, {
      typed_ref: args.ref,
      typed_length: content.length,
      value_length: result?.value_length,
      submitted: false,
    });
  }

  async press(browser, args) {
    const key = String(args.key || "").trim();
    if (!key) throw capabilityError("browser_key_invalid", "A key name is required.");
    const automation = await this.ensureAutomation(browser);
    const entry = args.ref ? automation.requireRef(args.ref) : null;
    if (args.ref) normalizeElementRef(args.ref);
    await this.authorizeInteraction(browser, { action: `press ${key}`, entry });
    this.assertActiveInput(browser, automation);
    await automation.press(key, { ref: args.ref });
    return await this.afterAction(browser, automation, args, { pressed_key: key, ref: args.ref || null });
  }

  async hover(browser, args) {
    normalizeElementRef(args.ref);
    const automation = await this.ensureAutomation(browser);
    automation.requireRef(args.ref);
    this.assertActiveInput(browser, automation);
    await automation.hover(args.ref);
    return await this.afterAction(browser, automation, { include_snapshot: false, ...args }, { hovered_ref: args.ref });
  }

  async drag(browser, args) {
    normalizeElementRef(args.from_ref);
    normalizeElementRef(args.to_ref);
    if (args.from_ref === args.to_ref) {
      throw capabilityError("browser_drag_invalid", "The drag source and drop target must differ.");
    }
    const automation = await this.ensureAutomation(browser);
    const from = automation.requireRef(args.from_ref);
    const to = automation.requireRef(args.to_ref);
    await this.authorizeInteraction(browser, {
      action: "drag",
      entry: from,
      protectedAction: from?.protected === true || to?.protected === true,
    });
    this.assertActiveInput(browser, automation);
    const result = await automation.drag(args.from_ref, args.to_ref);
    return await this.afterAction(browser, automation, args, {
      dragged_from_ref: args.from_ref,
      dragged_to_ref: args.to_ref,
      interaction_method: result?.method || "input",
    });
  }

  async scroll(browser, args) {
    const automation = await this.ensureAutomation(browser);
    if (args.ref) normalizeElementRef(args.ref);
    this.assertActiveInput(browser, automation);
    await automation.scroll({
      deltaX: args.delta_x,
      deltaY: args.delta_y,
      ref: args.ref,
    });
    return await this.afterAction(browser, automation, { include_snapshot: false, ...args }, {
      scrolled: true,
      delta_x: Number(args.delta_x || 0),
      delta_y: Number(args.delta_y || 0),
    });
  }

  async select(browser, args) {
    normalizeElementRef(args.ref);
    const automation = await this.ensureAutomation(browser);
    const entry = automation.requireRef(args.ref);
    await this.authorizeInteraction(browser, { action: "select an option", entry });
    this.assertActiveInput(browser, automation);
    const result = await automation.selectOption(args.ref, args.value);
    return await this.afterAction(browser, automation, args, {
      selected_ref: args.ref,
      selected_value: result?.value,
    });
  }

  async waitFor(browser, args) {
    const automation = await this.ensureAutomation(browser);
    const result = await automation.waitFor({
      text: args.text,
      selector: args.selector,
      url: args.url,
      loaded: args.loaded === true,
      networkIdle: args.network_idle === true,
      timeoutMs: args.timeout_ms,
      idleMs: args.idle_ms,
    });
    return await this.afterAction(browser, automation, { ...args, include_snapshot: args.include_snapshot !== false }, {
      matched: result?.matched === true,
      waited_ms: result?.waited_ms || 0,
    });
  }

  async back(browser) {
    if (browser.mode === "isolated" || browser.mode === "local-preview") {
      const history = activeContents(browser)?.navigationHistory;
      if (!history?.canGoBack?.()) throw capabilityError("browser_history_empty", "Browser session has no previous page.");
      history.goBack();
      await sleep(300);
    } else {
      const automation = await this.ensureAutomation(browser);
      const history = await automation.send("Page.getNavigationHistory");
      const target = history.entries?.find((entry) => entry.id === history.currentIndex - 1) || history.entries?.[history.currentIndex - 1];
      if (!target) throw capabilityError("browser_history_empty", "Browser session has no previous page.");
      await automation.send("Page.navigateToHistoryEntry", { entryId: target.id });
      await sleep(300);
    }
    browser.automation?.refs?.clear?.();
    return await this.state(browser);
  }

  async reload(browser) {
    if (browser.mode === "isolated" || browser.mode === "local-preview") {
      await activeContents(browser)?.reload?.();
    } else {
      const automation = await this.ensureAutomation(browser);
      await automation.send("Page.reload", { ignoreCache: true });
      await sleep(300);
    }
    browser.automation?.refs?.clear?.();
    return await this.state(browser, { reloaded: true });
  }

  async tabs(browser) {
    if (browser.mode === "local-preview") {
      if (browser.sharedPreview) {
        const shared = browser.sharedPreview.getState();
        return { ...(await this.state(browser)), active_tab_id: shared.active_tab_id, items: shared.tabs };
      }
      return {
        ...(await this.state(browser)),
        active_tab_id: "preview",
        items: [{ tab_id: "preview", url: sanitizedUrl(browser.url), title: browser.title || "", active: true }],
      };
    }
    if (browser.mode === "isolated") {
      return {
        ...(await this.state(browser)),
        active_tab_id: browser.activeTabId,
        items: (browser.tabs || []).map((tab) => ({
          tab_id: tab.id,
          url: sanitizedUrl(tab.webContents?.getURL?.() || tab.url || ""),
          title: boundedText(tab.webContents?.getTitle?.() || tab.title || "", 200),
          active: tab.id === browser.activeTabId,
        })),
      };
    }
    let live = [];
    try {
      live = await listCdpPages(browser.port, this.fetchImpl);
    } catch {}
    const byId = new Map(live.map((page) => [page.id, page]));
    for (const tab of browser.tabs || []) {
      const page = byId.get(tab.id);
      if (page) { tab.url = page.url; tab.title = page.title; }
    }
    return {
      ...(await this.state(browser)),
      active_tab_id: browser.activeTabId,
      items: (browser.tabs || []).map((tab) => {
        const page = byId.get(tab.id);
        return {
          tab_id: tab.id,
          url: sanitizedUrl(page?.url || tab.url || ""),
          title: boundedText(page?.title || tab.title || "", 200),
          active: tab.id === browser.activeTabId,
        };
      }),
    };
  }

  async switchTab(browser, tabId) {
    const id = String(tabId || "").trim();
    if (browser.mode === "local-preview") {
      if (browser.sharedPreview) {
        browser.sharedPreview.switchTab(id);
        browser.automation?.refs?.clear?.();
        return await this.state(browser);
      }
      if (id !== "preview") throw capabilityError("browser_tabs_unsupported", "The local Preview has a single tab.");
      return await this.state(browser);
    }
    const tab = (browser.tabs || []).find((item) => item.id === id);
    if (!tab) throw capabilityError("browser_tab_not_found", "The requested tab does not belong to this browser session.");
    if (browser.mode === "isolated") {
      const mounted = browser.mounted;
      if (mounted) this.unmountSurface(browser);
      for (const item of browser.tabs) item.automation?.refs?.clear?.();
      browser.activeTabId = tab.id;
      browser.automation = tab.automation || null;
      browser.automation?.refs?.clear?.();
      if (mounted) this.mountSurface(browser, browser.mountBounds);
      return await this.state(browser, { active_tab_id: tab.id });
    }
    await activateCdpPage(browser.port, tab.id, this.fetchImpl);
    browser.activeTabId = tab.id;
    browser.automation = tab.automation || null;
    browser.automation?.refs?.clear?.();
    return await this.state(browser, { active_tab_id: tab.id });
  }

  async newTab(browser, url) {
    if (browser.sharedPreview) {
      await browser.sharedPreview.newTab(url);
      return await this.state(browser, { created: true });
    }
    if (browser.mode === "local-preview") throw capabilityError("browser_tabs_unsupported", "The local Preview cannot open additional tabs.");
    const target = browser.mode === "isolated"
      ? assertIsolatedBrowserUrl(url)
      : await assertUserBrowserUrl(url);
    if ((browser.tabs || []).length >= MAX_TABS_PER_SESSION) {
      throw capabilityError("browser_tab_limit", `A browser session can own at most ${MAX_TABS_PER_SESSION} tabs.`);
    }
    // A new tab is navigation too: it needs the same per-origin consent as
    // browser_navigate so a task cannot reach an unapproved origin sideways.
    if (browser.mode !== "isolated" && !browser.sites.has(target.origin)) {
      await this.confirmNavigation(browser, target);
      if (browser.paused) throw capabilityError("browser_paused_for_user", "User control is active. Wait for the user to resume the browser.");
    }
    if (browser.mode === "isolated") {
      const tab = await this.createIsolatedTab(browser, target.href);
      await this.switchTab(browser, tab.id);
      browser.url = target.href;
      return await this.state(browser, { created: true, active_tab_id: tab.id });
    }
    const page = await createCdpPage(browser.port, target.href, this.fetchImpl);
    const tab = makeTab({
      id: String(page.id || `tab_${randomUUID()}`),
      url: page.url || target.href,
      title: page.title || "",
      webSocketDebuggerUrl: page.webSocketDebuggerUrl,
    });
    browser.tabs.push(tab);
    browser.activeTabId = tab.id;
    browser.automation = null;
    await activateCdpPage(browser.port, tab.id, this.fetchImpl);
    return await this.state(browser, { created: true, active_tab_id: tab.id });
  }

  async createIsolatedTab(browser, url) {
    const child = this.createBrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      webPreferences: {
        partition: browser.partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
      },
    });
    const tab = makeTab({
      id: `tab_${randomUUID()}`,
      url,
      webContents: child.webContents,
      window: child,
    });
    child.webContents.setWindowOpenHandler((details) => this.windowOpenDecision(browser, details, browser.partition));
    child.webContents.setWebRTCIPHandlingPolicy?.("disable_non_proxied_udp");
    this.attachProxyLogin(child.webContents, browser.proxy);
    child.webContents.on("will-navigate", (event, target) => {
      try {
        if (!["http:", "https:"].includes(new URL(target).protocol)) event.preventDefault();
      } catch {
        event.preventDefault();
      }
    });
    child.webContents.on("console-message", (...args) => {
      const details = args.find((item) => item && typeof item === "object" && Object.hasOwn(item, "message"));
      const message = boundedText(details?.message || args[2] || "");
      if (message) this.appendConsole(browser, { level: boundedText(details?.level || "info", 24), message, source: "", line: 0 });
    });
    child.webContents.on("did-fail-load", (_event, code, description, failedUrl) => {
      if (code === -3) return;
      this.appendNetworkFailure(browser, { code: Number(code), description: boundedText(description, 240), url: sanitizedUrl(failedUrl) });
    });
    child.on?.("closed", () => {
      if (browser.embedded) return;
      browser.tabs = browser.tabs.filter((item) => item !== tab);
      if (browser.activeTabId === tab.id) browser.activeTabId = browser.tabs[0]?.id || "";
      tab.automation?.dispose?.().catch?.(() => undefined);
    });
    browser.tabs.push(tab);
    this.trackEmbeddedTab(browser, tab);
    await this.switchTab(browser, tab.id);
    await this.navigateSession(browser, url);
    return tab;
  }

  async closeTab(browser, tabId) {
    if (browser.sharedPreview) {
      await browser.sharedPreview.closeTab(tabId);
      return await this.state(browser, { closed_tab_id: tabId });
    }
    const id = String(tabId || "").trim();
    if (browser.mode === "local-preview") throw capabilityError("browser_tabs_unsupported", "The local Preview cannot close individual tabs.");
    if ((browser.tabs || []).length <= 1) throw capabilityError("browser_last_tab", "Use browser_close to close the last tab.");
    const tab = browser.tabs.find((item) => item.id === id);
    if (!tab) throw capabilityError("browser_tab_not_found", "The requested tab does not belong to this browser session.");
    browser.closedTabs ||= [];
    browser.closedTabs.push(tab.webContents?.getURL?.() || tab.url);
    browser.closedTabs = browser.closedTabs.slice(-MAX_TABS_PER_SESSION);
    if (browser.embedded && browser.activeTabId === tab.id) await this.switchTab(browser, browser.tabs.find(item => item !== tab).id);
    await tab.automation?.dispose?.().catch?.(() => undefined);
    if (browser.mode === "isolated") {
      if (tab.window && !tab.window.isDestroyed?.()) tab.window.destroy?.();
    } else {
      await closeCdpPage(browser.port, tab.id, this.fetchImpl);
    }
    browser.tabs = browser.tabs.filter((item) => item !== tab);
    if (browser.activeTabId === tab.id) {
      browser.activeTabId = browser.tabs[0]?.id || "";
      browser.automation = browser.tabs[0]?.automation || null;
    }
    return await this.state(browser, { closed_tab_id: id });
  }

  async consoleEntries(browser) {
    const preview = browser.mode === "local-preview";
    const captured = preview || Array.isArray(browser.console);
    const items = preview ? browser.getConsole() : browser.console || [];
    return { ...(await this.state(browser)), items: items.slice(-MAX_BROWSER_DEBUG_ENTRIES), bounded: true, captured };
  }

  async networkFailures(browser) {
    const preview = browser.mode === "local-preview";
    const captured = preview || Array.isArray(browser.networkFailures);
    const items = preview ? browser.getNetworkFailures() : browser.networkFailures || [];
    return { ...(await this.state(browser)), items: items.slice(-MAX_BROWSER_DEBUG_ENTRIES), bounded: true, captured };
  }

  async setViewport(browser, mode) {
    const viewport = mode === "mobile" ? "mobile" : "desktop";
    if (browser.embedded) {
      browser.viewport = viewport;
      if (browser.mounted) this.mountSurface(browser, browser.mountBounds);
      this.onSessionChange(browser);
      return this.state(browser, { viewport });
    }
    if (browser.mode === "local-preview") {
      await browser.setViewport(viewport);
    } else if (browser.mode === "isolated") {
      const tab = activeTab(browser);
      tab?.window?.setBounds?.(viewport === "mobile"
        ? { width: 390, height: 844 }
        : { width: 1280, height: 900 });
    } else {
      const automation = await this.ensureAutomation(browser);
      if (viewport === "mobile") {
        await automation.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      } else {
        await automation.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
      }
    }
    browser.automation?.refs?.clear?.();
    return await this.state(browser, { viewport });
  }

  async pause(browser) {
    browser.paused = true;
    this.onSessionChange(browser);
    if (browser.mode === "isolated" && !browser.embedded) {
      browser.window?.show?.();
      browser.window?.focus?.();
    } else if (browser.mode !== "local-preview" && !browser.embedded) {
      await activateCdpPage(browser.port, browser.activeTabId, this.fetchImpl);
    }
    return {
      ...(await this.state(browser)),
      paused: true,
      takeover: true,
      instruction: "The user can now interact with the browser. Call browser_resume when they are finished.",
    };
  }

  async resume(browser) {
    if (browser.userTakeover) throw capabilityError("browser_paused_for_user", "The user took control. Only the user can resume model input from the browser panel.");
    browser.paused = false;
    this.onSessionChange(browser);
    if (browser.mode === "isolated") browser.window?.hide?.();
    return { ...(await this.state(browser)), paused: false, takeover: false };
  }

  async screenshot(browser) {
    let bytes;
    if (browser.mode === "isolated" || browser.mode === "local-preview") {
      bytes = (await activeContents(browser).capturePage()).toPNG();
    } else {
      const automation = await this.ensureAutomation(browser);
      const result = await automation.screenshot();
      bytes = result.bytes;
    }
    if (!bytes.length || bytes.length > MAX_BROWSER_SCREENSHOT_BYTES) {
      throw capabilityError("browser_screenshot_too_large", "Browser screenshot exceeded the bounded evidence limit.");
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    const root = path.join(this.app.getPath("userData"), "browser-evidence", encodeURIComponent(browser.ownerSessionId));
    fs.mkdirSync(root, { recursive: true });
    const filename = `${Date.now()}-${digest.slice(0, 12)}.png`;
    fs.writeFileSync(path.join(root, filename), bytes);
    return {
      ...(await this.state(browser)),
      evidence_reference: `desktop-browser://${encodeURIComponent(browser.ownerSessionId)}/${filename}`,
      mime_type: "image/png",
      size_bytes: bytes.length,
      sha256: digest,
    };
  }

  readScreenshotEvidence(ownerSessionId, result) {
    const prefix = `desktop-browser://${encodeURIComponent(ownerSessionId)}/`;
    const reference = typeof result?.evidence_reference === "string" ? result.evidence_reference : "";
    const filename = reference.startsWith(prefix) ? reference.slice(prefix.length) : "";
    if (!/^\d+-[a-f0-9]{12}\.png$/u.test(filename)) {
      throw capabilityError("browser_screenshot_invalid", "Screenshot must belong to the executing browser Session.");
    }
    const filePath = path.join(this.app.getPath("userData"), "browser-evidence", encodeURIComponent(ownerSessionId), filename);
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_BROWSER_SCREENSHOT_BYTES || stat.size !== result.size_bytes) {
      throw capabilityError("browser_screenshot_invalid", "Screenshot file does not match the bounded capture result.");
    }
    const bytes = fs.readFileSync(filePath);
    if (createHash("sha256").update(bytes).digest("hex") !== result.sha256) {
      throw capabilityError("browser_screenshot_invalid", "Screenshot digest does not match the capture result.");
    }
    return { data: bytes.toString("base64") };
  }

  pruneEvidence(options = {}) {
    if (!this.app?.getPath) return { scanned: 0, removed: 0, owners: 0 };
    return pruneEvidenceDirectory(path.join(this.app.getPath("userData"), "browser-evidence"), options);
  }

  async close(browser) {
    this.workspaceData?.forget(browser.ownerSessionId, browser.id);
    if (browser.recoveryId && browser.recoveryId !== browser.id) this.workspaceData?.forget(browser.ownerSessionId, browser.recoveryId);
    this.sessions.delete(browser.id);
    const drivers = new Set();
    if (browser.automation) drivers.add(browser.automation);
    for (const tab of browser.tabs || []) if (tab.automation) drivers.add(tab.automation);
    if (browser.mode === "isolated") {
      if (browser.embedded) this.unmountSurface(browser);
      browser.isolatedSession?.flushStorageData?.();
      await browser.isolatedSession?.cookies?.flushStore?.().catch(() => null);
      for (const driver of drivers) await driver.dispose?.().catch?.(() => undefined);
      for (const tab of browser.tabs || []) {
        if (tab.window && tab.window !== browser.window && !tab.window.isDestroyed?.()) tab.window.destroy?.();
      }
      if (browser.window && !browser.window.isDestroyed?.()) browser.window.destroy();
      await browser.isolatedSession?.setProxy?.({ mode: "direct" }).catch(() => null);
      await browser.isolatedSession?.closeAllConnections?.().catch(() => null);
      await browser.proxy?.close?.().catch(() => null);
      browser.automation = null;
    } else if (browser.mode === "local-preview") {
      await browser.automation?.dispose?.().catch?.(() => undefined);
      browser.automation = null;
      await browser.closeSurface();
    } else {
      const hasSibling = [...this.sessions.values()].some((item) => item.mode === browser.mode && item.ownerSessionId === browser.ownerSessionId);
      if (browser.client) {
        if (hasSibling) await browser.client.send("Page.close").catch(() => null);
        else {
          await browser.client.send("Browser.close").catch(() => null);
          this.userBrowsers.delete(browser.runtimeKey || `${browser.mode}:${browser.ownerSessionId}`);
        }
        browser.client.close();
      } else {
        if (hasSibling) {
          for (const tab of browser.tabs || []) await closeCdpPage(browser.port, tab.id, this.fetchImpl);
        } else {
          for (const tab of browser.tabs || []) await closeCdpPage(browser.port, tab.id, this.fetchImpl);
          await browser.automation?.send?.("Browser.close").catch?.(() => null);
          if (browser.processId) {
            // Chromium flushes persistent cookies while exiting. Killing it
            // immediately after Browser.close loses recently changed logins.
            let timer;
            const exited = browser.runtime?.exited && await Promise.race([
              browser.runtime.exited.then(() => true),
              new Promise(resolve => { timer = setTimeout(() => resolve(false), 5000); }),
            ]).finally(() => clearTimeout(timer));
            if (!exited) { try { process.kill(browser.processId); } catch {} }
          }
          this.userBrowsers.delete(browser.runtimeKey || `${browser.mode}:${browser.ownerSessionId}`);
        }
      }
      for (const driver of drivers) await driver.dispose?.().catch?.(() => undefined);
      browser.automation = null;
    }
    this.onSessionChange?.(browser);
    return { ok: true, browser_session_id: browser.id, mode: browser.mode, closed: true };
  }

  async closeOwner(ownerSessionId) {
    const closed = [];
    for (const browser of [...this.sessions.values()]) {
      if (browser.ownerSessionId !== ownerSessionId) continue;
      closed.push(browser.id);
      await this.close(browser).catch(() => null);
    }
    return closed;
  }

  // ---------------------------------------------------------------------------
  // User-facing session control. The Studio renders this summary so the user can
  // see who owns a browser, what it is on, and take it over without waiting for
  // the model to call browser_pause.
  sessionSummary(browser) {
    const now = this.now();
    return {
      browser_session_id: browser.id,
      owner_task_id: browser.ownerSessionId,
      active_tab_id: browser.activeTabId,
      shared_surface: Boolean(browser.sharedPreview),
      ...(browser.embedded ? { shared_surface: true, embedded: true, surface: this.surfaceState(browser) } : {}),
      control_owner: browser.paused ? "user" : "agent",
      mode: browser.mode,
      url: sanitizedUrl(browser.sharedPreview?.getState().url || browser.url || ""),
      title: boundedText(activeContents(browser)?.getTitle?.() || browser.title || "", 200),
      paused: Boolean(browser.paused),
      tab_count: (browser.tabs || []).length,
      tabs: (browser.tabs || []).map((tab) => ({
        tab_id: tab.id,
        url: sanitizedUrl(tab.webContents?.getURL?.() || tab.url || ""),
        title: boundedText(tab.webContents?.getTitle?.() || tab.title || "", 200),
      })),
      ...(browser.sharedPreview ? { surface: { ...browser.sharedPreview.getState(), paused: browser.paused === true } } : {}),
      sites: browser.mode === "chrome" || browser.mode === "edge"
        ? [...(browser.sites || [])].map((site) => sanitizedUrl(site)).filter(Boolean)
        : [],
      idle_ms: Math.max(0, Math.round(now - (browser.lastUsedAt || now))),
    };
  }

  listSessions(ownerSessionId) {
    const owner = String(ownerSessionId || "").trim();
    if (!owner) return [];
    return [...this.sessions.values()]
      .filter((browser) => browser.ownerSessionId === owner)
      .map((browser) => this.sessionSummary(browser));
  }

  async pauseSession(ownerSessionId, browserSessionId) {
    const browser = this.requireSession(ownerSessionId, browserSessionId);
    browser.userTakeover = true;
    browser.paused = true;
    this.onSessionChange(browser);
    await this.withLock(browser, async () => { await this.pause(browser); });
    return this.sessionSummary(browser);
  }

  async resumeSession(ownerSessionId, browserSessionId) {
    const browser = this.requireSession(ownerSessionId, browserSessionId);
    browser.userTakeover = false;
    if (browser.paused) await this.withLock(browser, async () => { await this.resume(browser); });
    return this.sessionSummary(browser);
  }

  async closeSession(ownerSessionId, browserSessionId) {
    const browser = this.requireSession(ownerSessionId, browserSessionId);
    await this.close(browser);
    return { browser_session_id: browser.id, closed: true };
  }

  revokeSite(ownerSessionId, browserSessionId, origin) {
    const browser = this.requireSession(ownerSessionId, browserSessionId);
    if (browser.mode !== "chrome" && browser.mode !== "edge") {
      throw capabilityError("browser_sites_unsupported", "Only Chrome and Edge sessions keep per-origin grants.");
    }
    const value = originOf(origin);
    if (!value) throw capabilityError("browser_origin_invalid", "A valid HTTP or HTTPS origin is required.");
    browser.sites.delete(value);
    return this.sessionSummary(browser);
  }

  async closeAll(options = {}) {
    for (const browser of [...this.sessions.values()]) await this.close(browser).catch(() => null);
    if (options.terminateUserBrowsers === true) {
      for (const runtime of this.userBrowsers.values()) {
        if (runtime.processId) {
          try { process.kill(runtime.processId); } catch {}
        }
      }
      this.userBrowsers.clear();
    }
    this.stopMaintenance();
  }
}

module.exports = {
  BrowserCapabilityHost,
  CAPABILITY_IDS,
  activeContents,
  assertIsolatedBrowserUrl,
  assertPublicBrowserUrl,
  assertUserBrowserUrl,
  browserExecutableCandidates,
  findBrowserExecutable,
  isPrivateAddress,
  normalizeElementRef,
};
