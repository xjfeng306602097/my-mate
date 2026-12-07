const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const mainSource = fs.readFileSync(path.join(__dirname, "..", "electron", "main.cjs"), "utf8");
const preloadSource = fs.readFileSync(path.join(__dirname, "..", "electron", "preload.cjs"), "utf8");
const startupSource = fs.readFileSync(path.join(__dirname, "..", "electron", "startup.html"), "utf8");

test("quit waits for native browser close and exit-policy cleanup before stopping services", async () => {
  const source = mainSource.match(/app\.on\("before-quit", \(event\) => \{[\s\S]*?\n\}\);/u)?.[0];
  assert.ok(source);
  let beforeQuit, releaseClose;
  const events = [];
  const workspaceData = { clearEphemeral: async () => events.push("cleared") };
  const context = vm.createContext({
    app: { on: (_name, handler) => { beforeQuit = handler; }, quit: () => events.push("quit") },
    hasSingleInstanceLock: true, shutdownComplete: false, quitting: false, shutdownPromise: null,
    remoteAccessHost: null, remoteTray: null,
    desktopPhoneLink: { stop: () => events.push("phone-stopped") },
    lanPhoneLink: { close: async () => events.push("lan-closed") },
    previewSurfaceHost: { closeAll: async () => {} }, workspacePreviewHost: { closeAll: async () => {} },
    browserCapabilityHost: { workspaceData, closeAll: () => new Promise(resolve => { releaseClose = resolve; }) },
    previewHeartbeatTimer: null, clearInterval() {},
    setTimeout: callback => { callback(); },
    notificationHost: { stop: () => events.push("notifications-stopped") },
    supervisor: { stopAll: () => events.push("services-stopped") },
    appendStartupLog: () => events.push("cleanup-error"),
  });
  vm.runInContext(source, context);
  beforeQuit({ preventDefault() {} });
  beforeQuit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workspaceData.suspended, true);
  assert.deepEqual(events, ["phone-stopped", "lan-closed"], "even an expired old quit timer cannot bypass native cleanup");
  releaseClose();
  await context.shutdownPromise;
  assert.deepEqual(events, ["phone-stopped", "lan-closed", "cleared", "notifications-stopped", "services-stopped", "quit"]);
});

test("reconnected renderers share one in-flight capability execution per persisted action", async () => {
  const source = mainSource.match(/async function executeDesktopCapability\(request\) \{[\s\S]*?\n\}/u)?.[0];
  assert.ok(source);
  const executions = [];
  const execute = vm.runInNewContext(`(${source})`, {
    pendingDesktopCapabilities: new Map(),
    performDesktopCapability: () => new Promise((resolve, reject) => executions.push({ resolve, reject })),
  });
  const request = { sessionId: "session-one", actionId: "action-one" };
  const original = execute(request);
  const reconnect = execute({ ...request });
  const separate = execute({ ...request, sessionId: "session-two" });
  assert.equal(executions.length, 2);
  executions[0].resolve("confirmed once");
  executions[1].resolve("separate session");
  assert.deepEqual(await Promise.all([original, reconnect, separate]), ["confirmed once", "confirmed once", "separate session"]);
  const failure = execute(request);
  executions[2].reject(new Error("cancelled"));
  await assert.rejects(failure, /cancelled/u);
  const retry = execute(request);
  assert.equal(executions.length, 4);
  executions[3].resolve("new execution");
  assert.equal(await retry, "new execution");
});

test("browser tools and the heartbeat await one Preview reconciliation and can retry after failure", async () => {
  const source = mainSource.match(/async function reconcileDesktopPreviews\(\) \{[\s\S]*?\n\}/u)?.[0];
  assert.ok(source);
  const reconciliations = [];
  const reconcile = vm.runInNewContext(`let previewReconcilePromise = null; (${source})`, {
    performDesktopPreviewReconcile: () => new Promise((resolve, reject) => reconciliations.push({ resolve, reject })),
  });
  const heartbeat = reconcile();
  const tool = reconcile();
  assert.equal(reconciliations.length, 1);
  reconciliations[0].resolve("registered");
  assert.deepEqual(await Promise.all([heartbeat, tool]), ["registered", "registered"]);
  const failure = reconcile();
  reconciliations[1].reject(new Error("Desktop bridge unavailable"));
  await assert.rejects(failure, /Desktop bridge unavailable/u);
  const retry = reconcile();
  reconciliations[2].resolve("recovered");
  assert.equal(await retry, "recovered");
});

test("BrowserWindow keeps the Studio renderer sandboxed", () => {
  assert.match(mainSource, /contextIsolation:\s*true/u);
  assert.match(mainSource, /sandbox:\s*true/u);
  assert.match(mainSource, /nodeIntegration:\s*false/u);
  assert.match(mainSource, /webSecurity:\s*true/u);
  assert.match(mainSource, /setPermissionRequestHandler/u);
  assert.match(mainSource, /setWindowOpenHandler/u);
  assert.match(mainSource, /assertTrustedSender/u);
});

test("security approvals are native and Studio responses cannot approve them", () => {
  const dialogFunction = mainSource.match(/async function showStudioMessageBox[\s\S]*?\n\}/u)?.[0] || "";
  assert.match(dialogFunction, /trustedRendererPresentation !== true/u);
  assert.match(dialogFunction, /dialog\.showMessageBox\(target, nativeOptions\)/u);
  assert.ok(
    dialogFunction.indexOf("dialog.showMessageBox(target, nativeOptions)") < dialogFunction.indexOf("pendingStudioDialogs.set"),
    "native approval must return before a renderer request can be registered",
  );
  assert.match(mainSource, /if \(!pending\) return \{ accepted: false \}/u);
});

test("cleanup confirmation is revealed, bounded by AbortSignal, and focus cannot answer it", () => {
  const execute = mainSource.match(/async function performDesktopCapability[\s\S]*?\n\}/u)?.[0] || "";
  assert.match(execute, /confirm: async \(options\) => \{\s*revealMainWindow\(\)/u);
  assert.match(execute, /\.\.\.options, type: "warning"/u);
  assert.match(execute, /signal: AbortSignal\.timeout\(5000\)/u);
  const focus = mainSource.match(/ipcMain\.handle\("my-mate:capability:focus-pending"[\s\S]*?\n  \}\);/u)?.[0] || "";
  assert.match(focus, /assertTrustedSender\(event\)/u);
  assert.match(focus, /pendingDesktopCapabilities\.has\(key\)/u);
  assert.match(focus, /revealMainWindow\(\)/u);
  assert.doesNotMatch(focus, /approve|executeDesktopCapability|reportDesktopConversationAction/u);
  assert.match(preloadSource, /focusPending:/u);
});

test("Electron injects a restrictive CSP into the privileged Studio origin", () => {
  assert.match(mainSource, /webRequest\.onHeadersReceived/u);
  assert.match(mainSource, /Content-Security-Policy/u);
  assert.match(mainSource, /default-src 'self'/u);
  assert.match(mainSource, /object-src 'none'/u);
  assert.match(mainSource, /frame-ancestors 'none'/u);
});

test("only same-origin artifact PDF subframes can be embedded in Studio", () => {
  const source = mainSource.match(/function configureSessionSecurity\(\) \{[\s\S]*?\n\}/u)?.[0];
  let onHeaders;
  vm.runInNewContext(`(${source})()`, {
    STUDIO_ORIGIN: "http://127.0.0.1:4992", URL,
    session: { defaultSession: { setPermissionCheckHandler() {}, setPermissionRequestHandler() {},
      webRequest: { onHeadersReceived(_filter, handler) { onHeaders = handler; }, onBeforeSendHeaders() {} } } },
  });
  for (const [url, resourceType, mime, allowed] of [
    ["http://127.0.0.1:4992/api/sessions/s/artifacts/a/preview", "subFrame", "application/pdf", true],
    ["http://127.0.0.1:4992/api/sessions/s/artifacts/a/preview", "mainFrame", "application/pdf", false],
    ["http://127.0.0.1:4992/api/sessions/s/artifacts/a/preview", "subFrame", "text/html", false],
    ["http://127.0.0.1:4992/", "subFrame", "text/html", false],
    ["https://elsewhere.example/api/sessions/s/artifacts/a/preview", "subFrame", "application/pdf", false],
  ]) {
    let headers;
    onHeaders({ url, resourceType, responseHeaders: { "Content-Type": [mime], "content-security-policy": ["default-src *"] } },
      response => { headers = response.responseHeaders; });
    assert.match(headers["Content-Security-Policy"][0], allowed ? /frame-ancestors 'self'/u : /frame-ancestors 'none'/u);
    assert.match(headers["Content-Security-Policy"][0], /object-src 'none'/u);
    assert.equal(headers["content-security-policy"], undefined);
  }
});

test("packaged Desktop reveals its window while source duplicates fail explicitly", () => {
  assert.match(mainSource, /app\.requestSingleInstanceLock\(\)/u);
  assert.match(mainSource, /app\.on\("second-instance"/u);
  assert.match(mainSource, /function revealMainWindow\(\)/u);
  assert.match(mainSource, /mainWindow\.isMinimized\(\)\) mainWindow\.restore\(\)/u);
  assert.match(mainSource, /mainWindow\.focus\(\)/u);
  assert.match(mainSource, /app\.on\("activate"/u);
  assert.match(mainSource, /if \(app\.isPackaged\) app\.quit\(\)/u);
  assert.match(mainSource, /app\.exit\(1\)/u);
  assert.match(mainSource, /if \(!app\.isPackaged\) \{\s*appendStartupLog\("source-launch-blocked"\)/u);
});

test("Desktop shows a local progress surface while services start", () => {
  assert.match(mainSource, /createMainWindow\(\{ startup: true \}\)/u);
  assert.match(mainSource, /window\.loadFile\(path\.join\(__dirname, "startup\.html"\)\)/u);
  assert.match(mainSource, /await mainWindow\.loadURL\(STUDIO_URL\)/u);
  assert.match(startupSource, /Content-Security-Policy/u);
  assert.match(startupSource, /id="service-list"/u);
  assert.match(startupSource, /startup\.js/u);
  assert.doesNotMatch(startupSource, /<script(?![^>]*src=)/u);
});

test("Desktop main process shares the Supervisor loopback endpoint contract", () => {
  assert.match(mainSource, /desktopLoopbackEndpoints/u);
  assert.match(mainSource, /desktopStudioUrl/u);
  assert.match(mainSource, /const DESKTOP_ENDPOINTS = desktopLoopbackEndpoints\(process\.env\)/u);
  const controlPlaneRequest = mainSource.match(/async function desktopControlPlaneRequest\(pathname, options = \{\}\) \{([\s\S]*?)\n\}/u)?.[1] || "";
  assert.match(controlPlaneRequest, /DESKTOP_ENDPOINTS\.controlPlaneBaseUrl/u);
});

test("preload exposes named operations without arbitrary IPC or shell access", () => {
  assert.match(preloadSource, /contextBridge\.exposeInMainWorld\("myMateDesktop"/u);
  assert.match(preloadSource, /workspace: Object\.freeze/u);
  assert.match(preloadSource, /capability: Object\.freeze/u);
  assert.match(preloadSource, /my-mate:capability:execute/u);
  assert.doesNotMatch(preloadSource, /ipcRenderer\.send\([^"']/u);
  assert.doesNotMatch(preloadSource, /child_process|shell\.open|require\("node:fs/u);
});

test("Studio bearer credentials stay behind the typed encrypted Desktop vault bridge", () => {
  assert.match(preloadSource, /credentials: Object\.freeze/u);
  assert.match(preloadSource, /getStudioBearerStatus: \(\) => ipcRenderer\.invoke\("my-mate:credentials:get-studio-bearer-status"\)/u);
  assert.match(preloadSource, /setStudioBearer: \(token\) => ipcRenderer\.invoke\("my-mate:credentials:set-studio-bearer", token\)/u);
  assert.match(preloadSource, /clearStudioBearer: \(\) => ipcRenderer\.invoke\("my-mate:credentials:clear-studio-bearer"\)/u);
  assert.doesNotMatch(preloadSource, /getStudioBearer:\s*\(/u);
  assert.match(mainSource, /safeStorage/u);
  assert.match(mainSource, /new StudioCredentialVault/u);
  assert.match(mainSource, /my-mate:credentials:get-studio-bearer-status/u);
  assert.match(mainSource, /webRequest\.onBeforeSendHeaders/u);
  assert.match(mainSource, /injectStudioBearerAuthorization/u);
  assert.match(mainSource, /assertTrustedSender\(event\)/u);
});

test("browser capabilities stay behind the typed Desktop host", () => {
  assert.match(mainSource, /new BrowserCapabilityHost/u);
  assert.match(mainSource, /my-mate:capability:execute/u);
  assert.match(mainSource, /reportDesktopConversationAction/u);
  assert.doesNotMatch(preloadSource, /debugger|remote-debugging|executeJavaScript|WebSocket/u);
});

test("stdio MCP configuration stays behind Desktop confirmation", () => {
  assert.match(preloadSource, /mcp: Object\.freeze/u);
  assert.match(preloadSource, /my-mate:mcp:configure/u);
  assert.match(mainSource, /async function configureMcpServer/u);
  assert.match(mainSource, /Allow local MCP process/u);
  assert.match(mainSource, /\/api\/internal\/desktop\/registry\/mcp-servers/u);
});

test("Desktop Projects register before a task requests workspace access", () => {
  assert.match(mainSource, /async function registerWorkspaceProject/u);
  assert.match(mainSource, /\/api\/internal\/desktop\/projects/u);
  assert.match(mainSource, /my-mate:workspace:projects", async/u);
  assert.match(mainSource, /await registerWorkspaceProject\(project\)/u);
});

test("task reassignment stays behind the trusted Desktop workspace bridge", () => {
  assert.match(mainSource, /my-mate:workspace:move-task/u);
  assert.match(mainSource, /async function bindSessionToWorkspaceProject/u);
  assert.match(mainSource, /options\.access === "sandbox-write" \? "sandbox-write" : "snapshot-read"/u);
  assert.match(mainSource, /projects: publicWorkspaceProjects\(\)/u);
  assert.match(mainSource, /workspace: publicWorkspaceGrant\(\)/u);
  assert.match(preloadSource, /moveTask: \(request\) => ipcRenderer\.invoke\("my-mate:workspace:move-task"/u);
});

test("external Workspace viewers stay capability-scoped and path validated", () => {
  assert.match(preloadSource, /openExternal: \(request\) => ipcRenderer\.invoke\("my-mate:workspace:open-external"/u);
  assert.match(mainSource, /my-mate:workspace:open-external/u);
  assert.match(mainSource, /requireWorkspace\(event, request\)/u);
  assert.match(mainSource, /resolveWithinRoot\(grant\.rootPath, relativePath/u);
  assert.match(mainSource, /\["editor", "explorer", "terminal", "open-with"\]/u);
  assert.match(mainSource, /shell32\.dll,OpenAs_RunDLL/u);
  assert.doesNotMatch(preloadSource, /execFile|spawn|powershell|explorer\.exe/u);
});

test("localhost Workspace previews stay capability-scoped and use the dedicated preview host", () => {
  assert.match(preloadSource, /preview: \(request\) => ipcRenderer\.invoke\("my-mate:workspace:preview"/u);
  assert.match(mainSource, /my-mate:workspace:preview/u);
  assert.match(mainSource, /const ownerTaskId = typeof owner\?\.owner_session_id/u);
  assert.match(mainSource, /findReusablePreview\(\{[\s\S]*?taskId: ownerTaskId/u);
  assert.match(mainSource, /previewSurfaceHost\.create\(\{[\s\S]*?taskId: ownerTaskId/u);
  assert.match(mainSource, /workspacePreviewHost\.start/u);
  assert.match(mainSource, /requireWorkspace\(event, request\)/u);
  assert.match(mainSource, /workspacePreviewHost\.closeAll/u);
  assert.doesNotMatch(preloadSource, /createServer|127\.0\.0\.1|randomBytes/u);
});

test("workspace authorization repairs stale Desktop Project registrations", () => {
  assert.match(mainSource, /bindSessionToWorkspaceProject\(grant, sessionId, \{ access, scope, workspaceId \}\)/u);
  assert.match(mainSource, /async function reconcileWorkspaceProjects/u);
  assert.match(mainSource, /registerWorkspaceProject\(project, \{ refresh: true \}\)/u);
  assert.match(mainSource, /await reconcileWorkspaceProjects\(\)/u);
  assert.match(mainSource, /local_project_root_mismatch/u);
  assert.match(mainSource, /local_project_capability_mismatch/u);
  assert.match(mainSource, /project\.registeredProjectId = null/u);
});

test("Desktop Change Set apply keeps one native confirmation and cancels before the write dispatch", () => {
  const applyHandler = mainSource.match(/ipcMain\.handle\("my-mate:workspace:apply-change-set", async \(event, request\) => \{([\s\S]*?)\n  \}\);/u)?.[1] || "";
  assert.match(applyHandler, /requireWorkspace\(event, request\)/u);
  assert.match(applyHandler, /Apply reviewed workspace changes/u);
  assert.match(applyHandler, /return \{ cancelled: true \}/u);
  assert.match(applyHandler, /desktop\/workspace-change-sets/u);
  assert.match(applyHandler, /request\?\.idempotencyKey/u);
  assert.match(applyHandler, /`desktop:\$\{desktopInstanceId\}:\$\{changeSetId\}`/u);
  assert.match(applyHandler, /idempotency_key: idempotencyKey/u);
  assert.ok(
    applyHandler.indexOf("return { cancelled: true }") < applyHandler.indexOf("desktop/workspace-change-sets"),
    "native Cancel must leave the pending Change Set untouched by avoiding the apply request",
  );
});

test("Desktop notification clicks honor only normalized Studio navigation targets", () => {
  const notificationHandler = mainSource.match(/function openNotificationInbox\(item\) \{([\s\S]*?)\n\}/u)?.[1] || "";
  assert.match(notificationHandler, /item\?\.navigation_target/u);
  assert.match(notificationHandler, /\["orchestrator", "scheduled", "inbox"\]\.includes\(navigationTarget\.nav\)/u);
  assert.match(notificationHandler, /target\.searchParams\.set\("nav", nav\)/u);
  assert.match(notificationHandler, /target\.searchParams\.set\("session", sessionId\)/u);
  assert.match(notificationHandler, /: "inbox"/u);
});

test("application launch stays named, confirmed, and Desktop-attested", () => {
  assert.match(preloadSource, /application: Object\.freeze/u);
  assert.match(preloadSource, /my-mate:application:open/u);
  assert.match(mainSource, /async function openDesktopApplication/u);
  assert.match(mainSource, /Allow My Mate to open/u);
  assert.match(mainSource, /shell:AppsFolder/u);
  assert.match(mainSource, /conversation-actions\/\$\{encodeURIComponent\(actionId\)\}\/result/u);
  assert.doesNotMatch(preloadSource, /execFile|spawn|powershell|explorer\.exe/u);
});

test("Desktop capability rejection is explicitly confirmed and privately attested", () => {
  const approvalHandler = mainSource.replaceAll(String.fromCharCode(13), "").match(/async function approveDesktopCapability\(request\) \{([\s\S]*?)\n\}\n\nasync function configureMcpServer/u)?.[1] || "";
  assert.match(approvalHandler, /request\?\.decision === "reject"/u);
  assert.match(approvalHandler, /Reject action/u);
  assert.match(approvalHandler, /Keep waiting/u);
  assert.match(approvalHandler, /status: "failed"/u);
  assert.match(approvalHandler, /reportDesktopConversationAction\(sessionId, actionId, report\)/u);
});

test("browser session control stays a typed, workspace-scoped bridge", () => {
  assert.match(preloadSource, /browser: Object\.freeze/u);
  for (const channel of ["sessions", "pause", "resume", "close", "revoke-site", "preferences", "set-default-mode"]) {
    assert.ok(preloadSource.includes(`ipcRenderer.invoke("my-mate:browser:${channel}"`), `browser:${channel} must be a named channel`);
  }
  assert.match(preloadSource, /my-mate:browser:event/u);
  assert.match(preloadSource, /openBlocked: \(request\) => ipcRenderer\.invoke\("my-mate:preview:open-blocked"/u);

  // Every task-scoped control resolves the Task through the workspace grant
  // before it touches a browser, and the preference is a trusted-sender call.
  for (const channel of ["sessions", "pause", "resume", "close", "revoke-site"]) {
    const start = mainSource.indexOf(`ipcMain.handle("my-mate:browser:${channel}"`);
    assert.ok(start > 0, `browser:${channel} must be handled in main`);
    const handler = mainSource.slice(start, mainSource.indexOf("\n  });", start) + 6);
    assert.match(handler, /browserControlRequest\(event, request\)/u, `browser:${channel} must require the Task capability`);
  }
  assert.match(mainSource, /const browserControlRequest = \(event, request\) => \{\s*requireWorkspace\(event,/u);
  assert.match(mainSource, /ipcMain\.handle\("my-mate:browser:set-default-mode"[\s\S]*?assertTrustedSender\(event\)/u);
  assert.match(mainSource, /ipcMain\.handle\("my-mate:preview:open-blocked"[\s\S]*?requireWorkspace\(event/u);
  assert.doesNotMatch(preloadSource, /openPath|shell\.openExternal/u);
});
