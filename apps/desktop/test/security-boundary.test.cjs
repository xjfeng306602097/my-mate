const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const mainSource = fs.readFileSync(path.join(__dirname, "..", "electron", "main.cjs"), "utf8");
const preloadSource = fs.readFileSync(path.join(__dirname, "..", "electron", "preload.cjs"), "utf8");
const startupSource = fs.readFileSync(path.join(__dirname, "..", "electron", "startup.html"), "utf8");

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

test("Electron injects a restrictive CSP into the privileged Studio origin", () => {
  assert.match(mainSource, /webRequest\.onHeadersReceived/u);
  assert.match(mainSource, /Content-Security-Policy/u);
  assert.match(mainSource, /default-src 'self'/u);
  assert.match(mainSource, /object-src 'none'/u);
  assert.match(mainSource, /frame-ancestors 'none'/u);
});

test("Desktop launch reuses and reveals the existing Studio window", () => {
  assert.match(mainSource, /app\.requestSingleInstanceLock\(\)/u);
  assert.match(mainSource, /app\.on\("second-instance"/u);
  assert.match(mainSource, /function revealMainWindow\(\)/u);
  assert.match(mainSource, /mainWindow\.isMinimized\(\)\) mainWindow\.restore\(\)/u);
  assert.match(mainSource, /mainWindow\.focus\(\)/u);
  assert.match(mainSource, /app\.on\("activate"/u);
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
  const approvalHandler = mainSource.match(/async function approveDesktopCapability\(request\) \{([\s\S]*?)\n\}\n\nasync function configureMcpServer/u)?.[1] || "";
  assert.match(approvalHandler, /request\?\.decision === "reject"/u);
  assert.match(approvalHandler, /Reject action/u);
  assert.match(approvalHandler, /Keep waiting/u);
  assert.match(approvalHandler, /status: "failed"/u);
  assert.match(approvalHandler, /reportDesktopConversationAction\(sessionId, actionId, report\)/u);
});
