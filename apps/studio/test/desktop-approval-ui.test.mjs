import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAppRenderHarness } from "./helpers/app-render-harness.mjs";

const testRoot = path.dirname(fileURLToPath(import.meta.url));
const appSource = fs.readFileSync(path.join(testRoot, "..", "src", "app.js"), "utf8");

for (const capability_id of ["browser_navigate", "browser_snapshot", "browser_close"]) {
  for (const risk_level of ["T0", "T1"]) test(`Web observer does not turn read-only ${capability_id} (${risk_level}) execution into a phantom approval`, async () => {
    const state = {};
    const harness = createAppRenderHarness({
      functions: ["handleConversationDesktopAction"], state,
      exclude: ["renderTaskWorkspaceSurface", "openConversationSocket", "scheduleConversationSocketReconnect"],
      globals: { desktopHost: null, renderTaskWorkspaceSurface() {}, openConversationSocket() { assert.fail("Web cannot attest Desktop execution"); } },
    });
    await harness.fns.handleConversationDesktopAction({ action_type: "capability.execute", risk_level, capability_id, session_id: "parent", action_session_id: "child" });
    assert.equal(state.pendingDesktopAction, undefined);
    assert.equal(state.conversationSocketError, undefined);
  });
}

test("Web Studio preserves Desktop approval state without sending a fake result", async () => {
  const state = {};
  const payload = { action_type: "capability.execute", session_id: "parent", action_session_id: "child" };
  const harness = createAppRenderHarness({
    functions: ["handleConversationDesktopAction"], state,
    exclude: ["renderTaskWorkspaceSurface", "openConversationSocket", "scheduleConversationSocketReconnect"],
    globals: { desktopHost: null, renderTaskWorkspaceSurface() {}, openConversationSocket() { assert.fail("Web must not send a Desktop result"); } },
  });
  await harness.fns.handleConversationDesktopAction(payload);
  assert.equal(state.pendingDesktopAction, payload);
  assert.match(state.conversationSocketError, /authorization in My Mate Desktop/u);
});

test("Task guidance exposes a durable Desktop approval handoff and Desktop actions", () => {
  assert.match(appSource, /approval\.source === "conversation_action" && approval\.desktop_required/u);
  assert.match(appSource, /Desktop approval required/u);
  assert.match(appSource, /data-action="copy-desktop-task-link"/u);
  assert.match(appSource, /data-action="approve-approval"/u);
  assert.match(appSource, /data-action="reject-approval"/u);
});

test("Desktop actions preserve their child action session while replying through the parent task session", async () => {
  let action, replySession, reply;
  const harness = createAppRenderHarness({
    functions: ["handleConversationDesktopAction"], state: {},
    exclude: ["renderTaskWorkspaceSurface", "openConversationSocket", "scheduleConversationSocketReconnect"],
    globals: {
      desktopHost: { capability: { execute: async args => { action = args; return { ok: true }; } } },
      renderTaskWorkspaceSurface() {},
      openConversationSocket: async sessionId => { replySession = sessionId; return { send: raw => { reply = JSON.parse(raw); } }; },
    },
  });
  await harness.fns.handleConversationDesktopAction({ action_type: "capability.execute", session_id: "parent", action_session_id: "child", action_id: "action-1" });
  assert.equal(action.sessionId, "child");
  assert.equal(replySession, "parent");
  assert.equal(reply.type, "conversation.desktop_result");
});
