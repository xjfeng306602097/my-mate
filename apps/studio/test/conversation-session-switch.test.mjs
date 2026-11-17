import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { createAppRenderHarness, createStudioState, indexAppFunctions } from "./helpers/app-render-harness.mjs";

const source = fs.readFileSync(new URL("../src/app.js", import.meta.url), "utf8");

test("terminal workspace refresh closes its stream before opening another connection", () => {
  for (const status of ["completed", "failed", "cancelled"]) {
    let closeCount = 0;
    const state = createStudioState({ selectedSessionId: "terminal", workspaceDetail: { session: { session_id: "terminal", status } } });
    const harness = createAppRenderHarness({
      functions: ["openSessionStream", "canonicalWorkspaceTerminalStatus"],
      exclude: ["closeSessionStream", "getWorkspaceSessionId", "getWorkspaceSelectedRunId"],
      globals: {
        closeSessionStream() { closeCount += 1; },
        getWorkspaceSessionId: (detail) => detail?.session?.session_id,
        getWorkspaceSelectedRunId: () => "",
        EventSource: class { constructor() { throw new Error("Terminal task opened a stream"); } },
      }, state,
    });
    harness.fns.openSessionStream("terminal");
    assert.equal(closeCount, 1, status);
    assert.equal(state.streamStatus, "closed");
  }
});

test("new task composer is not blocked by a background task planning", () => {
  const planningGuard = source.match(/function planningBlocksTaskComposerSend\(\) \{[\s\S]*?\n\}/u)?.[0] || "";
  assert.match(planningGuard, /state\.planning/u);
  assert.match(planningGuard, /state\.selectedSessionId \|\| getWorkspaceSessionId\(state\.workspaceDetail\)/u);
  assert.match(source, /if \(planningBlocksTaskComposerSend\(\) \|\| state\.attachmentSaving\) return;/u);
  assert.match(source, /if \(!planningBlocksTaskComposerSend\(\) && !state\.attachmentSaving && state\.planner\.intent\.trim\(\)\)/u);
});

test("planning guard distinguishes a new task from the active task", () => {
  const getWorkspaceSessionId = (detail) => detail?.session?.session_id || "";
  const newTask = createAppRenderHarness({
    functions: ["planningBlocksTaskComposerSend"],
    globals: { getWorkspaceSessionId },
    state: createStudioState({ planning: true, selectedSessionId: "" }),
  });
  assert.equal(newTask.fns.planningBlocksTaskComposerSend(), false);

  const activeTask = createAppRenderHarness({
    functions: ["planningBlocksTaskComposerSend", "activeConversationForSelectedSession"],
    globals: { getWorkspaceSessionId },
    state: createStudioState({
      planning: true,
      selectedSessionId: "session-1",
      conversationStream: { sessionId: "session-1", completed: false },
    }),
  });
  assert.equal(activeTask.fns.planningBlocksTaskComposerSend(), false);

  const stalePlanning = createAppRenderHarness({
    functions: ["planningBlocksTaskComposerSend", "activeConversationForSelectedSession"],
    globals: { getWorkspaceSessionId },
    state: createStudioState({ planning: true, selectedSessionId: "session-1" }),
  });
  assert.equal(stalePlanning.fns.planningBlocksTaskComposerSend(), true);
});

test("switching tasks detaches the visible conversation socket without cancelling the old turn", () => {
  const switchBlock = source.match(/function prepareWorkspaceSessionChange\(nextSessionId\) \{[\s\S]*?\n\}/u)?.[0] || "";
  assert.match(switchBlock, /detachConversationSocketFromWorkspace\(\)/u);
  assert.doesNotMatch(switchBlock, /closeConversationSocket\(/u);
  assert.match(source, /const conversationSocketsBySession = new Map\(\)/u);
  assert.match(source, /pending = \{ resolve, reject, started: false, sessionId \}/u);
});

test("reattaching a background socket requests its active snapshot without restarting the turn", async () => {
  const socket = { readyState: 1 };
  const replayRequests = [];
  const state = createStudioState({ conversationSocketStatus: "idle", conversationSocketError: "old error" });
  const harness = createAppRenderHarness({
    functions: ["openConversationSocket"],
    exclude: [...indexAppFunctions().keys()].filter(name => name !== "openConversationSocket"),
    state,
    globals: {
      WebSocket: class { static OPEN = 1; constructor() { assert.fail("An existing live socket must be reused"); } },
      conversationSocketsBySession: new Map([["task-a", socket]]),
      conversationSocket: null,
      conversationSocketSessionId: "",
      getConversationEventSequence: () => 42,
      requestConversationReplay: (sessionId, sequence) => { replayRequests.push({ sessionId, sequence }); },
    },
  });
  assert.equal(await harness.fns.openConversationSocket("task-a", { background: true }), socket);
  assert.deepEqual(replayRequests, []);
  assert.equal(await harness.fns.openConversationSocket("task-a"), socket);
  assert.deepEqual(replayRequests, [{ sessionId: "task-a", sequence: 42 }]);
  assert.equal(state.conversationSocketStatus, "open");
  assert.equal(state.conversationSocketError, null);
  assert.equal(await harness.fns.openConversationSocket("task-a"), socket);
  assert.equal(replayRequests.length, 1);
});

test("events from a background task resolve its request without mutating the active task", () => {
  assert.match(
    source,
    /if \(eventSessionId !== conversationSocketSessionId\) \{[\s\S]*?pending\.resolve\(payload\)/u,
  );
  assert.match(source, /handleConversationSocketEvent\(event, sessionId\)/u);
});

test("a background completion refresh cannot reclaim a new task draft", async () => {
  const timers = [];
  const refreshedSessions = [];
  const state = createStudioState({
    selectedSessionId: "",
    workspaceDetail: { session: { session_id: "background-session" } },
    conversationQueue: [],
  });
  const harness = createAppRenderHarness({
    functions: ["scheduleConversationWorkspaceRefresh"],
    exclude: [
      "loadSessionWorkspace",
      "renderTaskWorkspaceSurface",
      "drainConversationQueue",
      "conversationStreamHasDurableReply",
    ],
    globals: {
      window: {
        setTimeout(callback) {
          timers.push(callback);
          return timers.length;
        },
        clearTimeout() {},
      },
      loadSessionWorkspace: async (sessionId) => {
        refreshedSessions.push(sessionId);
        state.workspaceDetail = { session: { session_id: sessionId }, refreshed: true };
      },
      renderTaskWorkspaceSurface() {},
      drainConversationQueue() {},
    },
    state,
  });

  harness.fns.scheduleConversationWorkspaceRefresh("background-session", true);
  assert.deepEqual(timers, []);
  assert.deepEqual(refreshedSessions, []);
  assert.equal(state.selectedSessionId, "");
  assert.equal(state.workspaceDetail.session.session_id, "background-session");
});

test("completion refreshes only apply while their session remains selected", () => {
  const loader = source.match(/async function loadSessionWorkspace\(sessionId, shouldRender = true, options = \{\}\) \{[\s\S]*?\n\}/u)?.[0] || "";
  assert.match(loader, /const requiresSelectedSession = options\?\.requiresSelectedSession === true;/u);
  assert.match(loader, /const ownsSelectedSession = \(\) => !requiresSelectedSession \|\| \(\s*state\.selectedSessionId === sessionId[\s\S]*?workspaceSelectionGeneration/u);
  assert.match(loader, /if \(signal\.aborted \|\| loadSeq !== workspaceLoadSeq \|\| !ownsSelectedSession\(\)\) return;/u);
  assert.match(source, /loadSessionWorkspace\(sessionId, false, \{[\s\S]*?forceFresh: true,[\s\S]*?requiresSelectedSession: true[\s\S]*?\}\)/u);
});

test("reload keeps the session's durable model binding ahead of a historical provider reply", () => {
  const loader = source.match(/async function loadSessionWorkspace\(sessionId, shouldRender = true, options = \{\}\) \{[\s\S]*?\n\}/u)?.[0] || "";
  assert.match(
    loader,
    /const persistedConnectionId = detail\?\.session\?\.metadata\?\.conversation_provider_connection_id \|\| providerContent\?\.provider_connection_id \|\| "";/u,
  );
  assert.match(
    loader,
    /const persistedModel = detail\?\.session\?\.metadata\?\.conversation_model \|\| providerContent\?\.model \|\| "";/u,
  );
});

test("a selected task still receives its completion refresh", async () => {
  const timers = [];
  const refreshedSessions = [];
  const state = createStudioState({
    selectedSessionId: "active-session",
    workspaceDetail: { session: { session_id: "active-session" } },
    conversationQueue: [],
  });
  const harness = createAppRenderHarness({
    functions: ["scheduleConversationWorkspaceRefresh"],
    exclude: [
      "loadSessionWorkspace",
      "renderTaskWorkspaceSurface",
      "drainConversationQueue",
      "conversationStreamHasDurableReply",
    ],
    globals: {
      window: {
        setTimeout(callback) {
          timers.push(callback);
          return timers.length;
        },
        clearTimeout() {},
      },
      loadSessionWorkspace: async (sessionId, shouldRender, options) => {
        refreshedSessions.push({ sessionId, shouldRender, options });
        state.workspaceDetail = { session: { session_id: sessionId }, refreshed: true };
      },
      renderTaskWorkspaceSurface() {},
      drainConversationQueue() {},
    },
    state,
  });

  harness.fns.scheduleConversationWorkspaceRefresh("active-session", true);
  assert.equal(timers.length, 1);
  timers[0]();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(refreshedSessions.length, 1);
  assert.equal(refreshedSessions[0].sessionId, "active-session");
  assert.equal(refreshedSessions[0].shouldRender, false);
  assert.equal(refreshedSessions[0].options.forceFresh, true);
  assert.equal(refreshedSessions[0].options.requiresSelectedSession, true);
  assert.equal(state.workspaceDetail.refreshed, true);
  assert.equal(state.selectedSessionId, "active-session");
});

test("a superseded send cannot surface its failure in the newly selected task", () => {
  assert.match(
    source,
    /const ownsVisibleRequest = ownsTaskConversationRequest\(sessionId, requestId, selectionGeneration\)[\s\S]*?if \(ownsVisibleRequest\) state\.planner\.error/u,
  );
});
