const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { MAX_DEBUG_TEXT, boundedText, sanitizedUrl } = require("./browser-text.cjs");
const { pruneEvidenceDirectory } = require("./evidence-gc.cjs");

const MAX_DEBUG_ENTRIES = 100;
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

function previewSurfaceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeId(value, label) {
  const id = String(value || "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{2,159}$/u.test(id)) {
    throw previewSurfaceError("preview_identity_invalid", `${label} is invalid.`);
  }
  return id;
}

function normalizeOrigin(value) {
  try {
    const parsed = new URL(String(value || ""));
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
    return parsed.origin;
  } catch {
    throw previewSurfaceError("preview_origin_invalid", "Preview origin is invalid.");
  }
}

function normalizeOriginList(value, fallback) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string" && value.trim()
      ? value.split(",")
      : [];
  const origins = [];
  for (const item of [...raw, fallback]) {
    if (!item) continue;
    const origin = normalizeOrigin(String(item).trim());
    if (!origins.includes(origin)) origins.push(origin);
  }
  if (!origins.length) {
    throw previewSurfaceError("preview_origin_invalid", "Preview origin is invalid.");
  }
  return origins;
}

/**
 * An explicit allowlist is authoritative: the entry URL only supplies the
 * origin when the caller did not register a set of its own. Silently adding the
 * target back would let a Preview load an origin the Task was never granted.
 */
function resolveAllowedOrigins(value, primaryOrigin, targetOrigin) {
  const explicit = Array.isArray(value) ? value.length > 0 : Boolean(String(value || "").trim());
  return normalizeOriginList(value, primaryOrigin || (explicit ? "" : targetOrigin));
}

function normalizeBounds(value) {
  const input = value && typeof value === "object" ? value : {};
  const output = {};
  for (const key of ["x", "y", "width", "height"]) {
    const number = Number(input[key]);
    if (!Number.isFinite(number)) throw previewSurfaceError("preview_bounds_invalid", "Preview bounds are invalid.");
    output[key] = Math.round(number);
  }
  if (output.x < 0 || output.y < 0 || output.width < 120 || output.height < 120 || output.width > 8192 || output.height > 8192) {
    throw previewSurfaceError("preview_bounds_invalid", "Preview bounds are outside the supported range.");
  }
  return output;
}

function navigationHistory(contents) {
  const history = contents.navigationHistory;
  return {
    can_go_back: Boolean(history?.canGoBack?.()),
    can_go_forward: Boolean(history?.canGoForward?.()),
  };
}

class PreviewSurfaceHost {
  constructor(options = {}) {
    this.WebContentsView = options.WebContentsView;
    this.electronSession = options.session;
    this.workspaceData = options.workspaceData;
    this.getParentWindow = options.getParentWindow || (() => null);
    this.shell = options.shell;
    this.onRegister = options.onRegister || (() => undefined);
    this.onUnregister = options.onUnregister || (() => undefined);
    this.onEvent = options.onEvent || (() => undefined);
    this.evidenceRoot = options.evidenceRoot || path.join(process.cwd(), ".preview-evidence");
    this.surfaces = new Map();
    this.previewSessions = new WeakSet();
  }

  requireOwned(input = {}) {
    const previewSessionId = normalizeId(input.previewSessionId || input.preview_session_id, "Preview Session");
    const taskId = normalizeId(input.taskId || input.task_id, "Task");
    const surface = this.surfaces.get(previewSessionId);
    if (!surface || surface.taskId !== taskId) {
      throw previewSurfaceError("preview_session_not_found", "Preview Session is unavailable for this task.");
    }
    const capabilityId = normalizeId(input.workspaceCapabilityId || input.workspace_capability_id, "Workspace capability");
    if (surface.workspaceCapabilityId !== capabilityId) {
      throw previewSurfaceError("preview_workspace_mismatch", "Preview Session is not owned by this Workspace capability.");
    }
    return surface;
  }

  async create(input = {}, tabOwner = null, guarded = false) {
    if (this.workspaceData && !guarded) {
      const taskId = normalizeId(input.taskId || input.task_id, "Task");
      return this.workspaceData.createGuarded(taskId, () => this.create(input, tabOwner, true),
        state => this.close({ taskId, workspaceCapabilityId: input.workspaceCapabilityId || input.workspace_capability_id, previewSessionId: state.preview_session_id }));
    }
    if (!this.WebContentsView || !this.electronSession) {
      throw previewSurfaceError("preview_host_unavailable", "Embedded Preview is unavailable in this Desktop runtime.");
    }
    const taskId = normalizeId(input.taskId || input.task_id, "Task");
    const workspaceCapabilityId = normalizeId(input.workspaceCapabilityId || input.workspace_capability_id, "Workspace capability");
    const target = new URL(String(input.url || ""));
    const allowedOrigins = resolveAllowedOrigins(
      input.allowedOrigins || input.allowed_origins,
      input.allowedOrigin || input.allowed_origin,
      target.origin,
    );
    const allowedOrigin = normalizeOrigin(input.allowedOrigin || input.allowed_origin || allowedOrigins[0]);
    const allowedOriginSet = new Set(allowedOrigins);
    if (!allowedOriginSet.has(target.origin)) {
      throw previewSurfaceError("preview_navigation_blocked", "Preview URL does not belong to the registered origins.");
    }
    const reusable = !tabOwner && [...this.surfaces.values()].find((item) =>
      item.taskId === taskId &&
      item.workspaceCapabilityId === workspaceCapabilityId &&
      item.allowedOrigin === allowedOrigin &&
      item.allowedOrigins.length === allowedOrigins.length &&
      allowedOrigins.every((origin) => item.allowedOrigins.includes(origin)) &&
      item.entryUrl === target.href,
    );
    if (reusable) {
      return this.state(reusable, { reused: true });
    }

    const previewSessionId = input.previewSessionId || input.preview_session_id
      ? normalizeId(input.previewSessionId || input.preview_session_id, "Preview Session")
      : `preview_${randomUUID()}`;
    if (!tabOwner && this.surfaces.has(previewSessionId)) throw previewSurfaceError("preview_session_conflict", "Preview Session is already active.");
    const profileId = createHash("sha256").update(taskId).digest("hex").slice(0, 32);
    const partition = tabOwner?.partition || `persist:my-mate-task-${profileId}-${createHash("sha256").update(allowedOrigin).digest("hex").slice(0, 16)}`;
    const previewSession = tabOwner?.session || this.electronSession.fromPartition(partition);
    if (!this.previewSessions.has(previewSession)) {
      this.previewSessions.add(previewSession);
      previewSession.setPermissionCheckHandler(() => false);
      previewSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      if (!this.workspaceData) previewSession.on("will-download", (event) => event.preventDefault());
      previewSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
        const groups = [...this.surfaces.values()].filter(group => group.session === previewSession);
        const owner = groups.find(group => group.tabs.some(tab => tab.webContents.id === details.webContentsId));
        let allowed = false;
        try {
          const origin = new URL(details.url).origin;
          allowed = owner ? owner.allowedOriginSet.has(origin) : !details.webContentsId && groups.length > 0 && groups.every(group => group.allowedOriginSet.has(origin));
        } catch {}
        callback({ cancel: !allowed });
      });
      previewSession.webRequest.onErrorOccurred({ urls: ["http://*/*", "https://*/*"] }, (details) => {
        const groups = [...this.surfaces.values()].filter(group => group.session === previewSession);
        const failedTab = groups.flatMap(group => group.tabs).find(tab => tab.webContents.id === details.webContentsId);
        if (!failedTab) return;
        this.#append(failedTab.networkFailures, { code: boundedText(details.error || "request_failed", 80), description: boundedText(details.error || "Request failed.", 240), url: sanitizedUrl(details.url), resource_type: boundedText(details.resourceType || "other", 40), at: new Date().toISOString() });
        this.#emit(failedTab, "debug-summary");
      });
    }

    const view = new this.WebContentsView({
      webPreferences: {
        partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
      },
    });
    const webContents = view.webContents;
    this.workspaceData?.track(taskId, partition, previewSession, webContents);
    const surface = {
      previewSessionId,
      taskId,
      workspaceCapabilityId,
      allowedOrigin,
      allowedOrigins,
      allowedOriginSet: tabOwner?.allowedOriginSet || allowedOriginSet,
      entryUrl: target.href,
      partition,
      view,
      webContents,
      mounted: false,
      mountBounds: null,
      viewport: "desktop",
      console: [],
      networkFailures: [],
      status: "loading",
      error: null,
      crashed: false,
      blockedNavigation: null,
    };
    surface.id = tabOwner ? `tab_${randomUUID()}` : "preview";
    let browser = tabOwner;
    if (!browser) {
      browser = { previewSessionId, taskId, workspaceCapabilityId, allowedOrigin, allowedOrigins, allowedOriginSet, entryUrl: target.href, partition, session: previewSession, tabs: [surface], activeTabId: surface.id, mounted: false, mountBounds: null, viewport: "desktop" };
      for (const key of ["view", "webContents", "console", "networkFailures", "status", "error", "crashed", "blockedNavigation"]) {
        Object.defineProperty(browser, key, { get: () => browser.tabs.find(tab => tab.id === browser.activeTabId)?.[key], set: value => { const tab = browser.tabs.find(tab => tab.id === browser.activeTabId); if (tab) tab[key] = value; } });
      }
      this.surfaces.set(previewSessionId, browser);
    } else {
      browser.tabs.push(surface);
    }
    surface.root = browser;
    webContents.setWindowOpenHandler(({ url }) => {
      if (browser.allowedOriginSet.has((() => { try { return new URL(url).origin; } catch { return ""; } })())) {
        void this.newTab({ previewSessionId, taskId, workspaceCapabilityId, url }).catch(error => { surface.error = boundedText(error.message, 240); this.#emit(surface, "state"); });
      } else {
        surface.blockedNavigation = { url: sanitizedUrl(url), origin: (() => { try { return normalizeOrigin(url); } catch { return ""; } })() };
        this.#emit(surface, "state");
      }
      return { action: "deny" };
    });
    webContents.on("will-navigate", (event, url) => {
      let origin = "";
      try {
        origin = new URL(url).origin;
        if (browser.allowedOriginSet.has(origin)) return;
      } catch {
        // An unparseable target is never allowed to replace the Preview.
      }
      event.preventDefault();
      // A task link that leaves the allowlist is a legitimate thing for the
      // user to see, not a silent no-op. Record it so the panel can offer
      // "allow" or "open in my browser" instead of appearing broken.
      surface.blockedNavigation = {
        url: sanitizedUrl(url),
        origin: origin ? origin.replace(/\/+$/u, "") : "",
        at: new Date().toISOString(),
      };
      this.#emit(surface, "state");
    });
    webContents.on("console-message", (...args) => {
      const details = args.find((item) => item && typeof item === "object" && Object.hasOwn(item, "message"));
      const level = boundedText(details?.level || args[1] || "info", 24).toLowerCase();
      const message = boundedText(details?.message || args[2] || "");
      if (!message) return;
      this.#append(surface.console, {
        level: ["debug", "info", "warning", "error"].includes(level) ? level : "info",
        message,
        source: boundedText(details?.sourceId || args[4] || "", 240),
        line: Math.max(0, Number(details?.lineNumber || args[3] || 0)),
        at: new Date().toISOString(),
      });
      this.#emit(surface, "debug-summary");
    });
    webContents.on("did-start-loading", () => {
      surface.status = "loading";
      surface.error = null;
      surface.blockedNavigation = null;
      this.#emit(surface, "state");
    });
    webContents.on("did-finish-load", () => {
      surface.status = "ready";
      surface.error = null;
      this.#emit(surface, "state");
    });
    webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      if (code === -3) return;
      const failure = { code: Number(code), description: boundedText(description, 240), url: sanitizedUrl(url), at: new Date().toISOString() };
      this.#append(surface.networkFailures, failure);
      if (isMainFrame !== false) {
        surface.status = "error";
        surface.error = failure.description || "Preview failed to load.";
      }
      this.#emit(surface, "state");
    });
    webContents.on("render-process-gone", (_event, details) => {
      surface.status = "crashed";
      surface.crashed = true;
      surface.error = boundedText(details?.reason || "Preview renderer stopped.", 240);
      this.#emit(surface, "state");
    });
    webContents.on("did-navigate", () => this.#emit(surface, "state"));
    webContents.on("did-navigate-in-page", () => this.#emit(surface, "state"));
    webContents.on("page-title-updated", () => this.#emit(surface, "state"));
    webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && (input.key === "F12" || ((input.control || input.meta) && input.shift && input.key.toLowerCase() === "i"))) {
        event.preventDefault();
        webContents.openDevTools({ mode: "detach", activate: true });
      }
      if (input.type === "keyDown" && input.key === "Escape") this.#emit(surface, "exit-fullscreen");
    });
    if (!tabOwner) this.onRegister({
      previewSessionId,
      ownerSessionId: taskId,
      userTakeover: input.userTakeover === true,
      allowedOrigin,
      allowedOrigins: [...allowedOrigins],
      allowedOriginSet,
      url: target.href,
      webContents,
      getTabs: () => browser.tabs,
      getActiveTabId: () => browser.activeTabId,
      getState: () => this.state(browser),
      newTab: (url) => this.newTab({ previewSessionId, taskId, workspaceCapabilityId, url }),
      switchTab: (tabId) => this.switchTab({ previewSessionId, taskId, workspaceCapabilityId, tabId }),
      closeTab: (tabId) => this.closeTab({ previewSessionId, taskId, workspaceCapabilityId, tabId }),
      getConsole: () => [...browser.console],
      getNetworkFailures: () => [...browser.networkFailures],
      setViewport: (mode) => this.setViewport({ previewSessionId, taskId, workspaceCapabilityId, mode }),
      close: () => this.close({ previewSessionId, taskId, workspaceCapabilityId }),
    });
    try {
      await webContents.loadURL(target.href);
    } catch (error) {
      surface.status = "error";
      surface.error = boundedText(error instanceof Error ? error.message : error, 240);
      this.#emit(surface, "state");
    }
    return tabOwner ? surface : this.state(browser, { reused: false });
  }

  async newTab(input = {}) {
    const browser = this.requireOwned(input);
    if (browser.tabs.length >= 12) throw previewSurfaceError("browser_tab_limit", "This browser supports up to 12 tabs. Close a tab first.");
    const target = new URL(input.url || browser.webContents.getURL());
    if (!browser.allowedOriginSet.has(normalizeOrigin(target.href))) throw previewSurfaceError("preview_navigation_blocked", "Allow this origin before opening a tab.");
    const tab = await this.create({ ...input, url: target.href, allowedOrigin: browser.allowedOrigin, allowedOrigins: [...browser.allowedOriginSet] }, browser);
    if (!this.surfaces.has(browser.previewSessionId) || !browser.tabs.includes(tab)) throw previewSurfaceError("preview_session_not_found", "Browser was closed while the tab was opening.");
    return this.switchTab({ ...input, tabId: tab.id });
  }

  switchTab(input = {}) {
    const browser = this.requireOwned(input);
    const id = String(input.tabId || input.tab_id || "");
    if (!browser.tabs.some(tab => tab.id === id)) throw previewSurfaceError("browser_tab_not_found", "The tab does not belong to this browser.");
    const mounted = browser.mounted;
    const bounds = browser.mountBounds;
    if (mounted) this.unmount(input);
    for (const tab of browser.tabs) tab.automation?.refs?.clear?.();
    browser.activeTabId = id;
    if (mounted) this.mount({ ...input, bounds });
    this.#emit(browser, "state");
    return this.state(browser);
  }

  async closeTab(input = {}) {
    const browser = this.requireOwned(input);
    const tab = browser.tabs.find(item => item.id === String(input.tabId || input.tab_id || ""));
    if (!tab) throw previewSurfaceError("browser_tab_not_found", "The tab does not belong to this browser.");
    if (browser.tabs.length === 1) throw previewSurfaceError("browser_last_tab", "Close the browser to close its last tab.");
    if (browser.activeTabId === tab.id) this.switchTab({ ...input, tabId: browser.tabs.find(item => item !== tab).id });
    browser.tabs = browser.tabs.filter(item => item !== tab);
    browser.closedTabs ||= [];
    browser.closedTabs.push(tab.webContents.getURL() || browser.entryUrl);
    browser.closedTabs = browser.closedTabs.slice(-12);
    await tab.automation?.dispose?.();
    tab.webContents.close();
    this.#emit(browser, "state");
    return this.state(browser);
  }

  async reopenTab(input = {}) {
    const browser = this.requireOwned(input);
    const url = browser.closedTabs?.pop();
    if (!url) throw previewSurfaceError("browser_no_closed_tab", "There is no closed tab to reopen in this task.");
    const historyIndex = browser.closedTabs.length;
    try {
      await this.newTab({ ...input, url });
    } catch (error) {
      browser.closedTabs.splice(Math.min(historyIndex, browser.closedTabs.length), 0, url);
      browser.closedTabs = browser.closedTabs.slice(-12);
      throw error;
    }
    this.#emit(browser, "state");
    return this.state(browser);
  }

  setZoom(input = {}) {
    const browser = this.requireOwned(input);
    const value = Number(input.zoomFactor);
    if (!Number.isFinite(value) || value < 0.5 || value > 2) throw previewSurfaceError("browser_zoom_invalid", "Page zoom must be between 50% and 200%.");
    browser.webContents.setZoomFactor(value);
    this.#emit(browser, "state");
    return this.state(browser);
  }

  findReusablePreview(input = {}) {
    const taskId = normalizeId(input.taskId || input.task_id, "Task");
    const workspaceCapabilityId = normalizeId(input.workspaceCapabilityId || input.workspace_capability_id, "Workspace capability");
    const targetUrl = String(input.url || "");
    let targetOrigin = "";
    try { targetOrigin = new URL(targetUrl).origin; } catch {}
    const allowedOrigins = resolveAllowedOrigins(
      input.allowedOrigins || input.allowed_origins,
      input.allowedOrigin || input.allowed_origin,
      targetOrigin,
    );
    const reusable = [...this.surfaces.values()].find((item) =>
      item.taskId === taskId &&
      item.workspaceCapabilityId === workspaceCapabilityId &&
      item.allowedOrigins.length === allowedOrigins.length &&
      allowedOrigins.every((origin) => item.allowedOrigins.includes(origin)) &&
      item.entryUrl === targetUrl,
    );
    return reusable ? this.state(reusable, { reused: true }) : null;
  }

  state(surfaceOrInput, extra = {}) {
    const surface = surfaceOrInput?.webContents ? surfaceOrInput : this.requireOwned(surfaceOrInput);
    const currentUrl = surface.webContents.isDestroyed?.() ? "" : surface.webContents.getURL?.() || "";
    const counts = surface.console.reduce((result, entry) => {
      if (entry.level === "error") result.errors += 1;
      if (entry.level === "warning") result.warnings += 1;
      return result;
    }, { errors: 0, warnings: 0 });
    return {
      ok: true,
      preview_session_id: surface.previewSessionId,
      task_id: surface.taskId,
      active_tab_id: surface.activeTabId,
      zoom_factor: surface.webContents.getZoomFactor?.() || 1,
      can_reopen_tab: Boolean(surface.closedTabs?.length),
      tabs: (surface.tabs || []).map(tab => ({ tab_id: tab.id, url: sanitizedUrl(tab.webContents.getURL?.() || ""), title: boundedText(tab.webContents.getTitle?.() || "", 200), active: tab.id === surface.activeTabId })),
      storage_scope: "task",
      login_retention: "persistent_task_profile",
      allowed_origin: surface.allowedOrigin,
      allowed_origins: [...surface.allowedOrigins],
      url: currentUrl && (() => {
        try {
          return surface.allowedOriginSet.has(new URL(currentUrl).origin);
        } catch {
          return false;
        }
      })() ? sanitizedUrl(currentUrl) : surface.allowedOrigin,
      status: surface.status,
      error: surface.error,
      crashed: surface.crashed,
      blocked_navigation: surface.blockedNavigation,
      mounted: surface.mounted,
      viewport: surface.viewport,
      console_errors: counts.errors,
      console_warnings: counts.warnings,
      network_failures: surface.networkFailures.length,
      ...navigationHistory(surface.webContents),
      ...extra,
    };
  }

  mount(input = {}) {
    const surface = this.requireOwned(input);
    const parent = this.getParentWindow();
    if (!parent || parent.isDestroyed?.()) throw previewSurfaceError("preview_parent_unavailable", "Studio window is unavailable.");
    const bounds = normalizeBounds(input.bounds);
    for (const candidate of this.surfaces.values()) {
      if (candidate === surface || !candidate.mounted) continue;
      parent.contentView.removeChildView(candidate.view);
      candidate.mounted = false;
      candidate.view.setVisible?.(false);
      this.#emit(candidate, "state");
    }
    if (!surface.mounted) parent.contentView.addChildView(surface.view);
    surface.mounted = true;
    surface.mountBounds = bounds;
    this.#applyBounds(surface);
    surface.view.setVisible?.(true);
    this.#emit(surface, "state");
    return this.state(surface);
  }

  unmount(input = {}) {
    const surface = this.requireOwned(input);
    const parent = this.getParentWindow();
    if (surface.mounted && parent && !parent.isDestroyed?.()) parent.contentView.removeChildView(surface.view);
    surface.mounted = false;
    surface.view.setVisible?.(false);
    this.#emit(surface, "state");
    return this.state(surface);
  }

  setBounds(input = {}) {
    const surface = this.requireOwned(input);
    surface.mountBounds = normalizeBounds(input.bounds);
    if (surface.mounted) this.#applyBounds(surface);
    return this.state(surface);
  }

  setViewport(input = {}) {
    const surface = this.requireOwned(input);
    const mode = input.mode === "mobile" ? "mobile" : "desktop";
    surface.viewport = mode;
    if (surface.mounted) this.#applyBounds(surface);
    this.#emit(surface, "state");
    return this.state(surface);
  }

  async navigate(input = {}) {
    const surface = this.requireOwned(input);
    if (!surface.allowedOriginSet.has(normalizeOrigin(input.url))) {
      throw previewSurfaceError("preview_navigation_blocked", "Preview URL does not belong to the registered origins.");
    }
    await surface.webContents.loadURL(new URL(input.url).href);
    return this.state(surface);
  }

  addAllowedOrigin(input = {}) {
    const surface = this.requireOwned(input);
    const origin = normalizeOrigin(input.origin);
    if (!surface.allowedOrigins.includes(origin)) {
      surface.allowedOrigins.push(origin);
      surface.allowedOriginSet.add(origin);
    }
    if (surface.blockedNavigation?.origin) {
      try {
        if (normalizeOrigin(surface.blockedNavigation.origin) === origin) surface.blockedNavigation = null;
      } catch {
        // A malformed recorded origin simply keeps the notice until it is dismissed.
      }
    }
    this.#emit(surface, "state");
    return this.state(surface);
  }

  async reload(input = {}) {
    const surface = this.requireOwned(input);
    await surface.webContents.reload();
    return this.state(surface);
  }

  async history(input = {}, direction) {
    const surface = this.requireOwned(input);
    const history = surface.webContents.navigationHistory;
    if (direction === "back" && history?.canGoBack?.()) history.goBack();
    else if (direction === "forward" && history?.canGoForward?.()) history.goForward();
    else throw previewSurfaceError("preview_history_empty", `Preview cannot go ${direction}.`);
    return this.state(surface);
  }

  consoleEntries(input = {}) {
    const surface = this.requireOwned(input);
    return { ...this.state(surface), items: surface.console.slice(-MAX_DEBUG_ENTRIES) };
  }

  networkFailures(input = {}) {
    const surface = this.requireOwned(input);
    return { ...this.state(surface), items: surface.networkFailures.slice(-MAX_DEBUG_ENTRIES) };
  }

  openDevTools(input = {}) {
    const surface = this.requireOwned(input);
    surface.webContents.openDevTools({ mode: "detach", activate: true });
    return this.state(surface);
  }

  async openExternal(input = {}) {
    const surface = this.requireOwned(input);
    const explicit = typeof input.url === "string" ? input.url.trim() : "";
    if (explicit) {
      // A blocked navigation the user chose to open in their own browser. It
      // leaves My Mate entirely, so only the scheme is policed here.
      let parsed;
      try {
        parsed = new URL(explicit);
      } catch {
        throw previewSurfaceError("preview_url_invalid", "A valid HTTP or HTTPS URL is required.");
      }
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
        throw previewSurfaceError("preview_url_invalid", "Only plain HTTP and HTTPS URLs can be opened externally.");
      }
      await this.shell.openExternal(parsed.href);
      surface.blockedNavigation = null;
      return this.state(surface, { opened_externally: true });
    }
    const target = surface.webContents.getURL?.() || surface.allowedOrigin;
    if (!surface.allowedOriginSet.has(new URL(target).origin)) throw previewSurfaceError("preview_navigation_blocked", "Preview left its registered origins.");
    await this.shell.openExternal(target);
    return this.state(surface, { opened_externally: true });
  }

  pruneEvidence(options = {}) {
    return pruneEvidenceDirectory(this.evidenceRoot, options);
  }

  async captureScreenshot(input = {}) {
    const surface = this.requireOwned(input);
    const image = await surface.webContents.capturePage();
    const bytes = image.toPNG();
    if (!bytes.length || bytes.length > MAX_SCREENSHOT_BYTES) {
      throw previewSurfaceError("preview_screenshot_too_large", "Preview screenshot exceeded the bounded evidence limit.");
    }
    if (input.displayOnly === true) return { ...this.state(surface), poster_url: `data:image/png;base64,${bytes.toString("base64")}` };
    const digest = createHash("sha256").update(bytes).digest("hex");
    const directory = path.join(this.evidenceRoot, encodeURIComponent(surface.taskId));
    fs.mkdirSync(directory, { recursive: true });
    const filename = `${Date.now()}-${digest.slice(0, 12)}.png`;
    fs.writeFileSync(path.join(directory, filename), bytes);
    return {
      ...this.state(surface),
      evidence_reference: `desktop-preview://${encodeURIComponent(surface.taskId)}/${filename}`,
      mime_type: "image/png",
      size_bytes: bytes.length,
      sha256: digest,
    };
  }

  async close(input = {}) {
    const surface = this.requireOwned(input);
    this.workspaceData?.forget(surface.taskId, surface.previewSessionId);
    this.surfaces.delete(surface.previewSessionId);
    const parent = this.getParentWindow();
    if (surface.mounted && parent && !parent.isDestroyed?.()) parent.contentView.removeChildView(surface.view);
    surface.mounted = false;
    surface.session?.flushStorageData?.();
    await surface.session?.cookies?.flushStore?.().catch(() => null);
    await Promise.resolve(this.onUnregister({ previewSessionId: surface.previewSessionId, ownerSessionId: surface.taskId }));
    for (const tab of surface.tabs) {
      await tab.automation?.dispose?.().catch?.(() => undefined);
      if (!tab.webContents.isDestroyed?.()) tab.webContents.close?.();
    }
    return { ok: true, preview_session_id: surface.previewSessionId, task_id: surface.taskId, closed: true };
  }

  async closeTask(taskId, workspaceCapabilityId) {
    const normalized = normalizeId(taskId, "Task");
    const capabilityId = normalizeId(workspaceCapabilityId, "Workspace capability");
    await Promise.all([...this.surfaces.values()].filter((surface) => surface.taskId === normalized && surface.workspaceCapabilityId === capabilityId).map((surface) =>
      this.close({ previewSessionId: surface.previewSessionId, taskId: normalized, workspaceCapabilityId: surface.workspaceCapabilityId }).catch(() => null),
    ));
  }

  async closePreviewSessions(previewSessionIds, workspaceCapabilityId) {
    const capabilityId = normalizeId(workspaceCapabilityId, "Workspace capability");
    const ids = new Set(Array.isArray(previewSessionIds)
      ? previewSessionIds.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim())
      : []);
    await Promise.all([...this.surfaces.values()]
      .filter((surface) => ids.has(surface.previewSessionId) && surface.workspaceCapabilityId === capabilityId)
      .map((surface) => this.close({
        previewSessionId: surface.previewSessionId,
        taskId: surface.taskId,
        workspaceCapabilityId: surface.workspaceCapabilityId,
      }).catch(() => null)));
  }

  async closeAll() {
    await Promise.all([...this.surfaces.values()].map((surface) =>
      this.close({ previewSessionId: surface.previewSessionId, taskId: surface.taskId, workspaceCapabilityId: surface.workspaceCapabilityId }).catch(() => null),
    ));
  }

  livePreviewSessionIds() {
    return [...this.surfaces.values()]
      .filter((surface) => !surface.crashed && !surface.webContents.isDestroyed?.())
      .map((surface) => surface.previewSessionId);
  }

  #append(collection, value) {
    collection.push(value);
    if (collection.length > MAX_DEBUG_ENTRIES) collection.splice(0, collection.length - MAX_DEBUG_ENTRIES);
  }

  #applyBounds(surface) {
    if (!surface.mountBounds) return;
    const zoomFactor = this.getParentWindow()?.webContents?.getZoomFactor?.() || 1;
    const target = Object.fromEntries(Object.entries(surface.mountBounds).map(([key, value]) => [key, Math.round(value * zoomFactor)]));
    if (surface.viewport === "mobile") {
      const width = Math.min(390, target.width);
      surface.view.setBounds({ ...target, x: target.x + Math.floor((target.width - width) / 2), width });
    } else {
      surface.view.setBounds(target);
    }
  }

  #emit(surface, type) {
    const browser = surface.root || surface;
    if (this.surfaces.has(browser.previewSessionId)) {
      this.workspaceData?.remember(browser.taskId, browser.previewSessionId, { kind: "preview", allowed_origin: browser.allowedOrigin, allowed_origins: browser.allowedOrigins, tabs: browser.tabs.map(tab => ({ url: tab.webContents.getURL?.() || tab.entryUrl })), active_index: browser.tabs.findIndex(tab => tab.id === browser.activeTabId), zoom: browser.webContents.getZoomFactor?.() || 1 });
      this.onEvent({ type, state: this.state(browser) });
    }
  }
}

module.exports = {
  MAX_DEBUG_ENTRIES,
  MAX_SCREENSHOT_BYTES,
  PreviewSurfaceHost,
  boundedText,
  normalizeBounds,
  normalizeOrigin,
  normalizeOriginList,
  sanitizedUrl,
};
