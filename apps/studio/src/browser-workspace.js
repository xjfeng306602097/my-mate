import { emptyArtifactPreview } from "./artifact-preview-model.js";
import { renderConversationWorkflowLinks } from "./session-workflow-history.js";
import { shouldMountTaskPreview, taskWorkspaceRailTabs } from "./task-workspace-model.js";

export function savedBrowserPanelSize() {
  try { return JSON.parse(localStorage.getItem("my-mate.browser-panel-size") || "{}"); }
  catch { return {}; }
}

export function browserPanelSize(value = {}, viewportWidth = 1440, viewportHeight = 900) {
  const maxWidth = Math.max(120, viewportWidth - 32);
  const maxHeight = Math.max(120, viewportHeight - 128);
  const dimension = (requested, fallback, minimum, maximum) => Math.round(Math.min(maximum, Math.max(minimum, Number(requested) || fallback)));
  return {
    width: dimension(value?.width, 760, Math.min(360, maxWidth), maxWidth),
    height: dimension(value?.height, maxHeight, Math.min(280, maxHeight), maxHeight),
  };
}

export function createBrowserWorkspace({ state, desktopHost, escapeHtml, render, renderTaskWorkspaceSurface, stopWorkflowPreviewPolling, buildStudioLocationState, taskWorkbenchModel, taskActivityController, selectDesktopProject, isBrowserPanelResizing, schedulePreviewLayoutSync }) {
  const PREVIEW_BLOCKING_OVERLAY_SELECTOR = '[role="dialog"][aria-modal="true"], .runtime-inspector-overlay, .browser-menu-popover';
  let embeddedPreviewSyncVersion = 0;
  let embeddedPreviewSyncQueue = Promise.resolve();
  let previewSlotResizeObserver = null;
  let previewObservedSlot = null;

  function invalidateBrowserLayout() { embeddedPreviewSyncVersion += 1; }

  async function previewDesktopWorkspaceSite(relativePath, projectId = "") {
    if (!desktopHost?.workspace?.preview) return;
    const taskId = currentBrowserTaskId();
    let request = null;
    const stillOwned = () => isCurrentBrowserTask(taskId) && (!request || ownsBrowserTaskRequest(request));
    state.ui.workspaceExternalMenu = null;
    state.desktop.error = null;
    render();
    try {
      if (projectId && state.desktop.workspace?.projectId !== projectId) {
        await selectDesktopProject(projectId);
      }
      if (!stillOwned()) return;
      const workspace = state.desktop.workspace;
      if (!workspace || projectId && workspace.projectId !== projectId) {
        throw new Error("The Workspace containing this site is unavailable on this Desktop.");
      }
      if (!taskId) throw new Error("Open a Task before starting its Preview.");
      request = { taskId, workspaceCapabilityId: workspace.capabilityId };
      const preview = await desktopHost.workspace.preview({
        capabilityId: workspace.capabilityId,
        relativePath,
        taskId,
      });
      if (!stillOwned()) return;
      state.browserPreview = {
        ...state.browserPreview,
        previewSessionId: preview.preview_session_id,
        taskId,
        allowedOrigin: preview.allowed_origin,
        allowedOrigins: Array.isArray(preview.allowed_origins) ? preview.allowed_origins : [preview.allowed_origin],
        allowOriginOpen: false,
        originNotice: null,
        url: preview.url,
        status: preview.status || "ready",
        error: preview.error || null,
        viewport: preview.viewport || "desktop",
        expanded: false,
        mounted: false,
        lastBoundsKey: "",
        consoleErrors: Number(preview.console_errors || 0),
        consoleWarnings: Number(preview.console_warnings || 0),
        networkFailures: Number(preview.network_failures || 0),
      };
      state.ui.taskRailTab = "preview";
      state.ui.taskRailUserSelected = true;
      state.browserPreview.expanded = true;
      state.ui.taskRailCollapsed = true;
      state.notice = `Preview ready for ${relativePath}.`;
    } catch (error) {
      if (!stillOwned()) return;
      state.desktop.error = error.message || "Could not open the Workspace preview.";
    } finally {
      if (stillOwned()) render();
    }
  }

  function applyBrowserPanelSize(value, { persist = true } = {}) {
    const size = browserPanelSize(value, window.innerWidth, window.innerHeight);
    state.browserPreview.panelSize = size;
    const panel = document.querySelector("[data-browser-panel]");
    panel?.style.setProperty("--browser-panel-width", `${size.width}px`);
    panel?.closest(".conversation-first-workbench")?.style.setProperty("--browser-panel-width", `${size.width}px`);
    if (persist) {
      try { localStorage.setItem("my-mate.browser-panel-size", JSON.stringify(size)); } catch {}
    }
    return size;
  }

  function mountedTaskPreviewRequest() {
    const previewSessionId = state.browserPreview.mountedPreviewSessionId || "";
    const taskId = state.browserPreview.mountedTaskId || "";
    const workspaceCapabilityId = state.desktop.workspace?.capabilityId || "";
    return previewSessionId && taskId && workspaceCapabilityId
      ? { previewSessionId, taskId, workspaceCapabilityId }
      : null;
  }

  function clearMountedTaskPreview(request = null) {
    const mounted = mountedTaskPreviewRequest();
    if (request && mounted && (
      request.previewSessionId !== mounted.previewSessionId || request.taskId !== mounted.taskId
    )) return;
    state.browserPreview.mounted = false;
    state.browserPreview.mountedPreviewSessionId = "";
    state.browserPreview.mountedTaskId = "";
    state.browserPreview.lastBoundsKey = "";
  }

  async function unmountEmbeddedPreviewSurface() {
    const mounted = mountedTaskPreviewRequest();
    if (!mounted) {
      clearMountedTaskPreview();
      return;
    }
    try {
      await desktopHost?.preview?.unmount?.(mounted);
    } catch {
      // Closing a Task or Preview may destroy the native surface first.
    } finally {
      clearMountedTaskPreview(mounted);
    }
  }

  function taskPreviewRequest() {
    const preview = activeTaskPreview();
    const workspaceCapabilityId = state.desktop.workspace?.capabilityId || "";
    if (!preview?.previewSessionId || !preview.taskId || !workspaceCapabilityId) return null;
    return { previewSessionId: preview.previewSessionId, taskId: preview.taskId, workspaceCapabilityId };
  }

  function ownsTaskPreviewRequest(request) {
    return ownsBrowserTaskRequest(request)
      && state.browserPreview.taskId === request.taskId
      && state.browserPreview.previewSessionId === request.previewSessionId;
  }

  function mergeTaskPreviewState(result) {
    if (!result || result.preview_session_id !== state.browserPreview.previewSessionId) return false;
    const update = {
      url: result.url || state.browserPreview.url,
      allowedOrigin: result.allowed_origin || state.browserPreview.allowedOrigin,
      allowedOrigins: Array.isArray(result.allowed_origins) ? result.allowed_origins : state.browserPreview.allowedOrigins,
      status: result.status || state.browserPreview.status,
      error: result.error || null,
      viewport: result.viewport || state.browserPreview.viewport,
      ...(Array.isArray(result.tabs) ? { tabs: result.tabs } : {}),
      ...(result.active_tab_id ? { activeTabId: result.active_tab_id } : {}),
      ...(typeof result.can_go_back === "boolean" ? { canGoBack: result.can_go_back } : {}),
      ...(typeof result.can_go_forward === "boolean" ? { canGoForward: result.can_go_forward } : {}),
      ...(Number.isFinite(result.zoom_factor) ? { zoomFactor: result.zoom_factor } : {}),
      ...(typeof result.can_reopen_tab === "boolean" ? { canReopenTab: result.can_reopen_tab } : {}),
      consoleErrors: Number(result.console_errors || 0),
      consoleWarnings: Number(result.console_warnings || 0),
      networkFailures: Number(result.network_failures || 0),
      blockedNavigation: result.blocked_navigation || null,
    };
    const changed = Object.entries(update).some(([key, value]) =>
      key === "allowedOrigins" && Array.isArray(value)
        ? value.length !== state.browserPreview.allowedOrigins?.length || value.some((origin, index) => origin !== state.browserPreview.allowedOrigins[index])
        : key === "blockedNavigation" || key === "tabs"
          ? JSON.stringify(value) !== JSON.stringify(state.browserPreview[key] || (key === "tabs" ? [] : null))
          : state.browserPreview[key] !== value,
    );
    state.browserPreview = { ...state.browserPreview, ...update };
    return changed;
  }

  // --- Browser session control (Task-owned browsers) ------------------------
  // The Desktop owns the processes; Studio only asks about the sessions of the
  // Task currently open and renders what the Desktop reports.
  function currentBrowserTaskId() {
    return state.workspaceDetail?.session?.session_id || state.selectedSessionId || "";
  }

  function isCurrentBrowserTask(taskId) {
    return currentBrowserTaskId() === taskId
      && (!state.selectedSessionId || state.selectedSessionId === taskId)
      && (!state.workspaceLoadingSessionId || state.workspaceLoadingSessionId === taskId);
  }

  function ownsBrowserTaskRequest(request) {
    return isCurrentBrowserTask(request.taskId)
      && state.desktop.workspace?.capabilityId === request.workspaceCapabilityId;
  }

  function browserTaskRequest(taskId = "") {
    const value = taskId || currentBrowserTaskId();
    const workspaceCapabilityId = state.desktop.workspace?.capabilityId || "";
    return value && workspaceCapabilityId ? { taskId: value, workspaceCapabilityId } : null;
  }

  function browserModeLabel(mode) {
    return ({
      isolated: "Isolated",
      chrome: "Chrome",
      edge: "Edge",
    })[mode] || "Isolated";
  }

  function applyBrowserSessions(payload, expectedTaskId = currentBrowserTaskId()) {
    if (!payload || payload.task_id !== expectedTaskId || expectedTaskId !== currentBrowserTaskId()) return false;
    const sessions = Array.isArray(payload.sessions) ? payload.sessions : [];
    const modes = Array.isArray(payload.modes) && payload.modes.length ? payload.modes : state.browserControl.modes;
    const defaultMode = modes.includes(payload.default_mode) ? payload.default_mode : state.browserControl.defaultMode;
    const changed = JSON.stringify(sessions) !== JSON.stringify(state.browserControl.sessions)
      || defaultMode !== state.browserControl.defaultMode
      || JSON.stringify(modes) !== JSON.stringify(state.browserControl.modes);
    state.browserControl = {
      taskId: payload.task_id,
      profile: payload.task_id === state.browserControl.taskId ? state.browserControl.profile : null,
      recoveryCount: Number(payload.recovery_count ?? (payload.task_id === state.browserControl.taskId ? state.browserControl.recoveryCount : 0) ?? 0),
      sessions,
      defaultMode,
      modes,
      loading: false,
      error: null,
    };
    const activated = sessions.find(item => item.shared_surface && item.browser_session_id === payload.active_browser_session_id)?.surface;
    const surface = activated || sessions.find(item => item.embedded && item.browser_session_id === state.browserPreview.previewSessionId)?.surface
      || (!activeTaskPreview() ? sessions.find(item => item.embedded)?.surface : null);
    let surfaceChanged = false;
    if (surface) {
      if (state.browserPreview.previewSessionId !== surface.preview_session_id || state.browserPreview.taskId !== payload.task_id) {
        const remembered = state.browserPreviewByTask?.[payload.task_id];
        state.browserPreview = { ...state.browserPreview, source: surface.source === "browser" ? "browser" : "preview", taskId: payload.task_id, previewSessionId: surface.preview_session_id, expanded: Boolean(activated), fullscreen: false, debugOpen: false,
          ...(remembered?.previewSessionId === surface.preview_session_id ? remembered : {}) };
        surfaceChanged = true;
      }
      surfaceChanged = mergeTaskPreviewState(surface) || surfaceChanged;
    } else if (state.browserPreview.source === "preview") {
      const shared = sessions.find(item => item.browser_session_id === state.browserPreview.previewSessionId)?.surface;
      if (shared) surfaceChanged = mergeTaskPreviewState(shared);
    } else if (state.browserPreview.source === "browser" && state.browserPreview.taskId === payload.task_id) {
      state.browserPreview.status = "closed";
      state.browserPreview.expanded = false;
      surfaceChanged = true;
    }
    return changed || surfaceChanged;
  }

  async function refreshBrowserSessions(taskId = "") {
    const request = browserTaskRequest(taskId);
    if (!request || typeof desktopHost?.browser?.sessions !== "function") return false;
    try {
      const result = await desktopHost.browser.sessions(request);
      return ownsBrowserTaskRequest(request) && applyBrowserSessions(result, request.taskId);
    } catch (error) {
      if (!ownsBrowserTaskRequest(request)) return false;
      state.browserControl = { ...state.browserControl, loading: false, error: error?.message || "Browser sessions could not be loaded." };
      return false;
    }
  }

  function browserFailureNotice(payload) {
    const code = String(payload?.code || "");
    const text = ({
      browser_action_denied: "You declined a browser action, so the Task stopped there.",
      browser_paused_for_user: "The browser is paused for you. Resume it when the Task should continue.",
      browser_session_limit: "This Task reached its browser limit. Close an idle browser to open another.",
      browser_tab_limit: "This browser reached its tab limit.",
      browser_url_blocked: "The Task tried to open a blocked address.",
      browser_url_private: "The Task tried to open a local or private address.",
      browser_fake_ip_requires_safe_transport: "This address resolved to a private network range, so it was blocked.",
      browser_not_installed: "Chrome or Edge is not installed on this computer.",
      browser_launch_timeout: "The browser did not start in time.",
    })[code];
    return text || String(payload?.message || "A browser action failed.");
  }

  function applyBrowserDesktopEvent(payload) {
    if (!payload || typeof payload !== "object") return false;
    if (payload.type === "exit-fullscreen" && payload.task_id === currentBrowserTaskId()) {
      state.browserPreview.fullscreen = false;
      return true;
    }
    if (payload.type === "preferences") {
      state.browserControl = {
        ...state.browserControl,
        defaultMode: state.browserControl.modes.includes(payload.default_mode) ? payload.default_mode : state.browserControl.defaultMode,
        modes: Array.isArray(payload.modes) && payload.modes.length ? payload.modes : state.browserControl.modes,
      };
      return true;
    }
    if (payload.type === "error") {
      // A failure for a Task the user is not looking at would be noise.
      if (payload.task_id && payload.task_id !== currentBrowserTaskId()) return false;
      state.notice = { tone: "warn", text: browserFailureNotice(payload) };
      return true;
    }
    if (payload.type === "sessions") return applyBrowserSessions(payload);
    return false;
  }

  async function controlBrowserSession(action, session) {
    const request = browserTaskRequest();
    const handler = desktopHost?.browser?.[action];
    if (!request || !session?.browser_session_id || typeof handler !== "function") return;
    state.browserControl = { ...state.browserControl, loading: true, error: null };
    try {
      await handler({ ...request, browserSessionId: session.browser_session_id });
    } catch (error) {
      if (!ownsBrowserTaskRequest(request)) return;
      state.notice = { tone: "warn", text: error?.message || "The browser action failed." };
    }
    if (!ownsBrowserTaskRequest(request)) return;
    state.browserControl = { ...state.browserControl, loading: false };
    await refreshBrowserSessions(request.taskId);
    if (ownsBrowserTaskRequest(request)) renderTaskWorkspaceSurface();
  }

  async function revokeBrowserSite(session, origin) {
    const request = browserTaskRequest();
    const handler = desktopHost?.browser?.revokeSite;
    if (!request || !session?.browser_session_id || !origin || typeof handler !== "function") return;
    try {
      await handler({ ...request, browserSessionId: session.browser_session_id, origin });
      if (!ownsBrowserTaskRequest(request)) return;
      state.notice = `Revoked ${origin} for this Task. It will ask again before using that site.`;
    } catch (error) {
      if (!ownsBrowserTaskRequest(request)) return;
      state.notice = { tone: "warn", text: error?.message || "The site grant could not be revoked." };
    }
    await refreshBrowserSessions(request.taskId);
    if (ownsBrowserTaskRequest(request)) renderTaskWorkspaceSurface();
  }

  async function saveBrowserDefaultMode(mode) {
    if (typeof desktopHost?.browser?.setDefaultMode !== "function") return;
    const previous = state.browserControl.defaultMode;
    if (!state.browserControl.modes.includes(mode) || mode === previous) return;
    state.browserControl = { ...state.browserControl, defaultMode: mode };
    try {
      const result = await desktopHost.browser.setDefaultMode({ mode });
      state.browserControl = { ...state.browserControl, defaultMode: result?.default_mode || mode };
      state.notice = `New Task browsers will open in ${browserModeLabel(mode)}.`;
    } catch (error) {
      state.browserControl = { ...state.browserControl, defaultMode: previous };
      state.notice = { tone: "warn", text: error?.message || "The browser preference was not saved." };
    }
    render();
  }

  async function allowBlockedNavigationOrigin() {
    const blocked = state.browserPreview.blockedNavigation;
    if (!blocked?.origin) return;
    await allowTaskPreviewOrigin(blocked.origin);
  }

  async function openBlockedNavigationExternally() {
    const request = taskPreviewRequest();
    const blocked = state.browserPreview.blockedNavigation;
    if (!request || !blocked?.url || typeof desktopHost?.preview?.openBlocked !== "function") return;
    try {
      const result = await desktopHost.preview.openBlocked({ ...request, url: blocked.url });
      if (!ownsTaskPreviewRequest(request)) return;
      mergeTaskPreviewState(result);
    } catch (error) {
      if (!ownsTaskPreviewRequest(request)) return;
      state.browserPreview.originNotice = { kind: "error", message: error?.message || "The link could not be opened." };
    }
    renderTaskWorkspaceSurface();
  }

  async function runTaskPreviewOperation(operation, input = {}) {
    const request = taskPreviewRequest();
    const handler = desktopHost?.preview?.[operation];
    if (!request || typeof handler !== "function") {
      state.browserPreview.originNotice = { kind: "error", message: !request ? "Browser is unavailable: no browser owned by this task and workspace." : `Browser operation ${operation} is unavailable in this desktop runtime.` };
      renderTaskWorkspaceSurface();
      return;
    }
    const stillOwned = () => ownsTaskPreviewRequest(request);
    try {
      const result = await handler({ ...request, ...input });
      if (stillOwned()) {
        mergeTaskPreviewState(result);
        state.browserPreview.originNotice = null;
      }
    } catch (error) {
      if (stillOwned()) state.browserPreview.originNotice = { kind: "error", message: error.message || "Browser operation failed." };
    }
    if (stillOwned()) renderTaskWorkspaceSurface();
  }

  function navigateTaskBrowserAddress(value) {
    const address = String(value || "").trim();
    let url;
    try {
      url = new URL(address.includes("://") ? address : `https://${address}`);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !address) throw new Error();
    } catch {
      state.browserPreview.originNotice = { kind: "error", message: "Enter a valid HTTP or HTTPS address." };
      renderTaskWorkspaceSurface();
      return;
    }
    void runTaskPreviewOperation("navigate", { url: url.href });
  }

  async function allowTaskPreviewOrigin(value) {
    const request = taskPreviewRequest();
    const handler = desktopHost?.preview?.allowOrigin;
    const origin = String(value || "").trim();
    if (!request || typeof handler !== "function") return;
    if (!origin) {
      state.browserPreview.originNotice = { kind: "error", message: "Enter an HTTP or HTTPS origin such as https://example.com." };
      renderTaskWorkspaceSurface();
      return;
    }
    try {
      const result = await handler({ ...request, origin });
      if (!ownsTaskPreviewRequest(request)) return;
      mergeTaskPreviewState(result);
      state.browserPreview.allowOriginOpen = false;
      state.browserPreview.error = null;
      state.browserPreview.originNotice = { kind: "success", message: `Allowed ${origin} for this task's Preview.` };
    } catch (error) {
      if (!ownsTaskPreviewRequest(request)) return;
      // Keep the input open so the user can retry, and explain why nothing changed.
      state.browserPreview.originNotice = { kind: "error", message: error?.message || "The Preview origin could not be added." };
    }
    renderTaskWorkspaceSurface();
  }

  async function refreshTaskPreviewDebug() {
    const request = taskPreviewRequest();
    if (!request || !desktopHost?.preview) return;
    try {
      const [consoleResult, networkResult] = await Promise.all([
        desktopHost.preview.console(request),
        desktopHost.preview.networkFailures(request),
      ]);
      if (!ownsTaskPreviewRequest(request)) return;
      mergeTaskPreviewState(consoleResult);
      state.browserPreview.consoleItems = consoleResult.items || [];
      state.browserPreview.networkItems = networkResult.items || [];
      state.browserPreview.networkFailures = Number(networkResult.network_failures || networkResult.items?.length || 0);
    } catch (error) {
      if (!ownsTaskPreviewRequest(request)) return;
      state.browserPreview.error = error.message || "Preview diagnostics could not be loaded.";
    }
    renderTaskWorkspaceSurface();
  }

  async function closeTaskPreview() {
    const request = taskPreviewRequest();
    if (!request || !desktopHost?.preview?.close) return;
    try {
      await desktopHost.preview.close(request);
    } catch (error) {
      if (ownsTaskPreviewRequest(request)) {
        state.browserPreview.originNotice = { kind: "error", message: error.message || "Preview could not be closed." };
        renderTaskWorkspaceSurface();
      }
      return;
    }
    if (!ownsTaskPreviewRequest(request)) return;
    state.browserPreview = {
      ...state.browserPreview,
      previewSessionId: "",
      taskId: "",
      allowedOrigin: "",
      allowedOrigins: [],
      allowOriginOpen: false,
      originNotice: null,
      url: "",
      status: "closed",
      error: null,
      expanded: false,
      debugOpen: false,
      consoleItems: [],
      networkItems: [],
      mounted: false,
      mountedPreviewSessionId: "",
      mountedTaskId: "",
      lastBoundsKey: "",
    };
    state.ui.taskRailTab = "task";
    renderTaskWorkspaceSurface();
  }

  function syncEmbeddedPreviewSurface() {
    if (!desktopHost?.preview) return Promise.resolve();
    const syncVersion = ++embeddedPreviewSyncVersion;
    embeddedPreviewSyncQueue = embeddedPreviewSyncQueue
      .catch(() => undefined)
      .then(() => syncEmbeddedPreviewSurfaceNow(syncVersion));
    return embeddedPreviewSyncQueue;
  }

  function canMountEmbeddedPreview(request, slot) {
    return Boolean(request && ownsTaskPreviewRequest(request)) && shouldMountTaskPreview({
      previewSessionId: request?.previewSessionId,
      previewTaskId: request?.taskId,
      previewStatus: state.browserPreview.status,
      focusedTaskId: state.workspaceDetail?.session?.session_id || "",
      hasSlot: Boolean(slot),
      overlayOpen: Boolean(document.querySelector(PREVIEW_BLOCKING_OVERLAY_SELECTOR)),
    });
  }

  async function syncEmbeddedPreviewSurfaceNow(syncVersion) {
    if (syncVersion !== embeddedPreviewSyncVersion) return;
    if (isBrowserPanelResizing()) return;
    const request = taskPreviewRequest();
    const slot = document.querySelector("[data-task-preview-slot]");
    if (slot !== previewObservedSlot && globalThis.ResizeObserver) {
      previewSlotResizeObserver?.disconnect();
      previewSlotResizeObserver ||= new ResizeObserver(schedulePreviewLayoutSync);
      previewObservedSlot = slot;
      if (slot) previewSlotResizeObserver.observe(slot);
    }
    if (!canMountEmbeddedPreview(request, slot)) {
      await unmountEmbeddedPreviewSurface();
      return;
    }
    const mountedRequest = mountedTaskPreviewRequest();
    if (mountedRequest && (
      mountedRequest.previewSessionId !== request.previewSessionId || mountedRequest.taskId !== request.taskId
    )) await unmountEmbeddedPreviewSurface();
    if (syncVersion !== embeddedPreviewSyncVersion || !ownsTaskPreviewRequest(request)) return;
    const rect = slot.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 120 || rect.bottom <= 0 || rect.right <= 0) return;
    const bounds = {
      x: Math.max(0, Math.round(rect.left)),
      y: Math.max(0, Math.round(rect.top)),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    const boundsKey = `${bounds.x}:${bounds.y}:${bounds.width}:${bounds.height}:${state.browserPreview.viewport}`;
    try {
      const mounted = mountedTaskPreviewRequest();
      const result = !mounted || mounted.previewSessionId !== request.previewSessionId || mounted.taskId !== request.taskId
        ? await desktopHost.preview.mount({ ...request, bounds })
        : boundsKey !== state.browserPreview.lastBoundsKey
          ? await desktopHost.preview.setBounds({ ...request, bounds })
          : null;
      // A newer layout pass can update bounds after this IPC completes. It
      // must not detach a still-visible browser and restart the mount cycle.
      if (!canMountEmbeddedPreview(request, document.querySelector("[data-task-preview-slot]"))) {
        await desktopHost.preview.unmount(request).catch(() => undefined);
        if (ownsTaskPreviewRequest(request)) clearMountedTaskPreview(request);
        return;
      }
      if (result && mergeTaskPreviewState(result)) queueMicrotask(() => { if (ownsTaskPreviewRequest(request)) renderTaskWorkspaceSurface(); });
      if (!mounted || mounted.taskId !== request.taskId) void refreshBrowserSessions(request.taskId).then((changed) => { if (changed && ownsTaskPreviewRequest(request)) renderTaskWorkspaceSurface(); });
      state.browserPreview.mounted = true;
      state.browserPreview.mountedPreviewSessionId = request.previewSessionId;
      state.browserPreview.mountedTaskId = request.taskId;
      state.browserPreview.lastBoundsKey = boundsKey;
    } catch (error) {
      if (syncVersion !== embeddedPreviewSyncVersion || !ownsTaskPreviewRequest(request)) return;
      state.browserPreview.status = "error";
      state.browserPreview.error = error.message || "Preview could not be mounted.";
    }
  }

  function activeTaskPreview(detail = state.workspaceDetail) {
    const taskId = detail?.session?.session_id || "";
    if (state.browserPreview.previewSessionId && state.browserPreview.taskId === taskId && state.browserPreview.status !== "closed") {
      return state.browserPreview;
    }
    const projected = (detail?.browser_sessions || []).find((item) => item.status !== "closed") || null;
    return projected ? {
      ...state.browserPreview,
      previewSessionId: projected.preview_session_id,
      taskId: projected.session_id,
      allowedOrigin: projected.allowed_origin,
      allowedOrigins: Array.isArray(projected.allowed_origins) ? projected.allowed_origins : [projected.allowed_origin],
      allowOriginOpen: false,
      originNotice: null,
      url: projected.allowed_origin,
      status: projected.status,
    } : null;
  }

  function formatBrowserIdle(idleMs) {
    const seconds = Math.max(0, Math.round(Number(idleMs || 0) / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.round(seconds / 60);
    return minutes < 60 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
  }

  // The user must be able to see and take back every browser the Task owns:
  // which mode it is, what page it is on, whether it is paused for them, and
  // which sites it may use without asking again.
  function renderBrowserSessionStrip(location = "rail") {
    const taskId = currentBrowserTaskId();
    const control = state.browserControl;
    if (!taskId || typeof desktopHost?.browser?.sessions !== "function") return "";
    const sessions = control.taskId === taskId ? control.sessions || [] : [];
    if (location === "panel") {
      const shared = sessions.find((item) => item.browser_session_id === state.browserPreview.previewSessionId);
      const paused = shared?.paused === true;
      return `<div class="browser-shared-control" role="status" data-browser-owner="${escapeHtml(taskId)}">
        <span class="browser-control-status ${paused ? "is-paused" : ""}">${shared ? paused ? "You have control · model paused" : "Shared with model" : state.browserPreview.previewSessionId ? "Connecting browser controls…" : "No browser is open for this Task yet."}</span>
        ${shared ? `<button type="button" data-action="browser-session-toggle" data-session-id="${escapeHtml(shared.browser_session_id)}" data-next="${paused ? "resume" : "pause"}" ${control.loading ? "disabled" : ""}>${paused ? "Resume model" : "Take control"}</button>` : `<button type="button" data-action="browser-sessions-refresh">Refresh controls</button>`}
        <span class="browser-profile-scope" title="Persistent cookies, localStorage and IndexedDB stay in this task profile on this device. Session cookies follow Chromium lifetime; sessionStorage lasts for the open tab. Local previews also separate primary origins. Other chats and your system Chrome profile are separate.">Task login profile ⓘ</span>
        ${control.error ? `<span class="browser-sessions-error">${escapeHtml(control.error)}</span>` : ""}
      </div>`;
    }
    if (!sessions.length && !control.recoveryCount && location !== "panel") return "";
    const modes = Array.isArray(control.modes) && control.modes.length ? control.modes : ["isolated", "chrome", "edge"];
    const modeOptions = modes.map((mode) => `<option value="${escapeHtml(mode)}" ${mode === control.defaultMode ? "selected" : ""}>${escapeHtml(browserModeLabel(mode))}</option>`).join("");
    const sessionHtml = sessions.map((session) => {
      const sessionId = String(session.browser_session_id || "");
      const paused = session.paused === true;
      const title = session.title || session.url || "Untitled page";
      const tabCount = Number(session.tab_count || 0);
      const sites = Array.isArray(session.sites) ? session.sites : [];
      return `<article class="browser-session ${paused ? "is-paused" : ""}" data-browser-session="${escapeHtml(sessionId)}">
        <header>
          <span class="browser-session-mode">${escapeHtml(browserModeLabel(session.mode))}</span>
          <strong title="${escapeHtml(title)}">${escapeHtml(title)}</strong>
          ${paused ? '<span class="browser-session-paused">Paused for you</span>' : ""}
        </header>
        <p class="browser-session-url" title="${escapeHtml(session.url || "")}">${escapeHtml(session.url || "No page yet")}</p>
        <div class="browser-session-meta"><span>${escapeHtml(`${tabCount} tab${tabCount === 1 ? "" : "s"}`)}</span><span>Idle ${escapeHtml(formatBrowserIdle(session.idle_ms))}</span></div>
        <div class="browser-session-actions">
          <button type="button" class="secondary" data-action="browser-session-toggle" data-session-id="${escapeHtml(sessionId)}" data-next="${paused ? "resume" : "pause"}">${paused ? "Resume for the Task" : "Take control"}</button>
          <button type="button" data-action="browser-session-close" data-session-id="${escapeHtml(sessionId)}">Close</button>
        </div>
        ${sites.length ? `<div class="browser-session-sites"><span>Allowed sites</span>${sites.map((site) => `<button type="button" class="browser-session-site" data-action="browser-session-revoke" data-session-id="${escapeHtml(sessionId)}" data-origin="${escapeHtml(site)}" title="Revoke ${escapeHtml(site)}" aria-label="Revoke access to ${escapeHtml(site)}">${escapeHtml(site)} <span aria-hidden="true">&times;</span></button>`).join("")}</div>` : ""}
      </article>`;
    }).join("");
    return `<section class="browser-sessions" aria-label="Task browsers" data-browser-sessions>
      <header class="browser-sessions-header">
        <strong>Task browsers</strong>
        <button type="button" class="browser-sessions-refresh" data-action="browser-sessions-refresh" aria-label="Refresh task browsers" title="Refresh">&#8635;</button>
        <label class="browser-sessions-default">New browser<select data-action="browser-default-mode" aria-label="Default browser mode">${modeOptions}</select></label>
      </header>
      ${typeof desktopHost?.browser?.workspaceData === "function" ? `<button type="button" data-action="browser-data-restore">Restore saved tabs</button>` : ""}
      ${control.error ? `<p class="browser-sessions-error" role="status">${escapeHtml(control.error)}</p>` : ""}
      ${sessionHtml || '<p class="browser-sessions-empty">No browser is open for this Task yet.</p>'}
    </section>`;
  }

  function renderTaskBrowserPanel() {
    const size = browserPanelSize(state.browserPreview.panelSize, window.innerWidth, window.innerHeight);
    return `<aside id="task-browser-panel" class="task-browser-panel ${state.browserPreview.fullscreen ? "is-fullscreen" : ""}" data-browser-panel aria-label="Browser">
      <div class="browser-panel-resize-edge" role="separator" tabindex="0" aria-label="Resize browser width" aria-orientation="vertical" data-browser-panel-resize="width"></div>
      ${state.browserPreview.sizeOpen ? `<div class="browser-panel-size-controls"><label>Width<input type="number" aria-label="Browser width" data-browser-panel-dimension="width" value="${size.width}" min="120" step="1"></label><select aria-label="Browser width preset" data-browser-panel-preset><option value="">Custom width</option><option value="480">Compact · 480 px</option><option value="640">Standard · 640 px</option><option value="800">Wide · 800 px</option></select></div>` : ""}
      ${renderTaskPreviewSurface("panel")}
    </aside>`;
  }

  function browserIcon(path) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
  }

  function renderBrowserToolbar(preview) {
    const browser = state.browserPreview;
    const button = (action, label, path, disabled = false) => `<button type="button" class="browser-chrome-button" data-action="${action}" aria-label="${label}" title="${label}" ${disabled ? "disabled" : ""}>${browserIcon(path)}</button>`;
    const item = (action, label, suffix = "", disabled = false) => `<button type="button" role="menuitem" data-action="${action}" ${disabled ? "disabled" : ""}><span>${label}</span><small>${suffix}</small></button>`;
    return `<div class="browser-toolbar" role="toolbar" aria-label="Browser controls">
      <div class="browser-history-controls">${button("task-preview-back", "Back", "m14 6-6 6 6 6", !preview.canGoBack)}${button("task-preview-forward", "Forward", "m10 6 6 6-6 6", !preview.canGoForward)}${button("task-preview-reload", "Reload", "M20 7v5h-5M20 12a8 8 0 1 0-2 5")}</div>
      <label class="browser-address-field">${browserIcon("M7 10V7a5 5 0 0 1 10 0v3M5 10h14v11H5z")}<input class="task-preview-address" type="text" data-task-preview-address aria-label="Browser address" value="${escapeHtml(preview.url || preview.allowedOrigin || "")}" placeholder="Enter a URL" spellcheck="false" autocomplete="off"></label>
      ${renderBrowserSessionStrip("panel")}
      <button type="button" class="browser-chrome-button browser-menu-toggle" data-action="browser-menu-toggle" aria-label="Browser menu" title="Browser menu" aria-haspopup="menu" aria-expanded="${Boolean(browser.menuOpen)}">${browserIcon("M5 12h.01M12 12h.01M19 12h.01")}</button>
      ${browser.fullscreen ? button("browser-panel-fullscreen", "Exit fullscreen", "M9 3v6H3m12 12v-6h6M9 9 3 3m12 12 6 6") : ""}
    </div>
    ${browser.menuOpen ? `<div class="browser-menu-popover" role="menu" aria-label="Browser options">
      ${item("browser-tab-new", "New tab")}${item("browser-tab-reopen", "Reopen closed tab", "", !browser.canReopenTab)}
      <div class="browser-menu-zoom" role="group" aria-label="Page zoom"><span>Zoom</span><button type="button" data-action="browser-zoom-out" aria-label="Zoom out">−</button><button type="button" data-action="browser-zoom-reset" aria-label="Reset zoom">${Math.round((browser.zoomFactor || 1) * 100)}%</button><button type="button" data-action="browser-zoom-in" aria-label="Zoom in">+</button></div>
      ${item("browser-panel-focus", browser.focus ? "Show conversation beside page" : "Focus page")}
      ${item("browser-panel-fullscreen", browser.fullscreen ? "Exit fullscreen" : "Fullscreen browser")}
      ${item("browser-panel-size", "Set pane width")}
      ${item("task-preview-toggle-mobile", browser.viewport === "mobile" ? "Desktop viewport" : "Mobile viewport")}
      <hr>${item("task-preview-devtools", "Developer tools", "F12")}${item("task-preview-debug", "Console and failed requests", String((browser.consoleErrors || 0) + (browser.networkFailures || 0)))}
      ${item("task-preview-allow-origin", "Allow another origin")}${item("task-preview-external", "Open in system browser")}
      <hr>${item("browser-data-downloads", "Downloads")}${item("browser-data-restore", "Restore saved tabs")}
      ${item("browser-data-retention", state.browserControl?.profile?.retain === false ? "Keep login data after exit" : "Clear login data on exit")}
      ${item("browser-data-clear-site", "Clear this site's login data")}${item("browser-data-clear-task", "Clear all task browser data")}
      <p class="browser-menu-profile">${state.browserControl?.profile?.retain === false ? "Login data clears on exit." : "Login data stays with this task."} Saved tabs reload after restart; page scripts and unsaved forms restart.</p>
      ${state.browserControl?.profile ? `<p class="browser-menu-profile">${Number(state.browserControl?.profile.profiles || 0)} task profiles · ${Number(state.browserControl?.profile.recovery_count || 0)} saved browsers${state.browserControl?.profile.sites?.length ? ` · Sites: ${state.browserControl?.profile.sites.map(escapeHtml).join(", ")}` : ""}</p>${(state.browserControl?.profile.downloads || []).map(item => `<p class="browser-menu-profile">${escapeHtml(item.filename)} · ${escapeHtml(item.state)} · ${Number(item.received_bytes || 0)}/${Number(item.total_bytes || 0)} bytes</p>`).join("")}` : ""}
      <hr>${item("browser-panel-hide", "Hide page")}${item("task-preview-close", "Close browser")}
    </div>` : ""}`;
  }

  function rememberWorkspaceFile() {
    const taskId = currentBrowserTaskId();
    const preview = state.artifactPreview;
    if (!taskId || !preview?.open || (preview.taskId && preview.taskId !== taskId)) return;
    state.workspaceFilesByTask ||= {};
    const files = state.workspaceFilesByTask[taskId] ||= [];
    const id = preview.workspaceKey || preview.artifactId;
    if (!id) return;
    preview.workspaceKey = id;
    preview.taskId = taskId;
    const index = files.findIndex(file => file.workspaceKey === id);
    if (index < 0) files.push(preview);
    else files[index] = preview;
  }

  function renderTaskWorkspaceTabs() {
    const taskId = currentBrowserTaskId();
    const preview = state.artifactPreview;
    const activeFileId = preview?.open && preview.taskId === taskId ? preview.workspaceKey : "";
    return renderConversationWorkflowLinks(state.workspaceDetail, state.planner.activeProposal, state.workflowPreview, activeTaskPreview(), {
      activeFileId,
      files: (state.workspaceFilesByTask?.[taskId] || []).map(file => ({ id: file.workspaceKey, name: file.detail?.artifact?.name || file.name || "File" })),
    });
  }

  function activateWorkspaceFile(preview) {
    rememberWorkspaceFile();
    if (state.artifactPreview) state.artifactPreview.open = false;
    state.artifactPreview = preview;
    preview.open = true;
    rememberWorkspaceFile();
    state.browserPreview.expanded = false;
    if (state.workflowPreview?.embedded) {
      stopWorkflowPreviewPolling();
      state.workflowPreview = null;
      buildStudioLocationState();
    }
  }

  async function toggleBrowserMenu() {
    const browser = state.browserPreview;
    browser.menuOpen = !browser.menuOpen;
    browser.menuPoster = "";
    if (browser.menuOpen) void manageBrowserWorkspace("status");
    if (browser.menuOpen && desktopHost?.preview?.screenshot) {
      const request = taskPreviewRequest();
      const tabId = browser.activeTabId;
      const stillOwned = () => request && ownsTaskPreviewRequest(request) && state.browserPreview.activeTabId === tabId && state.browserPreview.menuOpen;
      try {
        const result = await desktopHost.preview.screenshot({ ...request, displayOnly: true });
        if (!stillOwned()) return;
        state.browserPreview.menuPoster = result.poster_url || "";
      } catch {
        // The menu stays usable if the page is loading or has stopped rendering.
      }
      if (!stillOwned()) return;
    }
    renderTaskWorkspaceSurface();
    document.querySelector(state.browserPreview.menuOpen ? '.browser-menu-popover button' : '[data-action="browser-menu-toggle"]')?.focus({ preventScroll: true });
  }

  async function manageBrowserWorkspace(action) {
    const request = browserTaskRequest();
    if (!request || typeof desktopHost?.browser?.workspaceData !== "function") return;
    try {
      const result = await desktopHost.browser.workspaceData({ ...request, action, origin: state.browserPreview.url || state.browserPreview.allowedOrigin });
      if (!ownsBrowserTaskRequest(request)) return;
      if (Array.isArray(result.sessions)) applyBrowserSessions(result, request.taskId);
      state.browserControl = { ...state.browserControl, profile: result, error: result.error || null };
      if (action === "restore") {
        const surface = result.sessions?.find(item => item.surface)?.surface;
        if (surface) applyBrowserSessions({ ...result, active_browser_session_id: surface.preview_session_id }, request.taskId);
      }
    } catch (error) {
      if (!ownsBrowserTaskRequest(request)) return;
      state.browserControl = { ...state.browserControl, error: error.message || "Browser data operation failed." };
    }
    renderTaskWorkspaceSurface();
  }

  function handleBrowserWorkspaceAction(action, button) {
    if (action.startsWith("browser-data-")) { void manageBrowserWorkspace(action.slice("browser-data-".length)); return true; }
    if (action === "workspace-file-select" || action === "workspace-file-close") {
      const taskId = currentBrowserTaskId();
      const files = state.workspaceFilesByTask?.[taskId] || [];
      const file = files.find(file => file.workspaceKey === button.dataset.fileId);
      if (!file) return true;
      if (action === "workspace-file-close") {
        state.workspaceFilesByTask[taskId] = files.filter(item => item !== file);
        if (state.artifactPreview === file) state.artifactPreview = emptyArtifactPreview();
      } else {
        activateWorkspaceFile(file);
      }
      renderTaskWorkspaceSurface();
      return true;
    }
    if (action === "browser-menu-toggle") {
      void toggleBrowserMenu();
      return true;
    }
    if (action === "browser-panel-focus") {
      state.browserPreview.focus = !state.browserPreview.focus;
      renderTaskWorkspaceSurface();
      return true;
    }
    if (["browser-zoom-in", "browser-zoom-out", "browser-zoom-reset"].includes(action)) {
      const zoomFactor = action === "browser-zoom-reset" ? 1 : Math.max(0.5, Math.min(2, (state.browserPreview.zoomFactor || 1) + (action === "browser-zoom-in" ? 0.1 : -0.1)));
      void runTaskPreviewOperation("setZoom", { zoomFactor });
      return true;
    }
    if (action === "task-preview-toggle-mobile") {
      state.browserPreview.viewport = state.browserPreview.viewport === "mobile" ? "desktop" : "mobile";
      void runTaskPreviewOperation("setViewport", { mode: state.browserPreview.viewport });
      return true;
    }
    if (action === "browser-tab-reopen") { openConversationBrowser(); void runTaskPreviewOperation("reopenTab"); return true; }
    if (action === "browser-tab-switch") {
      openConversationBrowser();
      if (button.dataset.tabId !== state.browserPreview.activeTabId) void runTaskPreviewOperation("switchTab", { tabId: button.dataset.tabId });
      return true;
    }
    if (action === "browser-tab-new") {
      openConversationBrowser();
      void runTaskPreviewOperation("newTab", { url: state.browserPreview.url || state.browserPreview.allowedOrigin });
      return true;
    }
    if (action === "browser-tab-close") {
      if ((state.browserPreview.tabs || []).length <= 1) {
        void closeTaskPreview();
      } else void runTaskPreviewOperation("closeTab", { tabId: button.dataset.tabId });
      return true;
    }
    return false;
  }

  function renderTaskPreviewSurface(location = "rail") {
    const preview = activeTaskPreview();
    if (!preview) return '<div class="task-preview-empty"><strong>No Preview</strong></div>';
    const debug = state.browserPreview;
    const unavailable = !desktopHost?.preview;
    const browserFailure = preview.error || (debug.error && debug.status === "error" ? debug.error : "");
    const reopenRequired = preview.status === "stale" || preview.status === "crashed";
    const debugItems = [...(debug.consoleItems || []), ...(debug.networkItems || [])];
    const debugItemHtml = debugItems.slice(-40).map((item) => `<article class="${escapeHtml(item.level || "error")}"><span>${escapeHtml(item.level || item.code || "request")}</span><p>${escapeHtml(item.message || item.description || item.url || "Browser event")}</p></article>`).join("");
    return `<section class="task-preview-surface ${location === "center" ? "is-expanded" : ""}" data-task-preview-surface>
      ${renderBrowserToolbar(preview)}
      ${debug.allowOriginOpen ? `<div class="task-preview-origin-row"><input type="url" data-task-preview-origin-input placeholder="https://example.com" aria-label="Origin to allow" spellcheck="false"><button class="primary" type="button" data-action="task-preview-allow-origin-submit">Allow</button></div>` : ""}
      ${debug.originNotice?.message ? `<div class="task-preview-origin-feedback ${debug.originNotice.kind === "success" ? "is-success" : "is-error"}" role="status">${escapeHtml(debug.originNotice.message)}</div>` : ""}
      ${debug.blockedNavigation?.url ? `<div class="task-preview-blocked" role="status"><div class="task-preview-blocked-copy"><strong>A link left the Preview</strong><span title="${escapeHtml(debug.blockedNavigation.url)}">${escapeHtml(debug.blockedNavigation.url)}</span></div><div class="task-preview-blocked-actions">${debug.blockedNavigation.origin ? `<button type="button" class="secondary" data-action="task-preview-allow-blocked-origin">Allow ${escapeHtml(debug.blockedNavigation.origin)}</button>` : ""}<button type="button" data-action="task-preview-open-blocked-external">Open in my browser</button><button type="button" class="task-preview-blocked-dismiss" data-action="task-preview-blocked-dismiss" aria-label="Dismiss blocked link">&#10005;</button></div></div>` : ""}
      <div class="task-preview-frame ${debug.viewport === "mobile" ? "mobile" : "desktop"} ${unavailable ? "unavailable" : ""}" data-task-preview-slot>
        ${debug.menuOpen && debug.menuPoster ? `<img class="browser-menu-poster" src="${escapeHtml(debug.menuPoster)}" alt="" aria-hidden="true">` : ""}
        ${unavailable
          ? '<div><strong>Desktop Preview unavailable</strong></div>'
          : preview.status === "loading"
            ? '<div><strong>Loading Preview...</strong></div>'
            : reopenRequired
              ? `<div><strong>${preview.status === "stale" ? "Preview disconnected" : "Preview renderer stopped"}</strong><p>The previous page cannot be resumed safely.</p><button class="primary" type="button" data-action="task-preview-reopen">Reopen from Outputs</button></div>`
              : preview.status === "error"
                ? `<div><strong>Browser unavailable</strong><p>${escapeHtml(browserFailure || "The browser page failed to load.")}</p></div>`
                : ""}
      </div>
      ${debug.debugOpen ? `<div class="task-preview-debug-panel"><header><strong>Console</strong><span>${escapeHtml(`${debug.consoleErrors} errors / ${debug.networkFailures} failed requests`)}</span></header><div>${debugItems.length > 40 ? '<p class="muted">仅显示最近 40 条</p>' : ""}${debugItemHtml || '<p class="muted">No console errors or failed requests.</p>'}</div></div>` : ""}
    </section>`;
  }

  function openConversationBrowser() {
    if (!["loading", "ready", "error"].includes(activeTaskPreview()?.status)) return false;
    if (state.artifactPreview) state.artifactPreview.open = false;
    if (state.workflowPreview?.embedded) {
      stopWorkflowPreviewPolling();
      state.workflowPreview = null;
      buildStudioLocationState();
    }
    openTaskActivityRail("preview");
    return true;
  }

  function openConversationPreviewLink(event) {
    if (event.defaultPrevented || event.button > 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return false;
    const link = event.target.closest?.(".conversation-markdown a[href]");
    if (!link || !desktopHost?.preview?.navigate) return false;
    let url;
    try { url = new URL(link.href); } catch { return false; }
    const preview = activeTaskPreview();
    const allowedOrigins = preview?.allowedOrigins?.length ? preview.allowedOrigins : [preview?.allowedOrigin];
    if (preview?.status !== "ready" || (preview.source !== "browser" && !allowedOrigins.includes(url.origin)) || !["http:", "https:"].includes(url.protocol)) return false;
    event.preventDefault();
    state.browserPreview = { ...state.browserPreview, ...preview, url: url.href, lastBoundsKey: "" };
    openConversationBrowser();
    void runTaskPreviewOperation("navigate", { url: url.href });
    return true;
  }

  function taskWorkbenchRouteForRailTab(tab) {
    return tab === "task" ? "workflow" : tab;
  }

  function taskRailTabForWorkbenchRoute(viewId) {
    return viewId === "workflow" ? "task" : viewId;
  }

  function selectTaskWorkbenchRailTab(tab) {
    if (tab === "preview" && !["loading", "ready", "error"].includes(activeTaskPreview()?.status)) return false;
    const sessionId = state.workspaceDetail?.session?.session_id || state.selectedSessionId || "";
    if (sessionId) {
      taskWorkbenchModel.setActiveSession(sessionId);
      taskWorkbenchModel.selectView(sessionId, taskWorkbenchRouteForRailTab(tab));
      void taskWorkbenchModel.openView(sessionId, taskWorkbenchRouteForRailTab(tab)).catch(() => undefined);
    }
    state.ui.taskRailTab = tab;
    state.ui.taskRailUserSelected = true;
    if (tab === "preview") {
      state.browserPreview.expanded = true;
      state.ui.taskRailCollapsed = true;
    }
  }

  function openTaskActivityRail(tab = "task") {
    if (selectTaskWorkbenchRailTab(tab) === false) return;
    state.ui.taskRailCollapsed = tab === "preview";
    if (tab !== "preview") state.browserPreview.expanded = false;
    state.ui.taskRailVisibilityTouched = true;
    if (state.ui.taskRailTab === "outputs") state.ui.taskContextExpanded = true;
    renderTaskWorkspaceSurface();
    document.querySelector('.task-workspace-rail-tabs [aria-selected="true"]')?.focus({ preventScroll: true });
    if (state.ui.taskRailTab === "task") void taskActivityController.loadTimelineDetails();
  }

  function taskWorkspaceRailTabList(detail) {
    const modelTabs = taskWorkspaceRailTabs(detail);
    const proposalVisible = Boolean(state.planner.activeProposal?.proposal_id);
    const taskTabs = proposalVisible && !modelTabs.includes("task")
      ? ["task", ...modelTabs]
      : modelTabs;
    const previewIndex = taskTabs.indexOf("preview");
    const tabs = taskTabs.includes("workspace")
      ? taskTabs
      : previewIndex >= 0
        ? [...taskTabs.slice(0, previewIndex), "workspace", ...taskTabs.slice(previewIndex)]
        : [...taskTabs, "workspace"];
    return tabs.length ? tabs : ["outputs"];
  }

  return { activeTaskPreview, mergeTaskPreviewState, currentBrowserTaskId, refreshBrowserSessions, applyBrowserDesktopEvent, controlBrowserSession, revokeBrowserSite, saveBrowserDefaultMode, allowBlockedNavigationOrigin, openBlockedNavigationExternally, runTaskPreviewOperation, navigateTaskBrowserAddress, allowTaskPreviewOrigin, refreshTaskPreviewDebug, closeTaskPreview, renderBrowserSessionStrip, renderTaskBrowserPanel, handleBrowserWorkspaceAction, renderTaskPreviewSurface, openConversationBrowser, openConversationPreviewLink, rememberWorkspaceFile, renderTaskWorkspaceTabs, activateWorkspaceFile, previewDesktopWorkspaceSite, applyBrowserPanelSize, unmountEmbeddedPreviewSurface, syncEmbeddedPreviewSurface, invalidateBrowserLayout, taskWorkbenchRouteForRailTab, taskRailTabForWorkbenchRoute, selectTaskWorkbenchRailTab, openTaskActivityRail, taskWorkspaceRailTabList };
}
