const { app, BrowserWindow, dialog, ipcMain, net: electronNet, Notification, safeStorage, session, shell, WebContentsView, Tray, Menu, nativeImage } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const {
  ServiceSupervisor,
  desktopLoopbackEndpoints,
  desktopStudioUrl,
} = require("../src/service-supervisor.cjs");
const { RuntimeProvisioner } = require("../src/runtime-provisioner.cjs");
const { discoverLocalAgents } = require("../src/local-agent-discovery.cjs");
const { DesktopNotificationHost, loadWorkspaceNotifications } = require("../src/notification-host.cjs");
const { StudioCredentialVault } = require("../src/studio-credential-vault.cjs");
const { ServiceSecretVault } = require("../src/service-secret-vault.cjs");
const { injectStudioBearerAuthorization } = require("../src/studio-request-auth.cjs");
const { WorkspacePreviewHost } = require("../src/workspace-preview.cjs");
const { PreviewSurfaceHost } = require("../src/preview-surface-host.cjs");
const { autoUpdater } = require("electron-updater");
const { BrowserCapabilityHost, findBrowserExecutable } = require("../src/browser-capability.cjs");
const { stopBrowserProfileProcesses } = require("../src/browser-profile-process.cjs");
const { BrowserWorkspaceData } = require("../src/browser-workspace-data.cjs");
const { createBrowserWorkspaceActions } = require("../src/browser-workspace-actions.cjs");
const { WindowsCleanupHost } = require("../src/windows-cleanup-capability.cjs");
const { createCapabilityApprovalPresentation } = require("../src/capability-approval-presentation.cjs");
const {
  applicationExecutableLabel,
  selectInstalledApplication,
} = require("../src/application-capability.cjs");
const {
  canonicalDirectory,
  listWorkspaceDirectory,
  readWorkspaceText,
  resolveWithinRoot,
} = require("../src/workspace-capability.cjs");
const { createWorkspaceReferenceIndex } = require("../src/workspace-reference-index.cjs");
const { showStartupRecovery } = require("../src/startup-recovery.cjs");
const { RemoteAccessHost } = require("../src/remote-access-host.cjs");
const { createRemoteBackground } = require("../src/remote-background.cjs");
const { DesktopPhoneLink } = require("../src/phone-link.cjs");
const { phoneLanAddresses, startLanPhoneLink, LAN_PHONE_PORT } = require("../src/phone-link-lan.cjs");
const { loadIdentity, signalingOrigin } = require("../src/phone-link-auth.cjs");
const { CloudflareTunnelManager } = require("../src/cloudflare-tunnel-manager.cjs");

const DESKTOP_ENDPOINTS = desktopLoopbackEndpoints(process.env);
const phoneLinkEnrollmentKey = process.env.MY_MATE_PHONE_ENROLLMENT_KEY;
delete process.env.MY_MATE_PHONE_ENROLLMENT_KEY;
const STUDIO_URL = desktopStudioUrl(process.env, DESKTOP_ENDPOINTS);
const STUDIO_ORIGIN = new URL(STUDIO_URL).origin;
const repoRoot = app.isPackaged
  ? path.join(process.resourcesPath, "runtime")
  : path.resolve(__dirname, "..", "..", "..");
let desktopInstanceId = process.env.MY_MATE_DESKTOP_INSTANCE_ID || "";
const desktopRuntimeId = randomUUID();
let desktopBridgeToken = process.env.MY_MATE_DESKTOP_BRIDGE_TOKEN || "";
let supervisor = null;
let runtimeProvisioner = null;
let mainWindow = null;
let browserCapabilityHost = null;
let windowsCleanupHost = null;
const pendingDesktopCapabilities = new Map();
let previewSurfaceHost = null;
let notificationHost = null;
let studioCredentialVault = null;
let serviceSecretVault = null;
let studioBearerToken = "";
let studioCredentialStorage = "unavailable";
const workspacePreviewHost = new WorkspacePreviewHost();
const workspacePreviewLeases = new Map();
const PREVIEW_HEARTBEAT_INTERVAL_MS = 15_000;
let previewHeartbeatTimer = null;
const previewPersistence = new Map();
const previewStateWriteQueues = new Map();
let workspaceGrant = null;
let workspaceProjects = [];
let workspaceReferenceIndexState = null;
let quitting = false;
let shutdownComplete = false;
let shutdownPromise = null;
let desktopServicesReady = false;
let remoteAccessHost = null;
let cloudflareTunnel = null;
let remoteTray = null;
let desktopPhoneLink = null;
let lanPhoneLink = null;
let phoneLinkWindow = null;
let pendingWindowReveal = false;
const pendingStudioDialogs = new Map();
const execFileAsync = promisify(execFile);
if (process.env.MY_MATE_DESKTOP_USER_DATA_DIR) {
  const desktopUserDataDir = path.resolve(process.env.MY_MATE_DESKTOP_USER_DATA_DIR);
  fs.mkdirSync(desktopUserDataDir, { recursive: true });
  app.setPath("userData", desktopUserDataDir);
}
const hasSingleInstanceLock = app.requestSingleInstanceLock();

// Test-only: expose the Desktop renderer to the local CDP E2E drivers. The
// environment variable is never set by production launches, and Chromium
// binds this debugging endpoint to the local machine.
const desktopCdpPort = Number(process.env.MY_MATE_DESKTOP_CDP_PORT || 0);
if (Number.isInteger(desktopCdpPort) && desktopCdpPort > 0 && desktopCdpPort < 65_536) {
  app.commandLine.appendSwitch("remote-debugging-port", String(desktopCdpPort));
}

// Test-only: the headless CDP E2E drivers (desktop-standalone-site-e2e.mjs)
// drive the Studio renderer over a software-rendered display where the GPU
// compositor wedges on the DAG editor — Page.captureScreenshot with
// fromSurface:true hangs, and review surfaces stop re-rendering. Disabling
// hardware acceleration forces SwiftShader so the compositor stays responsive.
// Production launches never set this, so real users keep GPU rendering.
if (process.env.MY_MATE_DESKTOP_DISABLE_GPU === "1") {
  app.disableHardwareAcceleration();
}

function appendStartupLog(stage, error = null) {
  try {
    const logRoot = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(logRoot, { recursive: true });
    const detail = error instanceof Error ? `${error.stack || error.message}` : error ? String(error) : "";
    fs.appendFileSync(
      path.join(logRoot, "desktop-startup.log"),
      `${new Date().toISOString()} ${stage}${detail ? `\n${detail}` : ""}\n`,
      "utf8",
    );
  } catch {
    // Startup diagnostics must never prevent the application from opening.
  }
}

async function recoverStartupFailure(error) {
  appendStartupLog("startup-failed", error);
  const result = await showStartupRecovery({
    error,
    showMessageBox: (options) => dialog.showMessageBox(options),
    openLogs: () => shell.openPath(path.join(app.getPath("userData"), "logs")),
  });
  if (result === "retry") app.relaunch();
  app.quit();
}

function revealMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (!desktopServicesReady) {
      pendingWindowReveal = true;
      return false;
    }
    mainWindow = createMainWindow();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  pendingWindowReveal = false;
  return true;
}

if (!hasSingleInstanceLock) {
  appendStartupLog("secondary-instance-exit");
  if (app.isPackaged) app.quit();
  else {
    process.stderr.write("My Mate source startup refused: another Desktop instance owns this profile. Exit My Mate from the system tray, then rerun the development command.\n");
    app.exit(1);
  }
}

app.on("second-instance", () => {
  appendStartupLog("second-instance");
  if (!app.isPackaged) {
    appendStartupLog("source-launch-blocked");
    return;
  }
  revealMainWindow();
});

process.on("uncaughtException", (error) => appendStartupLog("uncaughtException", error));
process.on("unhandledRejection", (error) => appendStartupLog("unhandledRejection", error));

function configureAutoUpdates() {
  if (!app.isPackaged || process.env.MY_MATE_DISABLE_AUTO_UPDATE === "true") return;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on("update-available", async (info) => {
    const confirmation = await showStudioMessageBox(mainWindow, {
      type: "info",
      title: "My Mate update available",
      message: `Version ${info.version} is available.`,
      detail: "Download the signed update now? You can keep working while it downloads.",
      buttons: ["Download update", "Later"],
      defaultId: 0,
      cancelId: 1,
    });
    if (confirmation.response === 0) void autoUpdater.downloadUpdate();
  });
  autoUpdater.on("update-downloaded", async (info) => {
    const confirmation = await showStudioMessageBox(mainWindow, {
      type: "info",
      title: "Update ready",
      message: `My Mate ${info.version} is ready to install.`,
      detail: "Restart My Mate to apply the signed update.",
      buttons: ["Restart and install", "Later"],
      defaultId: 0,
      cancelId: 1,
    });
    if (confirmation.response === 0) autoUpdater.quitAndInstall(false, true);
  });
  autoUpdater.on("error", () => {});
  setTimeout(() => void autoUpdater.checkForUpdates().catch(() => {}), 5_000).unref?.();
}

function settlePendingStudioDialogs(response = null) {
  for (const [requestId, pending] of pendingStudioDialogs) {
    clearTimeout(pending.timer);
    pending.resolve({ response: response ?? pending.cancelId, checkboxChecked: false });
    pendingStudioDialogs.delete(requestId);
  }
}

async function showStudioMessageBox(parentOrOptions, maybeOptions) {
  const parent = maybeOptions ? parentOrOptions : mainWindow;
  const options = maybeOptions || parentOrOptions || {};
  const target = parent && !parent.isDestroyed?.() ? parent : mainWindow;
  // A Studio renderer must never answer the prompt that authorizes its own
  // process, filesystem, or T3 capability. Renderer presentation remains an
  // explicit opt-in for non-security notices only; every existing approval
  // call uses this native default.
  if (options.trustedRendererPresentation !== true) {
    const nativeOptions = { ...options };
    delete nativeOptions.approval;
    delete nativeOptions.trustedRendererPresentation;
    return target && !target.isDestroyed()
      ? await dialog.showMessageBox(target, nativeOptions)
      : await dialog.showMessageBox(nativeOptions);
  }
  const buttons = Array.isArray(options.buttons) && options.buttons.length
    ? options.buttons.map((button) => String(button).slice(0, 80))
    : ["OK"];
  const cancelId = Number.isInteger(options.cancelId)
    ? Math.max(0, Math.min(buttons.length - 1, options.cancelId))
    : buttons.length - 1;
  const requestId = `desktop-dialog-${randomUUID()}`;
  const request = {
    requestId,
    type: ["none", "info", "error", "question", "warning"].includes(options.type) ? options.type : "question",
    title: String(options.title || "Confirm action").slice(0, 160),
    message: String(options.message || "Review this action before continuing.").slice(0, 500),
    detail: String(options.detail || "").slice(0, 8_000),
    buttons,
    defaultId: Number.isInteger(options.defaultId)
      ? Math.max(0, Math.min(buttons.length - 1, options.defaultId))
      : 0,
    cancelId,
    approval: options.approval && typeof options.approval === "object" ? {
      action: String(options.approval.action || "").slice(0, 200),
      description: String(options.approval.description || "").slice(0, 800),
      fields: Array.isArray(options.approval.fields)
        ? options.approval.fields.slice(0, 12).map(([label, value]) => [String(label || "").slice(0, 80), String(value || "").slice(0, 320)])
        : [],
      risk: String(options.approval.risk || "").slice(0, 400),
      scope: String(options.approval.scope || "").slice(0, 400),
      technicalDetails: String(options.approval.technicalDetails || "").slice(0, 1_800),
    } : null,
  };
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (!pendingStudioDialogs.has(requestId)) return;
      pendingStudioDialogs.delete(requestId);
      resolve({ response: cancelId, checkboxChecked: false });
    }, 10 * 60 * 1000);
    pendingStudioDialogs.set(requestId, { resolve, timer, cancelId, request });
    target.webContents.send("my-mate:dialog:request", request);
  });
}

function workspaceStatePath() {
  return path.join(app.getPath("userData"), "workspace-grant.json");
}

function workspaceProjectsStatePath() {
  return path.join(app.getPath("userData"), "workspace-projects.json");
}

function desktopIdentityPath() {
  return path.join(app.getPath("userData"), "desktop-identity.json");
}

function desktopNotificationStatePath() {
  return path.join(app.getPath("userData"), "desktop-notifications.json");
}

// The browser mode preference decides which browser a Task gets when the model
// calls browser_navigate without an explicit mode. It is a user setting, not a
// capability: the model can still ask for another mode explicitly.
const BROWSER_MODES = new Set(["isolated", "chrome", "edge"]);
let browserDefaultMode = "isolated";

// Refusals the user caused or must act on. Everything else is a transport
// failure the model needs to see but the user does not need a banner for.
const USER_VISIBLE_BROWSER_FAILURES = new Set([
  "browser_action_denied",
  "browser_paused_for_user",
  "browser_session_limit",
  "browser_tab_limit",
  "browser_url_blocked",
  "browser_url_private",
  "browser_fake_ip_requires_safe_transport",
  "browser_not_installed",
  "browser_launch_timeout",
]);

function browserSettingsPath() {
  return path.join(app.getPath("userData"), "browser-settings.json");
}

async function restoreBrowserSettings() {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(browserSettingsPath(), "utf8"));
    if (BROWSER_MODES.has(parsed?.default_mode)) browserDefaultMode = parsed.default_mode;
  } catch {
    // First run, or a damaged file: the isolated default is the safe choice.
  }
  return browserDefaultMode;
}

async function setBrowserDefaultMode(mode) {
  const value = typeof mode === "string" ? mode.trim() : "";
  if (!BROWSER_MODES.has(value)) {
    const error = new Error("Choose isolated, chrome, or edge as the default browser mode.");
    error.code = "browser_mode_invalid";
    throw error;
  }
  browserDefaultMode = value;
  await fs.promises.mkdir(path.dirname(browserSettingsPath()), { recursive: true });
  await fs.promises.writeFile(browserSettingsPath(), `${JSON.stringify({ default_mode: value }, null, 2)}\n`, "utf8");
  return { default_mode: browserDefaultMode, modes: [...BROWSER_MODES] };
}

function sendBrowserEvent(payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("my-mate:browser:event", payload);
}

// Studio renders live browser state from this push instead of polling, so a
// takeover the user starts (or a session the Task opens) appears immediately.
function notifyBrowserSessions(taskId, extra = {}) {
  const owner = typeof taskId === "string" ? taskId.trim() : "";
  if (!owner) return;
  for (const browser of browserCapabilityHost?.sessions.values() || []) {
    if (browser.ownerSessionId !== owner || browser.sharedPreview) continue;
    browserCapabilityHost.workspaceData?.remember(owner, browser.id, { kind: "browser", mode: browser.mode, tabs: browser.tabs.map(tab => ({ url: tab.webContents?.getURL?.() || tab.url })), active_index: browser.tabs.findIndex(tab => tab.id === browser.activeTabId), zoom: browser.webContents?.getZoomFactor?.() || 1 });
  }
  sendBrowserEvent({
    type: "sessions",
    task_id: owner,
    sessions: browserCapabilityHost?.listSessions(owner) || [],
    default_mode: browserDefaultMode,
    ...extra,
  });
}

function openNotificationInbox(item) {
  revealMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const navigationTarget = item?.navigation_target && typeof item.navigation_target === "object"
    ? item.navigation_target
    : {};
  const nav = ["orchestrator", "scheduled", "inbox"].includes(navigationTarget.nav)
    ? navigationTarget.nav
    : "inbox";
  const sessionId = typeof navigationTarget.session_id === "string" && navigationTarget.session_id
    ? navigationTarget.session_id
    : typeof item?.session_id === "string" && item.session_id
      ? item.session_id
      : "";
  const target = new URL(STUDIO_URL);
  target.searchParams.set("nav", nav);
  const workspaceId = navigationTarget.workspace_id || item?.workspace_id;
  if (workspaceId) target.searchParams.set("workspace", workspaceId);
  if (sessionId) target.searchParams.set("session", sessionId);
  void mainWindow.loadURL(target.toString());
}

async function restoreDesktopIdentity() {
  if (desktopInstanceId && desktopBridgeToken) return;
  try {
    const parsed = JSON.parse(await fs.promises.readFile(desktopIdentityPath(), "utf8"));
    desktopInstanceId = typeof parsed.desktopInstanceId === "string" && parsed.desktopInstanceId
      ? parsed.desktopInstanceId
      : randomUUID();
    desktopBridgeToken = typeof parsed.desktopBridgeToken === "string" && parsed.desktopBridgeToken
      ? parsed.desktopBridgeToken
      : randomBytes(32).toString("base64url");
  } catch {
    desktopInstanceId ||= randomUUID();
    desktopBridgeToken ||= randomBytes(32).toString("base64url");
  }
  await fs.promises.mkdir(path.dirname(desktopIdentityPath()), { recursive: true });
  await fs.promises.writeFile(
    desktopIdentityPath(),
    JSON.stringify({ desktopInstanceId, desktopBridgeToken }, null, 2),
    { encoding: "utf8", mode: 0o600 },
  );
}

function publicWorkspaceGrant() {
  if (!workspaceGrant) return null;
  return {
    capabilityId: workspaceGrant.capabilityId,
    projectId: workspaceGrant.projectId,
    registeredProjectId: workspaceGrant.registeredProjectId || null,
    name: path.basename(workspaceGrant.rootPath),
    displayName: workspaceGrant.name || path.basename(workspaceGrant.rootPath),
    description: workspaceGrant.description || null,
    outputRelativePath: workspaceGrant.outputRelativePath || "outputs",
    rootPath: workspaceGrant.rootPath,
    readOnly: true,
  };
}

function publicWorkspaceProjects() {
  return workspaceProjects.map((project) => ({
    projectId: project.projectId,
    registeredProjectId: project.registeredProjectId || null,
    name: project.name || path.basename(project.rootPath),
    description: project.description || null,
    outputRelativePath: project.outputRelativePath || "outputs",
    rootPath: project.rootPath,
    active: workspaceGrant?.projectId === project.projectId,
    archived: project.archived === true,
    createdAt: project.createdAt || null,
  }));
}

function activateWorkspaceProject(project) {
  if (workspaceReferenceIndexState?.capabilityId !== project?.capabilityId) {
    workspaceReferenceIndexState?.controller.abort();
    workspaceReferenceIndexState = null;
  }
  workspaceGrant = project || null;
  return publicWorkspaceGrant();
}

function upsertWorkspaceProject(input) {
  const existingIndex = workspaceProjects.findIndex((project) => project.rootPath === input.rootPath);
  const existing = existingIndex >= 0 ? workspaceProjects[existingIndex] : null;
  const project = {
    projectId: existing?.projectId || input.projectId || randomUUID(),
    registeredProjectId: input.registeredProjectId || existing?.registeredProjectId || null,
    capabilityId: input.capabilityId || existing?.capabilityId || randomUUID(),
    rootPath: input.rootPath,
    name: input.name || existing?.name || path.basename(input.rootPath),
    description: input.description ?? existing?.description ?? null,
    outputRelativePath: input.outputRelativePath || existing?.outputRelativePath || "outputs",
    archived: false,
    createdAt: existing?.createdAt || new Date().toISOString(),
  };
  if (existingIndex >= 0) workspaceProjects[existingIndex] = project;
  else workspaceProjects.push(project);
  activateWorkspaceProject(project);
  return project;
}

async function restoreWorkspaceGrant() {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(workspaceProjectsStatePath(), "utf8"));
    const restored = [];
    for (const candidate of Array.isArray(parsed.projects) ? parsed.projects : []) {
      try {
        const rootPath = await canonicalDirectory(candidate.rootPath);
        restored.push({
          projectId: typeof candidate.projectId === "string" && candidate.projectId ? candidate.projectId : randomUUID(),
          registeredProjectId: typeof candidate.registeredProjectId === "string" ? candidate.registeredProjectId : null,
          capabilityId: typeof candidate.capabilityId === "string" && candidate.capabilityId ? candidate.capabilityId : randomUUID(),
          rootPath,
          name: typeof candidate.name === "string" && candidate.name.trim() ? candidate.name.trim() : path.basename(rootPath),
          description: typeof candidate.description === "string" && candidate.description.trim() ? candidate.description.trim() : null,
          outputRelativePath: typeof candidate.outputRelativePath === "string" && candidate.outputRelativePath.trim() ? candidate.outputRelativePath.trim() : "outputs",
          archived: candidate.archived === true,
          createdAt: typeof candidate.createdAt === "string" ? candidate.createdAt : new Date().toISOString(),
        });
      } catch {}
    }
    workspaceProjects = restored;
    workspaceGrant = restored.find((project) => project.projectId === parsed.activeProjectId && !project.archived) ||
      restored.find((project) => !project.archived) || null;
    return;
  } catch {}
  try {
    const parsed = JSON.parse(await fs.promises.readFile(workspaceStatePath(), "utf8"));
    const rootPath = await canonicalDirectory(parsed.rootPath);
    workspaceGrant = {
      projectId: randomUUID(),
      registeredProjectId: null,
      capabilityId:
        typeof parsed.capabilityId === "string" && parsed.capabilityId ? parsed.capabilityId : randomUUID(),
      rootPath,
      name: path.basename(rootPath),
      description: null,
      outputRelativePath: "outputs",
      archived: false,
      createdAt: new Date().toISOString(),
    };
    workspaceProjects = [workspaceGrant];
  } catch {
    workspaceGrant = null;
    workspaceProjects = [];
  }
}

async function persistWorkspaceGrant() {
  const statePath = workspaceStatePath();
  await fs.promises.mkdir(path.dirname(statePath), { recursive: true });
  if (workspaceGrant) {
    await fs.promises.writeFile(statePath, JSON.stringify({
      capabilityId: workspaceGrant.capabilityId,
      rootPath: workspaceGrant.rootPath,
    }, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
  } else {
    await fs.promises.unlink(statePath).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
  await fs.promises.writeFile(workspaceProjectsStatePath(), JSON.stringify({
    activeProjectId: workspaceGrant?.projectId || null,
    projects: workspaceProjects,
  }, null, 2), { encoding: "utf8", mode: 0o600 });
}

function validateProjectDirectoryName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name === "." || name === ".." || /[\\/:*?"<>|\0]/u.test(name)) {
    const error = new Error("Enter a valid folder name without path separators.");
    error.code = "invalid-project-name";
    throw error;
  }
  return name;
}

function assertTrustedSender(event) {
  const senderUrl = event.senderFrame?.url || "";
  let origin = "";
  try { origin = new URL(senderUrl).origin; } catch {}
  if (origin !== STUDIO_ORIGIN) throw new Error("Desktop capability request came from an untrusted origin.");
}

function publicStudioCredentialStatus() {
  return {
    storage: studioCredentialStorage,
    configured: Boolean(studioBearerToken),
  };
}

async function loadStudioBearerCredential() {
  if (!studioCredentialVault) return publicStudioCredentialStatus();
  try {
    const stored = await studioCredentialVault.read();
    studioBearerToken = stored.token || "";
    studioCredentialStorage = stored.storage || "unavailable";
  } catch (error) {
    studioBearerToken = "";
    studioCredentialStorage = "error";
    appendStartupLog("studio-credential-vault-read-failed", error);
  }
  return publicStudioCredentialStatus();
}

async function writeStudioBearerCredential(token) {
  if (!studioCredentialVault) throw new Error("Studio credential vault is unavailable.");
  const stored = await studioCredentialVault.write(token);
  studioBearerToken = stored.token || "";
  studioCredentialStorage = stored.storage || "unavailable";
  return publicStudioCredentialStatus();
}

async function clearStudioBearerCredential() {
  if (!studioCredentialVault) throw new Error("Studio credential vault is unavailable.");
  const stored = await studioCredentialVault.clear();
  studioBearerToken = "";
  studioCredentialStorage = stored.storage || "unavailable";
  return publicStudioCredentialStatus();
}

function requireWorkspace(event, request) {
  assertTrustedSender(event);
  if (!workspaceGrant || request?.capabilityId !== workspaceGrant.capabilityId) {
    const error = new Error("Workspace capability is missing or expired. Select the folder again.");
    error.code = "invalid-capability";
    throw error;
  }
  return workspaceGrant;
}

async function workspaceReferenceSnapshot(grant, { refresh = false } = {}) {
  if (workspaceReferenceIndexState?.capabilityId !== grant.capabilityId) {
    workspaceReferenceIndexState?.controller.abort();
    const controller = new AbortController();
    workspaceReferenceIndexState = {
      capabilityId: grant.capabilityId,
      controller,
      refreshPromise: null,
      promise: createWorkspaceReferenceIndex({
        capabilityId: grant.capabilityId,
        workspaceRoot: grant.rootPath,
        signal: controller.signal,
      }),
    };
  }
  const state = workspaceReferenceIndexState;
  const index = await state.promise;
  if (refresh) {
    if (!state.refreshPromise) {
      state.refreshPromise = index.refresh({ signal: state.controller.signal })
        .finally(() => { state.refreshPromise = null; });
    }
    await state.refreshPromise;
  }
  if (workspaceGrant?.capabilityId !== grant.capabilityId) {
    const error = new Error("Workspace capability changed while file references were indexed.");
    error.code = "invalid-capability";
    throw error;
  }
  return index.snapshot();
}

async function desktopControlPlaneRequest(pathname, options = {}) {
  const response = await fetch(`${DESKTOP_ENDPOINTS.controlPlaneBaseUrl}${pathname}`, {
    ...options,
    headers: {
      authorization: `Bearer ${desktopBridgeToken}`,
      "content-type": "application/json",
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  const body = text.trim() ? JSON.parse(text) : null;
  if (!response.ok) {
    const error = new Error(body?.message || `Desktop workspace request failed (${response.status}).`);
    error.code = body?.code || "desktop-bridge-failed";
    throw error;
  }
  return body;
}

let previewReconcilePromise = null;
async function reconcileDesktopPreviews() {
  if (previewReconcilePromise) return await previewReconcilePromise;
  previewReconcilePromise = performDesktopPreviewReconcile();
  try {
    return await previewReconcilePromise;
  } finally {
    previewReconcilePromise = null;
  }
}

async function performDesktopPreviewReconcile() {
  if (!desktopInstanceId || !desktopRuntimeId) return;
  const result = await desktopControlPlaneRequest("/api/internal/desktop/browser-previews/reconcile", {
    method: "POST",
    body: JSON.stringify({
      desktop_instance_id: desktopInstanceId,
      desktop_runtime_id: desktopRuntimeId,
      live_preview_session_ids: previewSurfaceHost?.livePreviewSessionIds?.() || [],
      browser_sessions: [...(browserCapabilityHost?.sessions.values() || [])].map(browser => ({ ...browserCapabilityHost.sessionSummary(browser), ...(browser.sharedPreview?.getState() || (browser.embedded ? browserCapabilityHost.surfaceState(browser) : {})), paused: browser.paused === true })),
    }),
  });
  if (workspaceGrant?.capabilityId && Array.isArray(result?.close_preview_session_ids)) {
    await previewSurfaceHost?.closePreviewSessions(result.close_preview_session_ids, workspaceGrant.capabilityId);
  }
  if (workspaceGrant?.capabilityId && Array.isArray(result?.pending_previews)) {
    await mountPendingServicePreviews(result.pending_previews);
  }
}

// Claims origin-only Workspace service Previews the Control Plane has registered
// but not yet registered locally. Each pending Preview is matched to the active Workspace
// grant via its capability digest, surfaced through the embedded preview host
// (which registers it locally), then bound to this runtime. Visibility is
// reported separately when Studio actually mounts the surface.
async function mountPendingServicePreviews(pendingPreviews) {
  if (!previewSurfaceHost || !workspaceGrant?.capabilityId) return;
  const capabilityDigest = createHash("sha256").update(workspaceGrant.capabilityId).digest("hex");
  for (const preview of pendingPreviews) {
    const previewSessionId = typeof preview?.preview_session_id === "string" ? preview.preview_session_id.trim() : "";
    const ownerSessionId = typeof preview?.session_id === "string" ? preview.session_id.trim() : "";
    const allowedOrigin = typeof preview?.allowed_origin === "string" ? preview.allowed_origin.trim() : "";
    if (!previewSessionId || !ownerSessionId || !allowedOrigin) continue;
    if (preview.workspace_capability_digest !== capabilityDigest) continue;
    if (previewPersistence.has(previewSessionId)) continue;
    previewPersistence.set(previewSessionId, {
      ownerSessionId,
      workspaceBindingId: typeof preview.workspace_binding_id === "string" ? preview.workspace_binding_id : "",
      workspaceCapabilityId: workspaceGrant.capabilityId,
      stateRevision: Number(preview.state_revision) || 1,
    });
    try {
      const allowedOrigins = Array.isArray(preview.allowed_origins)
        ? preview.allowed_origins.filter((value) => typeof value === "string" && value.trim())
        : [];
      const surface = await previewSurfaceHost.create({
        previewSessionId,
        taskId: ownerSessionId,
        workspaceCapabilityId: workspaceGrant.capabilityId,
        allowedOrigin,
        ...(allowedOrigins.length ? { allowedOrigins } : {}),
        url: allowedOrigin,
      });
      await queuePreviewStateWrite(surface).catch(() => undefined);
    } catch {
      // A single service Preview that cannot be surfaced must not abort the
      // remaining reconcile batch. The Control Plane will re-offer it on the
      // next heartbeat only if it was never claimed.
      previewPersistence.delete(previewSessionId);
    }
  }
}

function queuePreviewStateWrite(state) {
  const previewSessionId = typeof state?.preview_session_id === "string" ? state.preview_session_id : "";
  const persisted = previewPersistence.get(previewSessionId);
  if (!previewSessionId || !persisted) return Promise.resolve(null);
  const previous = previewStateWriteQueues.get(previewSessionId) || Promise.resolve();
  const write = previous.catch(() => undefined).then(async () => {
    const response = await desktopControlPlaneRequest(
      `/api/internal/desktop/sessions/${encodeURIComponent(persisted.ownerSessionId)}/browser-previews/${encodeURIComponent(previewSessionId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          expected_revision: persisted.stateRevision,
          desktop_runtime_id: desktopRuntimeId,
          workspace_binding_id: persisted.workspaceBindingId,
          workspace_capability_id: persisted.workspaceCapabilityId,
          status: state.status,
          mounted: state.mounted === true,
          console_error_count: state.console_errors,
          console_warning_count: state.console_warnings,
          network_failure_count: state.network_failures,
          viewport: state.viewport,
          runtime_state: { ...state, paused: browserCapabilityHost?.sessions.get(previewSessionId)?.paused === true },
        }),
      },
    );
    if (typeof response?.preview?.state_revision === "number") persisted.stateRevision = response.preview.state_revision;
    return response;
  });
  previewStateWriteQueues.set(previewSessionId, write);
  void write.finally(() => {
    if (previewStateWriteQueues.get(previewSessionId) === write) previewStateWriteQueues.delete(previewSessionId);
  }).catch(() => undefined);
  return write;
}

function runBrowserSurfaceOperation(event, request, operation, extra) {
  requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
  const browser = browserCapabilityHost?.sessions.get(request?.previewSessionId);
  if (browser?.embedded) {
    if (operation === "openExternal") {
      browserCapabilityHost.requireSession(request.taskId, request.previewSessionId);
      const url = new URL(browser.tabs.find(tab => tab.id === browser.activeTabId).webContents.getURL());
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Only HTTP and HTTPS browser pages can be opened externally.");
      return shell.openExternal(url.href);
    }
    if (operation === "mount") {
      for (const surface of previewSurfaceHost.surfaces.values()) if (surface.mounted) previewSurfaceHost.unmount({ previewSessionId: surface.previewSessionId, taskId: surface.taskId, workspaceCapabilityId: surface.workspaceCapabilityId });
    }
    return browserCapabilityHost.surfaceOperation(request || {}, operation === "history" ? extra : operation);
  }
  if (operation === "mount") for (const item of browserCapabilityHost?.sessions.values() || []) if (item.embedded && item.mounted) browserCapabilityHost.unmountSurface(item);
  return previewSurfaceHost[operation](request || {}, extra);
}

function queuePreviewClose(preview, closeReason) {
  const persisted = previewPersistence.get(preview.previewSessionId);
  if (!persisted) return Promise.resolve(null);
  const previous = previewStateWriteQueues.get(preview.previewSessionId) || Promise.resolve();
  const close = previous.catch(() => undefined).then(() => desktopControlPlaneRequest(
    `/api/internal/desktop/sessions/${encodeURIComponent(persisted.ownerSessionId)}/browser-previews/${encodeURIComponent(preview.previewSessionId)}/close`,
    { method: "POST", body: JSON.stringify({ close_reason: closeReason || "native_surface_closed" }) },
  )).finally(() => {
    previewPersistence.delete(preview.previewSessionId);
  });
  previewStateWriteQueues.set(preview.previewSessionId, close);
  void close.finally(() => {
    if (previewStateWriteQueues.get(preview.previewSessionId) === close) previewStateWriteQueues.delete(preview.previewSessionId);
  }).catch(() => undefined);
  return close;
}

async function reportDesktopConversationAction(sessionId, actionId, result) {
  return await desktopControlPlaneRequest(
    `/api/internal/desktop/sessions/${encodeURIComponent(sessionId)}/conversation-actions/${encodeURIComponent(actionId)}/result`,
    { method: "POST", body: JSON.stringify(result) },
  );
}

async function executeDesktopCapability(request) {
  const key = `${request?.sessionId || ""}\0${request?.actionId || ""}`;
  const pending = pendingDesktopCapabilities.get(key);
  if (pending) return await pending;
  const execution = performDesktopCapability(request);
  pendingDesktopCapabilities.set(key, execution);
  try {
    return await execution;
  } finally {
    pendingDesktopCapabilities.delete(key);
  }
}

async function performDesktopCapability(request) {
  const sessionId = typeof request?.sessionId === "string" ? request.sessionId.trim() : "";
  const actionId = typeof request?.actionId === "string" ? request.actionId.trim() : "";
  const capabilityId = typeof request?.capabilityId === "string" ? request.capabilityId.trim() : "";
  const executor = request?.executor === "browser" ? "browser" : request?.executor === "desktop" ? "desktop" : "";
  if (!sessionId || !actionId || !capabilityId || !executor) {
    throw new Error("A valid Session, Action, capability, and executor are required.");
  }
  let report;
  let screenshotImage;
  try {
    if (executor === "desktop" && ["desktop_cleanup_scan", "desktop_cleanup_execute"].includes(capabilityId)) {
      const actionPath = `/api/internal/desktop/sessions/${encodeURIComponent(sessionId)}/conversation-actions/${encodeURIComponent(actionId)}`;
      const action = await desktopControlPlaneRequest(actionPath);
      if (action.tool_name !== capabilityId || capabilityId === "desktop_cleanup_execute" && (action.status !== "pending_approval" || action.risk_level !== "T3")) {
        throw Object.assign(new Error("Cleanup must match an active, persisted Desktop action."), { code: "desktop_cleanup_action_invalid" });
      }
      windowsCleanupHost ||= new WindowsCleanupHost({
        planDirectory: path.join(app.getPath("userData"), "cleanup-plans"),
        confirm: async (options) => {
          revealMainWindow();
          const confirmation = await showStudioMessageBox(mainWindow, {
            ...options, type: "warning", buttons: ["Delete inspected files", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
          });
          return confirmation.response === 0;
        },
        assertActive: async (current) => {
          const active = await desktopControlPlaneRequest(`/api/internal/desktop/sessions/${encodeURIComponent(current.sessionId)}/conversation-actions/${encodeURIComponent(current.actionId)}`, { signal: AbortSignal.timeout(5000) });
          if (active.tool_name !== "desktop_cleanup_execute" || active.status !== "pending_approval" || active.arguments.plan_id !== current.arguments.plan_id) {
            throw Object.assign(new Error("Cleanup action changed while awaiting confirmation."), { code: "desktop_cleanup_action_invalid" });
          }
        },
      });
      const result = await windowsCleanupHost.execute({ sessionId, actionId, capabilityId, arguments: action.arguments });
      report = { status: "succeeded", capability_id: capabilityId, result };
      await reportDesktopConversationAction(sessionId, actionId, report);
      return report;
    }
    if (executor !== "browser" || !browserCapabilityHost) {
      const error = new Error(`Desktop executor ${executor || "unknown"} does not host ${capabilityId}.`);
      error.code = "desktop_capability_unsupported";
      throw error;
    }
    let browserOwnerSessionId = sessionId;
    if (request?.arguments?.preview_session_id) {
      const owner = await desktopControlPlaneRequest(
        `/api/internal/desktop/sessions/${encodeURIComponent(sessionId)}/browser-preview-owner`,
      );
      browserOwnerSessionId = typeof owner?.owner_session_id === "string" ? owner.owner_session_id : "";
      if (!browserOwnerSessionId) throw new Error("The Preview owner could not be resolved.");
    }
    const result = await browserCapabilityHost.execute({
      sessionId: browserOwnerSessionId,
      capabilityId,
      riskLevel: request?.riskLevel,
      arguments: request?.arguments,
    });
    if (capabilityId === "browser_screenshot") screenshotImage = browserCapabilityHost.readScreenshotEvidence(browserOwnerSessionId, result);
    report = {
      status: "succeeded",
      capability_id: capabilityId,
      result,
    };
    // Every browser tool can create, close, pause, or retarget a session; push
    // the fresh summary so the Studio strip follows the Task live.
    notifyBrowserSessions(browserOwnerSessionId, { action: capabilityId, active_browser_session_id: result.browser_session_id });
    void reconcileDesktopPreviews().catch(() => undefined);
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "desktop_capability_failed";
    // Only policy refusals are user-relevant; transport failures are already
    // reported to the model and would otherwise spam the conversation.
    if (USER_VISIBLE_BROWSER_FAILURES.has(code)) {
      sendBrowserEvent({
        type: "error",
        task_id: sessionId,
        capability_id: capabilityId,
        code,
        message: error instanceof Error ? error.message : "The browser action was refused.",
      });
    }
    if (executor === "browser" && browserCapabilityHost) notifyBrowserSessions(sessionId);
    report = {
      status: "failed",
      capability_id: capabilityId,
      code,
      result: {
        message: error instanceof Error ? error.message : "Desktop capability failed.",
      },
    };
  }
  await reportDesktopConversationAction(sessionId, actionId, { ...report, ...(screenshotImage ? { screenshot_image: screenshotImage } : {}) });
  return report;
}

async function approveDesktopCapability(request) {
  const sessionId = typeof request?.sessionId === "string" ? request.sessionId.trim() : "";
  const actionId = typeof request?.actionId === "string" ? request.actionId.trim() : "";
  const capabilityId = typeof request?.capabilityId === "string" ? request.capabilityId.trim() : "";
  const riskLevel = request?.riskLevel === "T3" ? "T3" : "T2";
  const executor = request?.executor === "worker" ? "worker" : request?.executor === "mcp" ? "mcp" : "";
  if (!sessionId || !actionId || !capabilityId || !executor) {
    throw new Error("A valid capability approval request is required.");
  }
  const explicitDecision = request?.decision === "reject" ? "reject" : "review";
  const approval = createCapabilityApprovalPresentation({
    capabilityId,
    riskLevel,
    arguments: request?.arguments,
  });
  if (explicitDecision === "reject") {
    const confirmation = await showStudioMessageBox(mainWindow, {
      type: "warning",
      title: `Reject ${executor} action`,
      message: `Reject ${capabilityId}?`,
      detail: "The paused task will receive this decision and stop the pending action. Completed work is preserved.",
      buttons: ["Reject action", "Keep waiting"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (confirmation.response !== 0) return { status: "pending", capability_id: capabilityId };
    const report = {
      status: "failed",
      capability_id: capabilityId,
      code: `${executor}_action_denied`,
      result: { message: `The user rejected ${capabilityId}.` },
    };
    await reportDesktopConversationAction(sessionId, actionId, report);
    return report;
  }
  const confirmation = await showStudioMessageBox(mainWindow, {
    type: riskLevel === "T3" ? "error" : "warning",
    title: riskLevel === "T3" ? `Approve destructive ${executor} action` : `Approve ${executor} action`,
    message: approval.description,
    approval,
    buttons: [riskLevel === "T3" ? "Approve destructive action" : "Approve action", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  const approved = confirmation.response === 0;
  const report = approved
    ? {
        status: "approved",
        capability_id: capabilityId,
        result: { approved: true },
      }
    : {
        status: "failed",
        capability_id: capabilityId,
        code: `${executor}_action_denied`,
        result: { message: `The user denied ${capabilityId}.` },
      };
  await reportDesktopConversationAction(sessionId, actionId, report);
  return report;
}

async function configureMcpServer(request) {
  const operation = ["upsert", "test", "enable"].includes(request?.operation) ? request.operation : "";
  const serverId = typeof request?.serverId === "string" ? request.serverId.trim() : "";
  const workspaceId = typeof request?.workspaceId === "string" && request.workspaceId.trim()
    ? request.workspaceId.trim()
    : "default";
  const config = request?.config && typeof request.config === "object" && !Array.isArray(request.config)
    ? request.config
    : null;
  if (!operation || (operation !== "upsert" && !serverId)) {
    throw new Error("A valid MCP configuration operation is required.");
  }
  if (operation === "upsert" && config?.transport !== "stdio") {
    throw new Error("Desktop confirmation is reserved for stdio MCP servers.");
  }
  const command = typeof config?.command === "string" ? config.command : "";
  const args = Array.isArray(config?.args) ? config.args.map(String).slice(0, 32) : [];
  const secretNames = config?.secrets && typeof config.secrets === "object" && !Array.isArray(config.secrets)
    ? Object.keys(config.secrets).slice(0, 32)
    : [];
  const target = operation === "upsert" ? config?.server_id || config?.name || "new stdio MCP server" : serverId;
  const detail = operation === "upsert"
    ? `Executable: ${command}\nArguments: ${args.join(" ") || "(none)"}\nSecrets: ${secretNames.join(", ") || "(none)"}\n\nThe process runs with your user account. Enabling it authorizes its current discovered tools in this workspace until revoked or their identity changes.`
    : `Server: ${target}\n\nThis will ${operation === "enable" ? "enable the process and authorize its current tools in this workspace until revoked or their identity changes" : "start and test the process without granting tool access"}.`;
  const confirmation = await showStudioMessageBox(mainWindow, {
    type: "warning",
    title: "Allow local MCP process",
    message: `${operation === "upsert" ? "Save and start" : operation === "enable" ? "Enable" : "Test"} ${target}?`,
    detail,
    buttons: [operation === "test" ? "Allow test" : "Allow configuration", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (confirmation.response !== 0) {
    const error = new Error("The local MCP operation was cancelled.");
    error.code = "mcp_configuration_denied";
    throw error;
  }
  if (operation === "upsert") {
    return await desktopControlPlaneRequest("/api/internal/desktop/registry/mcp-servers", {
      method: "POST",
      body: JSON.stringify({ ...config, workspace_id: workspaceId, approve_permission_scopes: config.enabled !== false }),
    });
  }
  return await desktopControlPlaneRequest(
    `/api/internal/desktop/registry/mcp-servers/${encodeURIComponent(serverId)}/${operation}`,
    { method: "POST", body: JSON.stringify({ workspace_id: workspaceId, approve_permission_scopes: operation === "enable" }) },
  );
}

async function findInstalledApplications(applicationName) {
  if (process.platform !== "win32") return [];
  const script = [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$OutputEncoding = [Console]::OutputEncoding",
    "$needle = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($env:MY_MATE_APPLICATION_QUERY_B64))",
    "@(Get-StartApps | Where-Object { $_.Name -like ('*' + $needle + '*') } | Select-Object -First 12 Name,AppID) | ConvertTo-Json -Compress",
  ].join("; ");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
      maxBuffer: 256 * 1024,
      env: {
        ...process.env,
        MY_MATE_APPLICATION_QUERY_B64: Buffer.from(applicationName, "utf16le").toString("base64"),
      },
    },
  );
  const text = stdout.trim();
  const parsed = text ? JSON.parse(text) : [];
  const items = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  return items.filter((item) => item && typeof item.Name === "string" && typeof item.AppID === "string");
}

async function openDesktopApplication(request) {
  const sessionId = typeof request?.sessionId === "string" ? request.sessionId.trim() : "";
  const actionId = typeof request?.actionId === "string" ? request.actionId.trim() : "";
  const requestedName = typeof request?.applicationName === "string" ? request.applicationName.trim() : "";
  if (!sessionId || !actionId || !requestedName || requestedName.length > 120) {
    throw new Error("A valid Session, Action, and application name are required.");
  }
  let result;
  try {
    const selection = selectInstalledApplication(
      await findInstalledApplications(requestedName),
      requestedName,
    );
    if (!selection.ok) {
      result = {
        status: "failed",
        code: selection.code,
        application_name: requestedName,
        message: selection.message,
      };
    } else {
      const selected = selection.item;
      const confirmation = await showStudioMessageBox(mainWindow, {
        type: "question",
        title: "Open Desktop application",
        message: `Allow My Mate to open ${selected.Name}?`,
        detail: `Registered executable: ${applicationExecutableLabel(selected)}. No command line supplied by the model will be executed.`,
        buttons: ["Open application", "Cancel"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (confirmation.response !== 0) {
        result = {
          status: "failed",
          code: "desktop_application_denied",
          application_name: selected.Name,
          message: `Opening ${selected.Name} was cancelled by the user.`,
        };
      } else {
        await execFileAsync("explorer.exe", [`shell:AppsFolder\\${selected.AppID}`], {
          timeout: 10_000,
          windowsHide: true,
        });
        result = {
          status: "succeeded",
          application_name: selected.Name,
          message: `${selected.Name} was opened after Desktop confirmation.`,
        };
      }
    }
  } catch {
    result = {
      status: "failed",
      code: "desktop_application_open_failed",
      application_name: requestedName,
      message: `${requestedName} could not be opened by My Mate Desktop.`,
    };
  }
  await reportDesktopConversationAction(sessionId, actionId, result);
  return result;
}

function launchDetached(command, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    let settled = false;
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

async function launchWorkspaceEditor(command, targetPath) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Start-Process -FilePath $env:MY_MATE_EDITOR_COMMAND -ArgumentList @($env:MY_MATE_EDITOR_TARGET)",
  ].join("; ");
  await execFileAsync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
      env: {
        ...process.env,
        MY_MATE_EDITOR_COMMAND: command,
        MY_MATE_EDITOR_TARGET: targetPath,
      },
    },
  );
}

async function openWorkspaceExternal(event, request) {
  const grant = requireWorkspace(event, request);
  const target = ["editor", "explorer", "terminal", "open-with"].includes(request?.target) ? request.target : "explorer";
  const editorId = ["vscode", "idea", "notepad", "default"].includes(request?.editorId) ? request.editorId : "default";
  const relativePath = typeof request?.relativePath === "string" ? request.relativePath : "";
  const targetPath = await resolveWithinRoot(grant.rootPath, relativePath, { purpose: "Open Workspace path" });
  const directoryPath = fs.statSync(targetPath).isDirectory() ? targetPath : path.dirname(targetPath);

  if (process.platform !== "win32") {
    const error = new Error("Opening local Workspace applications is currently supported on Windows Desktop only.");
    error.code = "workspace_external_unsupported_platform";
    throw error;
  }

  if (target === "explorer") {
    await launchDetached("explorer.exe", [targetPath]);
    return { ok: true, target, path: targetPath };
  }
  if (target === "terminal") {
    try {
      await launchDetached("wt.exe", ["-d", directoryPath]);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const escaped = directoryPath.replace(/'/g, "''");
      await launchDetached("powershell.exe", ["-NoLogo", "-NoExit", "-Command", `Set-Location -LiteralPath '${escaped}'`]);
    }
    return { ok: true, target, path: directoryPath };
  }
  if (target === "open-with") {
    if (!fs.statSync(targetPath).isFile()) {
      const error = new Error("Windows application selection requires a file.");
      error.code = "workspace_open_with_requires_file";
      throw error;
    }
    await launchDetached("rundll32.exe", ["shell32.dll,OpenAs_RunDLL", targetPath]);
    return { ok: true, target, path: targetPath };
  }

  if (editorId === "default") {
    const shellError = await shell.openPath(targetPath);
    if (shellError) {
      const error = new Error(shellError);
      error.code = "workspace_editor_open_failed";
      throw error;
    }
    return { ok: true, target, editorId, path: targetPath };
  }
  const commands = editorId === "vscode"
    ? ["code"]
    : editorId === "idea"
      ? ["idea64.exe", "idea"]
      : ["notepad.exe"];
  let lastError = null;
  for (const command of commands) {
    try {
      await launchWorkspaceEditor(command, targetPath);
      return { ok: true, target, editorId, path: targetPath };
    } catch (error) {
      lastError = error;
    }
  }
  const error = new Error(`${editorId} is not installed or is not available on PATH.`);
  error.code = "workspace_editor_not_found";
  error.cause = lastError;
  throw error;
}

async function registerWorkspaceProject(project, options = {}) {
  if (!project || project.archived || (project.registeredProjectId && options.refresh !== true)) return project;
  const workspaceId = typeof options.workspaceId === "string" && options.workspaceId.trim()
    ? options.workspaceId.trim()
    : "default";
  const response = await desktopControlPlaneRequest("/api/internal/desktop/projects", {
    method: "POST",
    body: JSON.stringify({
      workspace_id: workspaceId,
      desktop_instance_id: desktopInstanceId,
      capability_id: project.capabilityId,
      root_path: project.rootPath,
      name: project.name || path.basename(project.rootPath),
      description: project.description || null,
      default_output_relative_path: project.outputRelativePath || "outputs",
    }),
  });
  if (response?.project?.project_id) {
    project.registeredProjectId = response.project.project_id;
  }
  return project;
}

async function reconcileWorkspaceProjects() {
  let changed = false;
  for (const project of workspaceProjects) {
    if (project.archived) continue;
    const previousProjectId = project.registeredProjectId;
    try {
      await registerWorkspaceProject(project, { refresh: true });
      changed = changed || project.registeredProjectId !== previousProjectId;
    } catch {}
  }
  if (changed) await persistWorkspaceGrant();
}

async function bindSessionToWorkspaceProject(project, sessionId, options = {}) {
  const access = options.access === "sandbox-write" ? "sandbox-write" : "snapshot-read";
  const scope = options.scope === "run" || options.scope === "persistent" ? options.scope : "session";
  const requestBinding = (includeProjectId) => desktopControlPlaneRequest(
    "/api/internal/desktop/workspace-bindings",
    {
      method: "POST",
      body: JSON.stringify({
        session_id: sessionId,
        desktop_instance_id: desktopInstanceId,
        capability_id: project.capabilityId,
        root_path: project.rootPath,
        display_name: project.name || path.basename(project.rootPath),
        description: project.description || null,
        output_relative_path: project.outputRelativePath || "outputs",
        ...(includeProjectId && project.registeredProjectId
          ? { project_id: project.registeredProjectId }
          : {}),
        access,
        scope,
      }),
    },
  );
  let response;
  try {
    response = await requestBinding(true);
  } catch (error) {
    if (
      !project.registeredProjectId ||
      !["local_project_root_mismatch", "local_project_capability_mismatch"].includes(error?.code)
    ) throw error;
    project.registeredProjectId = null;
    response = await requestBinding(false);
  }
  if (response?.project?.project_id) project.registeredProjectId = response.project.project_id;
  await persistWorkspaceGrant();
  return response;
}

function syncRemoteBackground() {
  if (remoteAccessHost?.status().enabled && remoteAccessHost.store.state.phoneLinkEnabled) desktopPhoneLink?.start();
  else desktopPhoneLink?.stop();
  if (!remoteAccessHost?.status().enabled && lanPhoneLink) {
    const previous = lanPhoneLink;
    lanPhoneLink = null;
    void previous.close();
  }
  if (!remoteAccessHost?.status().enabled && cloudflareTunnel && cloudflareTunnel.status().state !== "stopped") {
    void cloudflareTunnel.stop().catch(() => undefined);
  }
  if (remoteAccessHost?.status().enabled && !remoteTray) {
    remoteTray = createRemoteBackground({ app, Tray, Menu, nativeImage, reveal: revealMainWindow,
      disable: async () => {
        try { await remoteAccessHost.configure({ enabled: false, publicOrigin: remoteAccessHost.status().publicOrigin }); syncRemoteBackground(); }
        catch (error) { appendStartupLog("phone-access-disable-failed", error); }
      } });
  } else if (!remoteAccessHost?.status().enabled && remoteTray) {
    remoteTray.destroy(); remoteTray = null; revealMainWindow();
  }
}

async function confirmPhonePairing(name) {
  if (!mainWindow || mainWindow.isDestroyed() || quitting) return false;
  revealMainWindow();
  const result = await dialog.showMessageBox(mainWindow, { type: "question", title: "连接手机",
    message: `允许「${name}」访问这台电脑的 My Mate 会话吗？`,
    detail: "仅在你刚用手机扫描本机的二维码时确认。你可以随时撤销这台设备。",
    buttons: ["拒绝", "允许连接"], defaultId: 0, cancelId: 0 });
  return result.response === 1;
}

async function preparePhoneLink() {
  const url = process.env.MY_MATE_PHONE_SIGNAL_URL;
  const enrollmentKey = phoneLinkEnrollmentKey;
  let origin = "";
  if (url && enrollmentKey?.length >= 32) {
    try { origin = signalingOrigin(url, !app.isPackaged && process.env.MY_MATE_PHONE_LOCAL_TEST === "1"); }
    catch (error) { appendStartupLog("phone-relay-configuration-invalid", error); }
  }
  if (!safeStorage.isEncryptionAvailable()) throw new Error("Phone link requires system credential storage.");
  const identity = loadIdentity(path.join(app.getPath("userData"), "phone-link-identity.bin"),
    value => safeStorage.encryptString(value), value => safeStorage.decryptString(value));
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
    backgroundThrottling: false, partition: "my-mate-phone-link", preload: path.join(__dirname, "phone-link-preload.cjs") } });
  phoneLinkWindow = window;
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.on("render-process-gone", () => { desktopPhoneLink?.stop(); desktopPhoneLink = null; });
  try { await window.loadFile(path.join(__dirname, "phone-link.html")); }
  catch (error) { window.destroy(); phoneLinkWindow = null; throw error; }
  desktopPhoneLink = new DesktopPhoneLink({ remote: remoteAccessHost, identity, origin, enrollmentKey,
    emit: message => { if (!window.isDestroyed()) window.webContents.send("my-mate:phone-link:out", message); },
    confirm: confirmPhonePairing,
  });
}

async function openLanPhoneLink(address) {
  if (!desktopPhoneLink) throw new Error("The phone connection service is unavailable.");
  if (lanPhoneLink?.address === address) return lanPhoneLink;
  const next = await startLanPhoneLink({ address, link: desktopPhoneLink,
    certificateFile: path.join(app.getPath("userData"), "phone-lan-certificates.bin"),
    encrypt: value => safeStorage.encryptString(value), decrypt: value => safeStorage.decryptString(value) });
  await lanPhoneLink?.close();
  lanPhoneLink = next;
  return next;
}

async function restoreLanPhoneLink() {
  const address = remoteAccessHost.store.state.phoneLinkLanAddress;
  if (desktopPhoneLink && phoneLanAddresses().some(item => item.address === address)) await openLanPhoneLink(address);
}

function phoneAccessStatus() {
  return { ...remoteAccessHost.status(), phoneLinkAvailable: Boolean(desktopPhoneLink?.origin),
    lanAddresses: desktopPhoneLink ? phoneLanAddresses() : [], lanAddress: remoteAccessHost.store.state.phoneLinkLanAddress || "",
    lanPort: LAN_PHONE_PORT, startupAvailable: app.isPackaged, openAtLogin: app.isPackaged && app.getLoginItemSettings().openAtLogin,
    tunnel: cloudflareTunnel ? cloudflareTunnel.status() : null };
}

function phonePairingQr(invite, mode) {
  const qr = require("qrcode-generator")(0, "M");
  qr.addData(invite.text);
  qr.make();
  return { ...phoneAccessStatus(), qr: qr.createDataURL(4, 16), expiresAt: invite.expiresAt, qrMode: mode };
}

function registerIpcHandlers() {
  ipcMain.on("my-mate:phone-link:in", (event, message) => {
    const contents = phoneLinkWindow?.webContents;
    if (!desktopPhoneLink || !contents || event.sender !== contents || event.senderFrame !== contents.mainFrame || !message) return;
    if (message.type === "answer") desktopPhoneLink.answer(message.attempt, message.sdp);
    if (message.type === "close") desktopPhoneLink.closePeer(message.attempt);
    if (message.type === "frame") void desktopPhoneLink.frame(message.attempt, message.frame).catch(() => desktopPhoneLink?.closePeer(message.attempt));
  });
  ipcMain.handle("my-mate:remote:control", async (event, request) => {
    assertTrustedSender(event);
    if (!remoteAccessHost) throw new Error("Phone access is unavailable. Check the Desktop startup log.");
    if (request?.action === "configure") {
      await remoteAccessHost.configure({ enabled: request.enabled, publicOrigin: request.publicOrigin });
      syncRemoteBackground();
      if (remoteAccessHost.status().enabled) await restoreLanPhoneLink();
    } else if (request?.action === "qr-https") {
      return phonePairingQr(await remoteAccessHost.issueHttpsPairing(), "https");
    } else if (request?.action === "qr" || request?.action === "qr-lan") {
      const link = desktopPhoneLink;
      const local = request.action === "qr-lan";
      if (!link || (!local && !link.origin)) throw new Error("This Desktop installation does not have the requested phone connection service.");
      const lan = local ? await openLanPhoneLink(request.address) : null;
      if (!remoteAccessHost.status().enabled) await remoteAccessHost.configure({ enabled: true, publicOrigin: remoteAccessHost.status().publicOrigin });
      remoteAccessHost.store.state.phoneLinkEnabled = true;
      if (lan) remoteAccessHost.store.state.phoneLinkLanAddress = lan.address;
      remoteAccessHost.store.save();
      syncRemoteBackground();
      if (!local) {
        const deadline = Date.now() + 8000;
        while (!link.ready && link.enabled && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 200));
      }
      return phonePairingQr(link.issue(lan), local ? "lan" : "relay");
    } else if (request?.action === "tunnel-start-quick") {
      if (!cloudflareTunnel) throw new Error("Cloudflare tunnel manager is unavailable.");
      if (!remoteAccessHost.status().enabled) {
        await remoteAccessHost.configure({ enabled: true, publicOrigin: remoteAccessHost.status().publicOrigin });
      }
      const localUrl = remoteAccessHost.status().localUrl;
      const tunnelStatus = await cloudflareTunnel.startQuick(localUrl);
      await remoteAccessHost.configure({ enabled: true, publicOrigin: tunnelStatus.publicOrigin });
      syncRemoteBackground();
      try {
        return phonePairingQr(await remoteAccessHost.issueHttpsPairing(), "https");
      } catch {
        return phoneAccessStatus();
      }
    } else if (request?.action === "tunnel-start-named") {
      if (!cloudflareTunnel) throw new Error("Cloudflare tunnel manager is unavailable.");
      if (!remoteAccessHost.status().enabled || remoteAccessHost.status().publicOrigin !== String(request.publicOrigin || "").trim()) {
        await remoteAccessHost.configure({ enabled: true, publicOrigin: request.publicOrigin });
      }
      const current = remoteAccessHost.status();
      await cloudflareTunnel.startNamed({
        localUrl: current.localUrl,
        token: request.token,
        publicOrigin: current.publicOrigin,
      });
      syncRemoteBackground();
    } else if (request?.action === "tunnel-stop") {
      if (cloudflareTunnel) await cloudflareTunnel.stop();
    } else if (request?.action === "tunnel-status") {
      return phoneAccessStatus();
    } else if (request?.action === "pair") return { ...phoneAccessStatus(), ...remoteAccessHost.issuePairing() };
    else if (request?.action === "revoke") remoteAccessHost.revoke(String(request.deviceId || ""));
    else if (request?.action === "startup") {
      if (!app.isPackaged || typeof request.enabled !== "boolean") throw new Error("Start at login is available in the installed Desktop app.");
      app.setLoginItemSettings({ openAtLogin: request.enabled });
    } else if (request?.action !== "status") throw new Error("Unknown phone access action.");
    return phoneAccessStatus();
  });
  ipcMain.handle("my-mate:dialog:respond", (event, response) => {
    assertTrustedSender(event);
    const requestId = typeof response?.requestId === "string" ? response.requestId : "";
    const pending = pendingStudioDialogs.get(requestId);
    if (!pending) return { accepted: false };
    const selected = Number.isInteger(response?.response) ? response.response : pending.cancelId;
    clearTimeout(pending.timer);
    pendingStudioDialogs.delete(requestId);
    pending.resolve({ response: selected, checkboxChecked: false });
    return { accepted: true };
  });
  ipcMain.handle("my-mate:host:info", (event) => {
    assertTrustedSender(event);
    return { platform: process.platform, desktop: true, version: app.getVersion(), workspaceMode: "read-only" };
  });
  let localAgentDiscovery = null;
  ipcMain.handle("my-mate:local-agents:discover", (event) => {
    assertTrustedSender(event);
    localAgentDiscovery ||= discoverLocalAgents().finally(() => { localAgentDiscovery = null; });
    return localAgentDiscovery;
  });
  ipcMain.handle("my-mate:credentials:get-studio-bearer-status", async (event) => {
    assertTrustedSender(event);
    return publicStudioCredentialStatus();
  });
  ipcMain.handle("my-mate:credentials:set-studio-bearer", async (event, token) => {
    assertTrustedSender(event);
    if (typeof token !== "string") throw new Error("Studio bearer token must be a string.");
    return await writeStudioBearerCredential(token);
  });
  ipcMain.handle("my-mate:credentials:clear-studio-bearer", async (event) => {
    assertTrustedSender(event);
    return await clearStudioBearerCredential();
  });
  ipcMain.handle("my-mate:services:status", (event) => {
    assertTrustedSender(event);
    return supervisor?.snapshot() || [];
  });
  ipcMain.handle("my-mate:services:restart", async (event) => {
    assertTrustedSender(event);
    return await supervisor?.restartAll() || [];
  });
  ipcMain.handle("my-mate:services:logs", (event, request) => {
    assertTrustedSender(event);
    return supervisor?.readLogs(String(request?.id || ""), Number(request?.lines || 200)) || { lines: [] };
  });
  ipcMain.handle("my-mate:runtime:status", async (event) => {
    assertTrustedSender(event);
    return await runtimeProvisioner?.inspect() || null;
  });
  ipcMain.handle("my-mate:runtime:provision", async (event) => {
    assertTrustedSender(event);
    const confirmation = await showStudioMessageBox(mainWindow, {
      type: "question",
      title: "Prepare sandbox workers",
      message: "Import or build the pinned Runtime and Artifact Worker images?",
      detail: "This can download Docker base images and may take several minutes. Existing images are reused.",
      buttons: ["Prepare workers", "Cancel"],
      defaultId: 0,
      cancelId: 1,
    });
    if (confirmation.response !== 0) return await runtimeProvisioner?.inspect() || null;
    return await runtimeProvisioner?.provision() || null;
  });
  ipcMain.handle("my-mate:application:open", async (event, request) => {
    assertTrustedSender(event);
    return await openDesktopApplication(request);
  });
  ipcMain.handle("my-mate:capability:execute", async (event, request) => {
    assertTrustedSender(event);
    return await executeDesktopCapability(request);
  });
  ipcMain.handle("my-mate:capability:focus-pending", (event, request) => {
    assertTrustedSender(event);
    const key = `${String(request?.sessionId || "")}\0${String(request?.actionId || "")}`;
    if (!pendingDesktopCapabilities.has(key)) return { pending: false };
    return { pending: revealMainWindow() };
  });
  ipcMain.handle("my-mate:capability:approve", async (event, request) => {
    assertTrustedSender(event);
    return await approveDesktopCapability(request);
  });
  ipcMain.handle("my-mate:mcp:control", async (event, request) => {
    assertTrustedSender(event);
    const action = request?.action;
    if (!["status", "pause", "resume"].includes(action)) throw new Error("Invalid Desktop controller action.");
    return await desktopControlPlaneRequest("/api/internal/desktop/control", { method: "POST", body: JSON.stringify({ action }) });
  });
  ipcMain.handle("my-mate:mcp:configure", async (event, request) => {
    assertTrustedSender(event);
    return await configureMcpServer(request);
  });
  ipcMain.handle("my-mate:plugins:manage", async (event, request) => {
    assertTrustedSender(event);
    const action = request?.action;
    if (!["list", "install", "enable", "disable", "rollback"].includes(action)) throw new Error("Invalid plugin operation.");
    const call = (body) => desktopControlPlaneRequest("/api/internal/desktop/plugins", {
      method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
    if (action === "list") return await call({ action });
    const id = request?.pluginId;
    if ((id || action !== "install") && (typeof id !== "string" || !/^[a-z][a-z0-9._-]{0,99}$/u.test(id))) {
      throw new Error("Invalid plugin id.");
    }
    const { items } = await call({ action: "list" });
    const plugin = items.find((item) => item.plugin_id === id);
    if (id && !plugin) throw new Error("Plugin not found.");
    if (plugin && plugin.current_digest !== (request?.currentDigest ?? undefined)) {
      throw new Error("The plugin package changed. Refresh and review it before continuing.");
    }
    const input = { action, plugin_id: id, expected_current_digest: plugin?.current_digest };
    if (action === "install") {
      if (plugin && plugin.source !== "data") throw new Error("Only previously imported plugins can be updated here.");
      const selection = await dialog.showOpenDialog(mainWindow, {
        title: plugin ? `Select new package for ${plugin.name}` : "Select plugin package folder",
        properties: ["openDirectory"],
      });
      if (selection.canceled) return { cancelled: true };
      input.source_path = selection.filePaths[0];
    } else if (action === "enable") {
      if (plugin.source === "custom") throw new Error("Plugins from custom directories are managed by the host configuration.");
      const workspaceId = request?.workspaceId;
      if (typeof workspaceId !== "string" || !workspaceId.trim() || workspaceId.length > 160) throw new Error("Select a workspace first.");
      const scopes = [...new Set(plugin.capabilities.flatMap((capability) => capability.permission_scopes || []))];
      const decision = await dialog.showMessageBox(mainWindow, {
        type: "warning", message: `Enable and authorize ${plugin.name} v${plugin.version}?`,
        detail: `Plugin: ${plugin.plugin_id}\nWorkspace: ${workspaceId}\nPermissions: ${scopes.join(", ") || "(none)"}${plugin.source === "data" ? "\nEnable only code from a publisher you trust." : ""}`,
        buttons: ["Enable and authorize", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
      });
      if (decision.response !== 0) return { cancelled: true };
      input.workspace_id = workspaceId;
    } else if (action === "rollback") {
      const version = plugin.versions?.find((item) => item.digest === request?.digest);
      if (!version) throw new Error("Plugin version not found.");
      const decision = await dialog.showMessageBox(mainWindow, {
        type: "question", message: `Restore ${plugin.name} v${version.version}?`,
        detail: "The restored plugin will stay disabled until you authorize it.",
        buttons: ["Restore", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
      });
      if (decision.response !== 0) return { cancelled: true };
      input.digest = version.digest;
    }
    return await call(input);
  });
  ipcMain.handle("my-mate:workspace:get", (event) => {
    assertTrustedSender(event);
    return publicWorkspaceGrant();
  });
  ipcMain.handle("my-mate:workspace:projects", async (event, request) => {
    assertTrustedSender(event);
    const workspaceId = typeof request?.workspaceId === "string" && request.workspaceId.trim()
      ? request.workspaceId.trim()
      : "default";
    let changed = false;
    for (const project of workspaceProjects) {
      if (project.archived || project.registeredProjectId) continue;
      try {
        await registerWorkspaceProject(project, { workspaceId });
        changed = changed || !!project.registeredProjectId;
      } catch {}
    }
    if (changed) await persistWorkspaceGrant();
    return { items: publicWorkspaceProjects(), activeProjectId: workspaceGrant?.projectId || null };
  });
  ipcMain.handle("my-mate:workspace:choose", async (event) => {
    assertTrustedSender(event);
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Choose a My Mate workspace",
      defaultPath: workspaceGrant?.rootPath || repoRoot,
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || !result.filePaths[0]) return publicWorkspaceGrant();
    const rootPath = await canonicalDirectory(result.filePaths[0]);
    const project = upsertWorkspaceProject({ capabilityId: randomUUID(), rootPath });
    await persistWorkspaceGrant();
    try {
      await registerWorkspaceProject(project);
      await persistWorkspaceGrant();
    } catch {}
    return publicWorkspaceGrant();
  });
  ipcMain.handle("my-mate:workspace:create", async (event, request) => {
    assertTrustedSender(event);
    const name = validateProjectDirectoryName(request?.name);
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Choose where to create the My Mate project",
      defaultPath: workspaceGrant?.rootPath ? path.dirname(workspaceGrant.rootPath) : repoRoot,
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || !result.filePaths[0]) return publicWorkspaceGrant();
    const parent = await canonicalDirectory(result.filePaths[0]);
    const rootPath = path.resolve(parent, name);
    const relation = path.relative(parent, rootPath);
    if (!relation || relation.startsWith("..") || path.isAbsolute(relation)) {
      throw new Error("Project directory escapes the selected parent.");
    }
    if (fs.existsSync(rootPath)) throw new Error("A folder with this name already exists.");
    await fs.promises.mkdir(rootPath, { recursive: false });
    const project = upsertWorkspaceProject({
      capabilityId: randomUUID(),
      rootPath: await canonicalDirectory(rootPath),
      name,
      description: typeof request?.description === "string" ? request.description.trim() : null,
      outputRelativePath: typeof request?.outputRelativePath === "string" && request.outputRelativePath.trim()
        ? request.outputRelativePath.trim()
        : "outputs",
    });
    await persistWorkspaceGrant();
    try {
      await registerWorkspaceProject(project);
      await persistWorkspaceGrant();
    } catch {}
    return publicWorkspaceGrant();
  });
  ipcMain.handle("my-mate:workspace:select", async (event, request) => {
    assertTrustedSender(event);
    const projectId = typeof request?.projectId === "string" ? request.projectId : "";
    const registeredProjectId = typeof request?.registeredProjectId === "string" ? request.registeredProjectId : "";
    const project = workspaceProjects.find((item) =>
      !item.archived && (item.projectId === projectId || (registeredProjectId && item.registeredProjectId === registeredProjectId)));
    if (!project) throw new Error("Local Project is unavailable on this Desktop.");
    activateWorkspaceProject(project);
    await persistWorkspaceGrant();
    return publicWorkspaceGrant();
  });
  ipcMain.handle("my-mate:workspace:move-task", async (event, request) => {
    assertTrustedSender(event);
    const sessionId = typeof request?.sessionId === "string" ? request.sessionId.trim() : "";
    const projectId = typeof request?.projectId === "string" ? request.projectId.trim() : "";
    if (!sessionId || !projectId) throw new Error("A Task and target Workspace are required.");
    const project = workspaceProjects.find((item) => item.projectId === projectId && !item.archived);
    if (!project) throw new Error("The target Workspace is unavailable on this Desktop.");
    const response = await bindSessionToWorkspaceProject(project, sessionId);
    if (request?.activate === true) {
      activateWorkspaceProject(project);
      await persistWorkspaceGrant();
    }
    return {
      ...response,
      workspace: publicWorkspaceGrant(),
      projects: publicWorkspaceProjects(),
    };
  });
  ipcMain.handle("my-mate:workspace:archive-project", async (event, request) => {
    assertTrustedSender(event);
    const projectId = typeof request?.projectId === "string" ? request.projectId : "";
    const project = workspaceProjects.find((item) => item.projectId === projectId);
    if (!project) throw new Error("Local Project not found.");
    const confirmation = await showStudioMessageBox(mainWindow, {
      type: "warning",
      title: "Archive local project",
      message: `Archive ${project.name || path.basename(project.rootPath)} from My Mate?`,
      detail: "The physical folder and all files will remain on disk.",
      buttons: ["Archive reference", "Cancel"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (confirmation.response !== 0) {
      return { items: publicWorkspaceProjects(), activeProjectId: workspaceGrant?.projectId || null };
    }
    if (project.registeredProjectId) {
      await desktopControlPlaneRequest(`/api/internal/desktop/projects/${encodeURIComponent(project.registeredProjectId)}/archive`, {
        method: "POST",
        body: "{}",
      });
    }
    project.archived = true;
    if (workspaceGrant?.projectId === project.projectId) {
      activateWorkspaceProject(workspaceProjects.find((item) => !item.archived) || null);
    }
    await persistWorkspaceGrant();
    return { items: publicWorkspaceProjects(), activeProjectId: workspaceGrant?.projectId || null };
  });
  ipcMain.handle("my-mate:workspace:list", async (event, request) => {
    const grant = requireWorkspace(event, request);
    return await listWorkspaceDirectory(grant.rootPath, request?.relativePath || "");
  });
  ipcMain.handle("my-mate:workspace:references", async (event, request) => {
    const grant = requireWorkspace(event, request);
    return await workspaceReferenceSnapshot(grant, { refresh: request?.refresh === true });
  });
  ipcMain.handle("my-mate:workspace:read-text", async (event, request) => {
    const grant = requireWorkspace(event, request);
    return await readWorkspaceText(grant.rootPath, request?.relativePath || "");
  });
  ipcMain.handle("my-mate:workspace:authorize", async (event, request) => {
    const grant = requireWorkspace(event, request);
    const sessionId = typeof request?.sessionId === "string" ? request.sessionId.trim() : "";
    const access = request?.access === "sandbox-write" ? "sandbox-write" : "snapshot-read";
    const scope = request?.scope === "run" || request?.scope === "persistent" ? request.scope : "session";
    const workspaceId = typeof request?.workspaceId === "string" && request.workspaceId.trim()
      ? request.workspaceId.trim()
      : "default";
    if (!sessionId) throw new Error("A Session is required before authorizing a local workspace.");
    // Test-only escape hatch: a headless CDP driver (the desktop E2E scripts)
    // cannot click this native OS dialog. When the desktop is launched with
    // MY_MATE_DESKTOP_E2E_AUTO_APPROVE=1, the write authorization is granted
    // without the dialog. Production launches never set it, so the boundary is
    // unchanged for real users.
    const e2eAutoApproveWorkspaceWrite = process.env.MY_MATE_DESKTOP_E2E_AUTO_APPROVE === "1";
    if (access === "sandbox-write" && !e2eAutoApproveWorkspaceWrite) {
      const confirmation = await showStudioMessageBox(mainWindow, {
        type: "warning",
        title: "Allow isolated workspace changes",
        message: `Allow this task to modify an isolated Docker copy of ${path.basename(grant.rootPath)}?`,
        detail: "The original folder will not be changed until you review and apply the generated diff.",
        buttons: ["Allow for this task", "Cancel"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (confirmation.response !== 0) {
        const error = new Error("Workspace authorization was cancelled.");
        error.code = "workspace-authorization-cancelled";
        throw error;
      }
    }
    await registerWorkspaceProject(grant, { workspaceId, refresh: true });
    return await bindSessionToWorkspaceProject(grant, sessionId, { access, scope, workspaceId });
  });
  ipcMain.handle("my-mate:workspace:revoke", async (event, request) => {
    const grant = requireWorkspace(event, request);
    const bindingId = typeof request?.bindingId === "string" ? request.bindingId.trim() : "";
    if (!bindingId) throw new Error("Workspace Binding id is required.");
    const response = await desktopControlPlaneRequest(
      `/api/internal/desktop/workspace-bindings/${encodeURIComponent(bindingId)}/revoke`,
      { method: "POST", body: "{}" },
    );
    const previewSessionIds = Array.isArray(response?.closed_preview_session_ids)
      ? response.closed_preview_session_ids
      : [];
    await previewSurfaceHost?.closePreviewSessions(previewSessionIds, grant.capabilityId);
    const sessionId = typeof response?.binding?.session_id === "string" ? response.binding.session_id : "";
    if (sessionId && previewSessionIds.length === 0) await previewSurfaceHost?.closeTask(sessionId, grant.capabilityId);
    return response;
  });
  ipcMain.handle("my-mate:workspace:apply-change-set", async (event, request) => {
    const grant = requireWorkspace(event, request);
    const changeSetId = typeof request?.changeSetId === "string" ? request.changeSetId.trim() : "";
    if (!changeSetId) throw new Error("Workspace Change Set id is required.");
    const idempotencyKey = typeof request?.idempotencyKey === "string" && request.idempotencyKey.trim()
      ? request.idempotencyKey.trim()
      : `desktop:${desktopInstanceId}:${changeSetId}`;
    const confirmation = await showStudioMessageBox(mainWindow, {
      type: "warning",
      title: "Apply reviewed workspace changes",
      message: `Write the reviewed changes to ${path.basename(grant.rootPath)}?`,
      detail: "My Mate will revalidate the source files and roll back completed writes if a later file fails.",
      buttons: ["Apply changes", "Cancel"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (confirmation.response !== 0) {
      return { cancelled: true };
    }
    return await desktopControlPlaneRequest(
      `/api/internal/desktop/workspace-change-sets/${encodeURIComponent(changeSetId)}/apply`,
      {
        method: "POST",
        body: JSON.stringify({
          desktop_instance_id: desktopInstanceId,
          capability_id: grant.capabilityId,
          idempotency_key: idempotencyKey,
          comment: "Reviewed and applied in My Mate Desktop",
        }),
      },
    );
  });
  ipcMain.handle("my-mate:workspace:publish-pull-request", async (event, request) => {
    const grant = requireWorkspace(event, request);
    const changeSetId = typeof request?.changeSetId === "string" ? request.changeSetId.trim() : "";
    const reviewDigest = typeof request?.reviewDigest === "string" ? request.reviewDigest : "";
    if (!changeSetId || !/^[a-f0-9]{64}$/u.test(reviewDigest)) throw new Error("Open the task diff before publishing.");
    const endpoint = `/api/internal/desktop/workspace-change-sets/${encodeURIComponent(changeSetId)}/pull-request`;
    const body = { desktop_instance_id: desktopInstanceId, capability_id: grant.capabilityId, review_digest: reviewDigest };
    const preview = await desktopControlPlaneRequest(endpoint, { method: "POST", body: JSON.stringify(body) });
    const confirmation = await showStudioMessageBox(mainWindow, {
      type: "warning",
      title: "Publish reviewed task",
      message: `Create a pull request in ${preview.repository}?`,
      detail: `Commit ${preview.changed_files} reviewed files and push ${preview.branch} for review against ${preview.base}.`,
      buttons: ["Commit, push and open PR", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (confirmation.response !== 0) return { cancelled: true };
    return await desktopControlPlaneRequest(endpoint, { method: "POST", body: JSON.stringify({ ...body, review: preview.review }) });
  });
  ipcMain.handle("my-mate:workspace:open-external", async (event, request) => {
    assertTrustedSender(event);
    return await openWorkspaceExternal(event, request || {});
  });
  ipcMain.handle("my-mate:workspace:preview", async (event, request) => {
    const grant = requireWorkspace(event, request);
    const taskId = typeof request?.taskId === "string" ? request.taskId.trim() : "";
    if (!taskId) {
      const error = new Error("A Task is required to create an embedded Preview.");
      error.code = "preview-task-required";
      throw error;
    }
    const preview = await workspacePreviewHost.start({
      workspaceRoot: grant.rootPath,
      relativePath: request?.relativePath || "",
    });
    const allowedOrigin = new URL(preview.url).origin;
    let registeredPreviewSessionId = "";
    // Resolve the root owner before allocating native WebContents so child Agents
    // cannot create a local Preview that the Control Plane later rejects.
    try {
      const owner = await desktopControlPlaneRequest(
        `/api/internal/desktop/sessions/${encodeURIComponent(taskId)}/browser-preview-owner`,
      );
      const ownerTaskId = typeof owner?.owner_session_id === "string" ? owner.owner_session_id.trim() : "";
      if (!ownerTaskId) throw new Error("Preview owner resolution did not return a root Task.");
      const reusable = previewSurfaceHost.findReusablePreview({
        taskId: ownerTaskId,
        workspaceCapabilityId: grant.capabilityId,
        allowedOrigin,
        url: preview.url,
      });
      if (reusable) {
        await workspacePreviewHost.release(preview.leaseKey).catch(() => undefined);
        return { ...reusable, reused: true };
      }
      const previewSessionId = `preview_${randomUUID()}`;
      registeredPreviewSessionId = previewSessionId;
      const registration = await desktopControlPlaneRequest(
        `/api/internal/desktop/sessions/${encodeURIComponent(taskId)}/browser-previews`,
        {
          method: "POST",
          body: JSON.stringify({
            preview_session_id: previewSessionId,
            allowed_origin: allowedOrigin,
            entry_relative_path: preview.entryRelativePath,
            desktop_instance_id: desktopInstanceId,
            desktop_runtime_id: desktopRuntimeId,
            workspace_capability_id: grant.capabilityId,
            status: "loading",
          }),
        },
      );
      const persistence = registration?.desktop_preview;
      if (
        typeof persistence?.workspace_binding_id !== "string" ||
        persistence.desktop_runtime_id !== desktopRuntimeId ||
        typeof persistence?.state_revision !== "number" ||
        registration?.preview?.session_id !== ownerTaskId
      ) throw new Error("Preview registration did not return a valid Desktop attestation.");
      previewPersistence.set(previewSessionId, {
        ownerSessionId: registration.preview.session_id,
        workspaceBindingId: persistence.workspace_binding_id,
        workspaceCapabilityId: grant.capabilityId,
        stateRevision: persistence.state_revision,
      });
      if (Array.isArray(registration.replaced_preview_session_ids)) {
        await previewSurfaceHost.closePreviewSessions(registration.replaced_preview_session_ids, grant.capabilityId);
      }
      const surface = await previewSurfaceHost.create({
        previewSessionId,
        taskId: ownerTaskId,
        workspaceCapabilityId: grant.capabilityId,
        url: preview.url,
        allowedOrigin,
      });
      workspacePreviewLeases.set(surface.preview_session_id, preview.leaseKey);
      return { ...surface, reused: preview.reused || surface.reused };
    } catch (error) {
      if (registeredPreviewSessionId && previewPersistence.has(registeredPreviewSessionId)) {
        await queuePreviewClose({ previewSessionId: registeredPreviewSessionId }, "native_surface_create_failed").catch(() => undefined);
      }
      await workspacePreviewHost.release(preview.leaseKey).catch(() => undefined);
      throw error;
    }
  });
  ipcMain.handle("my-mate:preview:mount", (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return runBrowserSurfaceOperation(event, request, "mount");
  });
  ipcMain.handle("my-mate:preview:unmount", (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return runBrowserSurfaceOperation(event, request, "unmount");
  });
  ipcMain.handle("my-mate:preview:bounds", (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return runBrowserSurfaceOperation(event, request, "setBounds");
  });
  ipcMain.handle("my-mate:preview:state", (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return runBrowserSurfaceOperation(event, request, "state");
  });
  for (const [channel, operation] of [["new-tab", "newTab"], ["switch-tab", "switchTab"], ["close-tab", "closeTab"], ["reopen-tab", "reopenTab"], ["zoom", "setZoom"]]) {
    ipcMain.handle(`my-mate:preview:${channel}`, async (event, request) => {
      requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
      return await runBrowserSurfaceOperation(event, request, operation);
    });
  }
  ipcMain.handle("my-mate:preview:navigate", async (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return await runBrowserSurfaceOperation(event, request, "navigate");
  });
  ipcMain.handle("my-mate:preview:reload", async (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return await runBrowserSurfaceOperation(event, request, "reload");
  });
  ipcMain.handle("my-mate:preview:back", async (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return await runBrowserSurfaceOperation(event, request, "history", "back");
  });
  ipcMain.handle("my-mate:preview:forward", async (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return await runBrowserSurfaceOperation(event, request, "history", "forward");
  });
  ipcMain.handle("my-mate:preview:viewport", (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return runBrowserSurfaceOperation(event, request, "setViewport");
  });
  ipcMain.handle("my-mate:preview:console", (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return runBrowserSurfaceOperation(event, request, "consoleEntries");
  });
  ipcMain.handle("my-mate:preview:network-failures", (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return runBrowserSurfaceOperation(event, request, "networkFailures");
  });
  ipcMain.handle("my-mate:preview:screenshot", async (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return await runBrowserSurfaceOperation(event, request, "captureScreenshot");
  });
  ipcMain.handle("my-mate:preview:devtools", (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return runBrowserSurfaceOperation(event, request, "openDevTools");
  });
  ipcMain.handle("my-mate:preview:open-external", async (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return await runBrowserSurfaceOperation(event, request, "openExternal");
  });
  ipcMain.handle("my-mate:preview:close", async (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    try {
      return await runBrowserSurfaceOperation(event, request, "close");
    } catch (error) {
      if (error?.code !== "preview_session_not_found") throw error;
      const taskId = typeof request?.taskId === "string" ? request.taskId.trim() : "";
      const previewSessionId = typeof request?.previewSessionId === "string" ? request.previewSessionId.trim() : "";
      if (!taskId || !previewSessionId) throw error;
      await desktopControlPlaneRequest(
        `/api/internal/desktop/sessions/${encodeURIComponent(taskId)}/browser-previews/${encodeURIComponent(previewSessionId)}/close`,
        { method: "POST", body: JSON.stringify({}) },
      );
      return { ok: true, preview_session_id: previewSessionId, task_id: taskId, closed: true, native_surface_missing: true };
    }
  });
  ipcMain.handle("my-mate:preview:close-task", async (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    const taskId = typeof request?.taskId === "string" ? request.taskId.trim() : "";
    if (!taskId) throw new Error("A Task is required to close its Preview.");
    await previewSurfaceHost.closeTask(taskId, request.workspaceCapabilityId);
    // A finished task must not leave hidden isolated browsers or browser
    // evidence sessions alive after its Preview surface is gone.
    await browserCapabilityHost?.closeOwner(taskId).catch(() => undefined);
    return { ok: true, task_id: taskId };
  });
  ipcMain.handle("my-mate:preview:allow-origin", async (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    let origin;
    try {
      origin = new URL(String(request?.origin || "").trim()).origin;
    } catch {
      const error = new Error("A valid Preview origin is required.");
      error.code = "preview_origin_invalid";
      throw error;
    }
    if (!["http:", "https:"].includes(new URL(origin).protocol)) {
      const error = new Error("Only HTTP and HTTPS Preview origins can be allowed.");
      error.code = "preview_origin_invalid";
      throw error;
    }
    const response = await showStudioMessageBox(mainWindow, {
      type: "warning",
      title: "Allow Preview origin",
      message: `Allow this task's Preview to navigate to ${origin}?`,
      detail: "The task will be able to read and interact with pages on this origin. Only add origins you trust.",
      buttons: ["Allow", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response.response !== 0) {
      const error = new Error("Preview origin was not allowed.");
      error.code = "preview_origin_denied";
      throw error;
    }
    return previewSurfaceHost.addAllowedOrigin({ ...request, origin });
  });

  // --- Browser session control -------------------------------------------
  // The Studio session strip is task-scoped: every control resolves the same
  // Task id the capability host uses as the browser owner, so one Task can
  // never inspect or take over another Task's browser.
  const browserControlRequest = (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    const taskId = typeof request?.taskId === "string" ? request.taskId.trim() : "";
    if (!taskId) {
      const error = new Error("A Task is required to control its browser.");
      error.code = "browser_task_required";
      throw error;
    }
    if (!browserCapabilityHost) {
      const error = new Error("The browser host is not available.");
      error.code = "browser_host_unavailable";
      throw error;
    }
    return taskId;
  };
  const requireBrowserSessionId = (request) => {
    const value = typeof request?.browserSessionId === "string" ? request.browserSessionId.trim() : "";
    if (!value) {
      const error = new Error("A browser session id is required.");
      error.code = "browser_session_required";
      throw error;
    }
    return value;
  };
  ipcMain.handle("my-mate:browser:workspace-data", async (event, request) => {
    const taskId = browserControlRequest(event, request);
    return browserCapabilityHost.manageWorkspace(taskId, request.workspaceCapabilityId, request.action || "status", request.origin);
  });
  ipcMain.handle("my-mate:browser:sessions", (event, request) => {
    const taskId = browserControlRequest(event, request);
    return {
      task_id: taskId,
      sessions: browserCapabilityHost.listSessions(taskId),
      recovery_count: browserCapabilityHost.workspaceData.recovery(taskId).length,
      default_mode: browserDefaultMode,
      modes: [...BROWSER_MODES],
    };
  });
  ipcMain.handle("my-mate:browser:pause", async (event, request) => {
    const taskId = browserControlRequest(event, request);
    const session = await browserCapabilityHost.pauseSession(taskId, requireBrowserSessionId(request));
    notifyBrowserSessions(taskId, { action: "paused", browser_session_id: session.browser_session_id });
    return session;
  });
  ipcMain.handle("my-mate:browser:resume", async (event, request) => {
    const taskId = browserControlRequest(event, request);
    const session = await browserCapabilityHost.resumeSession(taskId, requireBrowserSessionId(request));
    notifyBrowserSessions(taskId, { action: "resumed", browser_session_id: session.browser_session_id });
    return session;
  });
  ipcMain.handle("my-mate:browser:close", async (event, request) => {
    const taskId = browserControlRequest(event, request);
    const result = await browserCapabilityHost.closeSession(taskId, requireBrowserSessionId(request));
    notifyBrowserSessions(taskId, { action: "closed", browser_session_id: result.browser_session_id });
    return result;
  });
  ipcMain.handle("my-mate:browser:revoke-site", (event, request) => {
    const taskId = browserControlRequest(event, request);
    const session = browserCapabilityHost.revokeSite(taskId, requireBrowserSessionId(request), request?.origin);
    notifyBrowserSessions(taskId, { action: "site-revoked", browser_session_id: session.browser_session_id });
    return session;
  });
  ipcMain.handle("my-mate:browser:preferences", (event) => {
    assertTrustedSender(event);
    return { default_mode: browserDefaultMode, modes: [...BROWSER_MODES] };
  });
  ipcMain.handle("my-mate:browser:set-default-mode", async (event, request) => {
    assertTrustedSender(event);
    const preferences = await setBrowserDefaultMode(request?.mode);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("my-mate:browser:event", { type: "preferences", ...preferences });
    return preferences;
  });
  // "Open externally" from a blocked Preview navigation reuses the Preview
  // allowlist, so a blocked page still becomes reachable after an explicit
  // user action rather than silently doing nothing.
  ipcMain.handle("my-mate:preview:open-blocked", async (event, request) => {
    requireWorkspace(event, { capabilityId: request?.workspaceCapabilityId });
    return await previewSurfaceHost.openExternal({ ...request, url: request?.url });
  });
}

function configureSessionSecurity() {
  const studioCsp = [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: http: https:",
    "font-src 'self' data:",
    `connect-src 'self' ${STUDIO_ORIGIN.replace(/^http/u, "ws")}`,
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
  ].join("; ");
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.defaultSession.webRequest.onHeadersReceived(
    { urls: [`${STUDIO_ORIGIN}/*`] },
    (details, callback) => {
      const responseHeaders = { ...(details.responseHeaders || {}) };
      for (const name of Object.keys(responseHeaders)) {
        if (name.toLowerCase() === "content-security-policy") delete responseHeaders[name];
      }
      const contentType = Object.entries(responseHeaders).find(([name]) => name.toLowerCase() === "content-type")?.[1];
      const target = new URL(details.url);
      const artifactPdfFrame = details.resourceType === "subFrame" && target.origin === STUDIO_ORIGIN &&
        /^\/api\/sessions\/[^/]+\/artifacts\/[^/]+\/preview$/u.test(target.pathname) &&
        String(contentType || "").toLowerCase().startsWith("application/pdf");
      responseHeaders["Content-Security-Policy"] = [artifactPdfFrame
        ? studioCsp.replace("frame-ancestors 'none'", "frame-ancestors 'self'")
        : studioCsp];
      callback({ responseHeaders });
    },
  );
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    callback({
      requestHeaders: injectStudioBearerAuthorization({
        requestUrl: details.url,
        requestHeaders: details.requestHeaders,
        studioUrl: STUDIO_URL,
        bearerToken: studioBearerToken,
      }),
    });
  });
}

function createMainWindow({ startup = false } = {}) {
  const window = new BrowserWindow({
    title: "My Mate Studio",
    width: 1480,
    height: 960,
    minWidth: 980,
    minHeight: 680,
    show: false,
    backgroundColor: "#f5f7fa",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (["https:", "http:"].includes(new URL(url).protocol)) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin !== STUDIO_ORIGIN) event.preventDefault();
  });
  window.webContents.on("did-finish-load", () => {
    for (const pending of pendingStudioDialogs.values()) {
      window.webContents.send("my-mate:dialog:request", pending.request);
    }
  });
  window.webContents.on("render-process-gone", () => {
    void previewSurfaceHost?.closeAll();
  });
  window.once("ready-to-show", () => {
    window.show();
    window.focus();
  });
  window.on("close", (event) => {
    if (!quitting && remoteTray && remoteAccessHost?.status().enabled) {
      event.preventDefault();
      window.hide();
    }
  });
  window.on("closed", () => {
    settlePendingStudioDialogs();
    mainWindow = null;
    if (process.platform !== "darwin" && phoneLinkWindow && !phoneLinkWindow.isDestroyed() && !quitting) app.quit();
  });
  if (startup) {
    void window.loadFile(path.join(__dirname, "startup.html"));
  } else {
    void window.loadURL(STUDIO_URL);
  }
  return window;
}

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  appendStartupLog("app-ready");
  await restoreDesktopIdentity();
  appendStartupLog("identity-ready");
  await restoreBrowserSettings();
  studioCredentialVault = new StudioCredentialVault({
    userDataPath: app.getPath("userData"),
    safeStorage,
  });
  serviceSecretVault = new ServiceSecretVault({
    userDataPath: app.getPath("userData"),
    safeStorage,
  });
  await loadStudioBearerCredential();
  const providerSecretKey = process.env.MY_MATE_PROVIDER_SECRET_KEY || await serviceSecretVault.readOrCreate();
  const browserWorkspaceData = new BrowserWorkspaceData({ userDataPath: app.getPath("userData"), session, safeStorage, dialog: { showOpenDialog: options => dialog.showOpenDialog(mainWindow, options) }, onChange: taskId => notifyBrowserSessions(taskId), stopExternalProfile: (profile, mode) => stopBrowserProfileProcesses(profile, findBrowserExecutable(mode)) });
  await browserWorkspaceData.clearEphemeral();
  browserCapabilityHost = new BrowserCapabilityHost({
    workspaceData: browserWorkspaceData,
    app,
    BrowserWindow,
    WebContentsView,
    session,
    dialog: { showMessageBox: (...args) => showStudioMessageBox(...args) },
    getParentWindow: () => mainWindow,
    ensureLocalPreview: reconcileDesktopPreviews,
    defaultBrowserMode: () => browserDefaultMode,
    onSurfaceEscape: (browser) => sendBrowserEvent({ type: "exit-fullscreen", task_id: browser.ownerSessionId }),
    onSessionChange: (browser, extra) => {
      notifyBrowserSessions(browser?.ownerSessionId || "", extra);
      if (browser?.sharedPreview) void queuePreviewStateWrite(browser.sharedPreview.getState()).catch(() => undefined);
    },
  });
  browserCapabilityHost.startMaintenance();
  try {
    const pruned = browserCapabilityHost.pruneEvidence();
    if (pruned.removed) appendStartupLog(`browser-evidence-pruned:${pruned.removed}`);
  } catch {
    // Evidence cleanup must never block startup.
  }
  setInterval(() => {
    try { browserCapabilityHost?.pruneEvidence(); } catch {}
  }, 24 * 60 * 60_000).unref?.();
  previewSurfaceHost = new PreviewSurfaceHost({
    workspaceData: browserWorkspaceData,
    WebContentsView,
    session,
    shell,
    evidenceRoot: path.join(app.getPath("userData"), "preview-evidence"),
    getParentWindow: () => mainWindow,
    onRegister: (preview) => browserCapabilityHost.registerLocalPreview(preview),
    onUnregister: async (preview) => {
      browserCapabilityHost.unregisterLocalPreview(preview.previewSessionId, preview.ownerSessionId);
      const leaseKey = workspacePreviewLeases.get(preview.previewSessionId);
      workspacePreviewLeases.delete(preview.previewSessionId);
      if (leaseKey) await workspacePreviewHost.release(leaseKey).catch(() => undefined);
      await queuePreviewClose(preview, "native_surface_closed").catch(() => undefined);
    },
    onEvent: (payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("my-mate:preview:event", payload);
      const state = payload?.state;
      if (state?.preview_session_id) {
        void queuePreviewStateWrite(state).catch(() => undefined);
        notifyBrowserSessions(state.task_id);
      }
    },
  });
  browserCapabilityHost.manageWorkspace = createBrowserWorkspaceActions({ data: browserWorkspaceData, host: browserCapabilityHost, previews: previewSurfaceHost, dialog: { showMessageBox: (...args) => showStudioMessageBox(...args) } });
  supervisor = new ServiceSupervisor({
    repoRoot,
    desktopBridgeToken,
    desktopInstanceId,
    providerSecretKey,
    packaged: app.isPackaged,
    endpoints: DESKTOP_ENDPOINTS,
    runtimeDataDir: app.isPackaged ? path.join(app.getPath("userData"), "runtime") : "",
    // Development keeps its existing storage mode but still needs to identify
    // a stale Control Plane that owns the source data directory.
    controlPlaneLeaseDataDir: app.isPackaged
      ? path.join(app.getPath("userData"), "runtime")
      : path.resolve(process.env.MY_MATE_DATA_DIR || path.join(repoRoot, "services", "control-plane", "data")),
    logRoot: path.join(app.getPath("userData"), "logs"),
  });
  runtimeProvisioner = new RuntimeProvisioner({ runtimeRoot: repoRoot });
  supervisor.on("status", (status) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("my-mate:services:status", status);
  });
  configureSessionSecurity();
  registerIpcHandlers();
  await restoreWorkspaceGrant();
  appendStartupLog("desktop-host-ready");
  mainWindow = createMainWindow({ startup: true });
  appendStartupLog("window-created");
  if (pendingWindowReveal) revealMainWindow();
  try {
    await supervisor.startAll();
    try {
      remoteAccessHost = new RemoteAccessHost({
        storeFile: path.join(app.getPath("userData"), "remote-access.json"),
        port: DESKTOP_ENDPOINTS.controlPlanePort <= 65532 ? DESKTOP_ENDPOINTS.controlPlanePort + 3 : DESKTOP_ENDPOINTS.controlPlanePort - 1,
        gatewayBaseUrl: DESKTOP_ENDPOINTS.gatewayBaseUrl,
        controlPlaneBaseUrl: DESKTOP_ENDPOINTS.controlPlaneBaseUrl,
        bridgeToken: desktopBridgeToken,
        getBearerToken: () => studioBearerToken,
        assetsRoot: path.join(repoRoot, "apps", "studio", "mobile"),
        onConfirmPairing: confirmPhonePairing,
        publicFetch: (url, options) => electronNet.fetch(url, options),
        onRevoke: id => desktopPhoneLink?.revoke(id),
        onDesktopAction: async (payload) => {
          if (payload.action_type !== "capability.execute") return;
          await executeDesktopCapability({ sessionId: payload.action_session_id || payload.session_id,
            actionId: payload.action_id, capabilityId: payload.capability_id, executor: payload.executor, arguments: payload.arguments || {} });
        },
      });
      cloudflareTunnel = new CloudflareTunnelManager({
        resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
      });
      try { await preparePhoneLink(); } catch (error) { appendStartupLog("phone-link-startup-failed", error); }
      if (remoteAccessHost.status().enabled) {
        await remoteAccessHost.start();
        syncRemoteBackground();
        await restoreLanPhoneLink();
      }
    } catch (error) { appendStartupLog("phone-access-startup-failed", error); }
    await reconcileWorkspaceProjects();
    await reconcileDesktopPreviews();
    previewHeartbeatTimer = setInterval(() => {
      void reconcileDesktopPreviews().catch(() => undefined);
    }, PREVIEW_HEARTBEAT_INTERVAL_MS);
    previewHeartbeatTimer.unref?.();
    appendStartupLog("services-ready");
    desktopServicesReady = true;
  } catch (error) {
    await recoverStartupFailure(error);
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
  } else {
    await mainWindow.loadURL(STUDIO_URL);
  }
  appendStartupLog("studio-loaded");
  notificationHost = new DesktopNotificationHost({
    Notification,
    statePath: desktopNotificationStatePath(),
    request: () => loadWorkspaceNotifications(async (pathname, options = {}) => {
      const response = await fetch(`${DESKTOP_ENDPOINTS.gatewayBaseUrl}${pathname}`, {
        ...options,
        headers: { ...(studioBearerToken ? { authorization: `Bearer ${studioBearerToken}` } : {}), ...options.headers },
      });
      if (!response.ok) throw new Error(`Notification request failed (${response.status}).`);
      return await response.json();
    }),
    onClick: openNotificationInbox,
  });
  await notificationHost.start();
  configureAutoUpdates();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      revealMainWindow();
      return;
    }
    revealMainWindow();
  });
}).catch(async (error) => {
  try {
    await recoverStartupFailure(error);
  } finally {
    app.quit();
  }
});

app.on("before-quit", (event) => {
  if (!hasSingleInstanceLock) return;
  if (shutdownComplete) return;
  event.preventDefault();
  quitting = true;
  if (shutdownPromise) return;
  if (previewHeartbeatTimer) clearInterval(previewHeartbeatTimer);
  previewHeartbeatTimer = null;
  shutdownPromise = (async () => {
      desktopPhoneLink?.stop();
      if (typeof cloudflareTunnel !== "undefined" && cloudflareTunnel) {
        try { await cloudflareTunnel.stop(); } catch (error) { appendStartupLog("cloudflare-tunnel-shutdown-failed", error); }
      }
      await lanPhoneLink?.close();
      try { await remoteAccessHost?.stop(); }
      catch (error) { appendStartupLog("phone-access-shutdown-failed", error); }
      remoteTray?.destroy();
      remoteTray = null;
      if (browserCapabilityHost?.workspaceData) {
        browserCapabilityHost.workspaceData.suspended = true;
      }
      for (const close of [
        () => previewSurfaceHost?.closeAll(),
        () => workspacePreviewHost.closeAll(),
        () => browserCapabilityHost?.closeAll({ terminateUserBrowsers: true }),
      ]) {
        try { await close(); }
        catch (error) { appendStartupLog("browser-shutdown-close-failed", error); }
      }
      await browserCapabilityHost?.workspaceData?.clearEphemeral();
  })().catch((error) => appendStartupLog("browser-shutdown-cleanup-failed", error)).finally(() => {
    notificationHost?.stop();
    supervisor?.stopAll();
    shutdownComplete = true;
    app.quit();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" || quitting) app.quit();
});
