const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const MAX_DEBUG_ENTRIES = 100;
const MAX_DEBUG_TEXT = 800;
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

function previewSurfaceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function boundedText(value, limit = MAX_DEBUG_TEXT) {
  return String(value || "")
    .replace(/(authorization|cookie|set-cookie|api[-_ ]?key|token|password|secret)(\s*[:=]\s*)[^\r\n]*/giu, "$1$2[redacted]")
    .slice(0, limit);
}

function sanitizedUrl(value) {
  try {
    const parsed = new URL(String(value || ""));
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.href;
  } catch {
    return "";
  }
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
    this.getParentWindow = options.getParentWindow || (() => null);
    this.shell = options.shell;
    this.onRegister = options.onRegister || (() => undefined);
    this.onUnregister = options.onUnregister || (() => undefined);
    this.onEvent = options.onEvent || (() => undefined);
    this.evidenceRoot = options.evidenceRoot || path.join(process.cwd(), ".preview-evidence");
    this.surfaces = new Map();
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

  async create(input = {}) {
    if (!this.WebContentsView || !this.electronSession) {
      throw previewSurfaceError("preview_host_unavailable", "Embedded Preview is unavailable in this Desktop runtime.");
    }
    const taskId = normalizeId(input.taskId || input.task_id, "Task");
    const workspaceCapabilityId = normalizeId(input.workspaceCapabilityId || input.workspace_capability_id, "Workspace capability");
    const allowedOrigin = normalizeOrigin(input.allowedOrigin || input.allowed_origin || input.url);
    const target = new URL(String(input.url || ""));
    if (target.origin !== allowedOrigin) {
      throw previewSurfaceError("preview_navigation_blocked", "Preview URL does not belong to the registered origin.");
    }
    const reusable = [...this.surfaces.values()].find((item) =>
      item.taskId === taskId &&
      item.workspaceCapabilityId === workspaceCapabilityId &&
      item.allowedOrigin === allowedOrigin &&
      item.entryUrl === target.href,
    );
    if (reusable) {
      await reusable.webContents.loadURL(target.href);
      return this.state(reusable, { reused: true });
    }

    const previewSessionId = input.previewSessionId || input.preview_session_id
      ? normalizeId(input.previewSessionId || input.preview_session_id, "Preview Session")
      : `preview_${randomUUID()}`;
    if (this.surfaces.has(previewSessionId)) throw previewSurfaceError("preview_session_conflict", "Preview Session is already active.");
    const partition = `my-mate-preview-${randomUUID()}`;
    const previewSession = this.electronSession.fromPartition(partition, { cache: false });
    previewSession.setPermissionCheckHandler(() => false);
    previewSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    previewSession.on("will-download", (event) => event.preventDefault());
    previewSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
      let allowed = false;
      try { allowed = new URL(details.url).origin === allowedOrigin; } catch {}
      callback({ cancel: !allowed });
    });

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
    const surface = {
      previewSessionId,
      taskId,
      workspaceCapabilityId,
      allowedOrigin,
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
    };
    this.surfaces.set(previewSessionId, surface);
    webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    webContents.on("will-navigate", (event, url) => {
      try {
        if (new URL(url).origin !== allowedOrigin) event.preventDefault();
      } catch {
        event.preventDefault();
      }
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
    previewSession.webRequest.onErrorOccurred({ urls: ["http://*/*", "https://*/*"] }, (details) => {
      if (details.webContentsId && details.webContentsId !== webContents.id) return;
      this.#append(surface.networkFailures, {
        code: boundedText(details.error || "request_failed", 80),
        description: boundedText(details.error || "Request failed.", 240),
        url: sanitizedUrl(details.url),
        resource_type: boundedText(details.resourceType || "other", 40),
        at: new Date().toISOString(),
      });
      this.#emit(surface, "debug-summary");
    });
    this.onRegister({
      previewSessionId,
      ownerSessionId: taskId,
      allowedOrigin,
      url: target.href,
      webContents,
      getConsole: () => [...surface.console],
      getNetworkFailures: () => [...surface.networkFailures],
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
    return this.state(surface, { reused: false });
  }

  findReusablePreview(input = {}) {
    const taskId = normalizeId(input.taskId || input.task_id, "Task");
    const workspaceCapabilityId = normalizeId(input.workspaceCapabilityId || input.workspace_capability_id, "Workspace capability");
    const targetUrl = String(input.url || "");
    const allowedOrigin = normalizeOrigin(input.allowedOrigin || input.allowed_origin || targetUrl);
    const reusable = [...this.surfaces.values()].find((item) =>
      item.taskId === taskId &&
      item.workspaceCapabilityId === workspaceCapabilityId &&
      item.allowedOrigin === allowedOrigin &&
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
      allowed_origin: surface.allowedOrigin,
      url: currentUrl && currentUrl.startsWith(surface.allowedOrigin) ? sanitizedUrl(currentUrl) : surface.allowedOrigin,
      status: surface.status,
      error: surface.error,
      crashed: surface.crashed,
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
    const target = surface.webContents.getURL?.() || surface.allowedOrigin;
    if (new URL(target).origin !== surface.allowedOrigin) throw previewSurfaceError("preview_navigation_blocked", "Preview left its registered origin.");
    await this.shell.openExternal(target);
    return this.state(surface, { opened_externally: true });
  }

  async captureScreenshot(input = {}) {
    const surface = this.requireOwned(input);
    const image = await surface.webContents.capturePage();
    const bytes = image.toPNG();
    if (!bytes.length || bytes.length > MAX_SCREENSHOT_BYTES) {
      throw previewSurfaceError("preview_screenshot_too_large", "Preview screenshot exceeded the bounded evidence limit.");
    }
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
    this.surfaces.delete(surface.previewSessionId);
    const parent = this.getParentWindow();
    if (surface.mounted && parent && !parent.isDestroyed?.()) parent.contentView.removeChildView(surface.view);
    surface.mounted = false;
    await Promise.resolve(this.onUnregister({ previewSessionId: surface.previewSessionId, ownerSessionId: surface.taskId }));
    if (!surface.webContents.isDestroyed?.()) surface.webContents.close?.();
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
    const target = surface.mountBounds;
    if (!target) return;
    if (surface.viewport === "mobile") {
      const width = Math.min(390, target.width);
      surface.view.setBounds({ ...target, x: target.x + Math.floor((target.width - width) / 2), width });
    } else {
      surface.view.setBounds(target);
    }
  }

  #emit(surface, type) {
    this.onEvent({ type, state: this.state(surface) });
  }
}

module.exports = {
  MAX_DEBUG_ENTRIES,
  MAX_SCREENSHOT_BYTES,
  PreviewSurfaceHost,
  boundedText,
  normalizeBounds,
  normalizeOrigin,
  sanitizedUrl,
};
