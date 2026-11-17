const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const desktopRoot = path.resolve(__dirname, "..");
const mainSource = fs.readFileSync(path.join(desktopRoot, "electron", "main.cjs"), "utf8");
const preloadSource = fs.readFileSync(path.join(desktopRoot, "electron", "preload.cjs"), "utf8");

test("Workspace reference IPC stays behind the typed capability-scoped Desktop bridge", () => {
  assert.match(preloadSource, /references: \(request\) => ipcRenderer\.invoke\("my-mate:workspace:references", request\)/u);
  assert.match(mainSource, /ipcMain\.handle\("my-mate:workspace:references"[\s\S]*?requireWorkspace\(event, request\)/u);
  assert.match(mainSource, /createWorkspaceReferenceIndex\(\{[\s\S]*?capabilityId: grant\.capabilityId[\s\S]*?workspaceRoot: grant\.rootPath/u);
});

test("Workspace reference scans are cancelled on capability changes and refreshes are coalesced", () => {
  assert.match(mainSource, /workspaceReferenceIndexState\?\.controller\.abort\(\)/u);
  assert.match(mainSource, /if \(!state\.refreshPromise\)/u);
  assert.match(mainSource, /workspaceGrant\?\.capabilityId !== grant\.capabilityId/u);
});
