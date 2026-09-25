import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const testRoot = path.dirname(fileURLToPath(import.meta.url));
const appSource = fs.readFileSync(path.join(testRoot, "..", "src", "app.js"), "utf8");

test("Web Studio preserves Desktop approval state without sending a fake result", () => {
  const handler = appSource.match(/async function handleConversationDesktopAction\(payload\) \{([\s\S]*?)\n\}\n\nasync function handleConversationSocketEvent/u)?.[1] || "";
  assert.ok(handler);
  const webOnlyBranch = handler.match(/if \(!desktopHost\) \{([\s\S]*?)\n  \}/u)?.[1] || "";
  assert.match(webOnlyBranch, /state\.pendingDesktopAction = payload/u);
  assert.match(webOnlyBranch, /waiting for one-time approval in My Mate Desktop/u);
  assert.match(webOnlyBranch, /return;/u);
  assert.doesNotMatch(webOnlyBranch, /conversation\.desktop_result|socket\.send/u);
});

test("Task guidance exposes a durable Desktop approval handoff and Desktop actions", () => {
  assert.match(appSource, /approval\.source === "conversation_action" && approval\.desktop_required/u);
  assert.match(appSource, /Desktop approval required/u);
  assert.match(appSource, /data-action="copy-desktop-task-link"/u);
  assert.match(appSource, /data-action="approve-approval"/u);
  assert.match(appSource, /data-action="reject-approval"/u);
});

test("Desktop actions preserve their child action session while replying through the parent task session", () => {
  const handler = appSource.match(/async function handleConversationDesktopAction\(payload\) \{([\s\S]*?)\n\}\n\nasync function handleConversationSocketEvent/u)?.[1] || "";
  assert.match(handler, /const actionSessionId = payload\.action_session_id \|\| payload\.session_id \|\| ""/u);
  assert.match(handler, /desktopHost\.capability\.execute\(\{[\s\S]*?sessionId: actionSessionId/u);
  assert.match(handler, /openConversationSocket\(payload\.session_id \|\| conversationSocketSessionId\)/u);
});
