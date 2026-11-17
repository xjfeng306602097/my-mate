import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { browserRuntimeContext, updateBrowserRuntimeState } from "../src/browser-runtime-state.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { resetTestRoot, TEST_ROOT } from "./helpers.js";

test("browser heartbeat proves availability, filters task ownership and expires", () => {
  resetTestRoot();
  const rootPath = path.join(TEST_ROOT, "browser-heartbeat");
  fs.mkdirSync(rootPath, { recursive: true });
  registerWorkspaceBinding({ workspaceId: "default", sessionId: "heartbeat-task", desktopInstanceId: "desktop-browser-heartbeat", capabilityId: "cap-heartbeat-browser", rootPath, access: "snapshot-read", scope: "session" });
  const now = Date.now();
  assert.equal(browserRuntimeContext("heartbeat-task", now).reason, "desktop_browser_not_reported");
  updateBrowserRuntimeState("desktop-browser-heartbeat", "runtime-browser", [{ browser_session_id: "browser-one", owner_task_id: "heartbeat-task", url: "https://user:secret@example.com/board?token=secret", active_tab_id: "main", paused: true, shared_surface: true, tabs: [] }, { owner_task_id: "other-task", browser_session_id: "wrong" }], now);
  const context = browserRuntimeContext("heartbeat-task", now);
  assert.equal(context.available, true);
  assert.equal(context.sessions.length, 1);
  assert.equal(context.sessions[0].control_owner, "user");
  assert.equal(context.sessions[0].url, "https://example.com/board");
  assert.equal(browserRuntimeContext("heartbeat-task", now + 46_000).reason, "desktop_heartbeat_timeout");
  assert.equal(browserRuntimeContext("other-task", now).available, false);
});
