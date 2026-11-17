import assert from "node:assert/strict";
import test from "node:test";

import { createAppRenderHarness, createStudioState, indexAppFunctions } from "./helpers/app-render-harness.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

function handlerHarness(functionName, state, globals) {
  const keep = new Set([
    functionName,
    "ownsTaskWorkspaceSelection",
    "ownsTaskConversationRequest",
  ]);
  const exclude = [...indexAppFunctions().keys()].filter((name) => !keep.has(name));
  return createAppRenderHarness({
    functions: [functionName],
    exclude,
    state,
    globals: {
      workspaceSelectionGeneration: 0,
      crypto: { randomUUID: () => "request-a" },
      render() {},
      renderTaskWorkspaceSurface() {},
      ...globals,
    },
  });
}

function foregroundB(state, sandbox) {
  sandbox.workspaceSelectionGeneration = 1;
  state.selectedSessionId = "task-b";
  state.workspaceDetail = { session: { session_id: "task-b" }, task_workspace: { project: { project_id: "project-b" } } };
  state.desktop.workspace = { projectId: "project-b" };
  state.planner.intent = "B draft survives";
  state.planner.error = "B error survives";
  state.error = "B request error survives";
  state.planning = true;
  state.conversationStream = { requestId: "request-b", sessionId: "task-b", completed: false };
}

function guardedWorkspaceLoader(state, sandbox, calls) {
  return async (sessionId, _shouldRender, options = {}) => {
    calls.push({ sessionId, options });
    if (
      options.requiresSelectedSession !== true ||
      state.selectedSessionId !== sessionId ||
      sandbox.workspaceSelectionGeneration !== options.selectionGeneration
    ) {
      return;
    }
    state.workspaceDetail = { session: { session_id: sessionId }, task_workspace: { project: { project_id: `project-${sessionId}` } } };
    state.desktop.workspace = { projectId: `project-${sessionId}` };
  };
}

test("a disconnected send retains its partial response while the socket reconnects", async () => {
  const state = createStudioState({
    selectedSessionId: "task-a",
    workspaceDetail: { session: { session_id: "task-a" } },
    planner: { intent: "A request", templateLocked: false, executionRouteMode: "auto", templateId: "" },
    desktop: { available: false },
    pendingConversationFiles: [],
  });
  const harness = handlerHarness("sendOrchestratorMessage", state, {
    activeConversationForSelectedSession: () => false,
    conversationQueueForSession: () => [],
    planningBlocksTaskComposerSend: () => false,
    parseWorkflowCommand: () => null,
    saveTaskComposerContinuity() {},
    taskComposerContinuityByScope: new Map(),
    taskComposerScopeKey: (sessionId) => `session:${sessionId}`,
    getSelectedConversationTarget: () => ({ connection: { connection_id: "connection-a" }, model: "model-a" }),
    workspaceMentionFiles: () => [],
    sendConversationSocketTurn: async () => {
      state.conversationStream.text = "Visible partial response";
      throw Object.assign(new Error("Conversation stream connection closed."), { uncertain: true, started: true });
    },
    loadSessionWorkspace: async () => {},
  });
  await harness.fns.sendOrchestratorMessage();
  assert.equal(state.planner.error, "Conversation stream connection closed.");
  assert.equal(state.conversationStream.text, "Visible partial response");
  assert.ok(state.conversationStream.requestId);
});

  for (const outcome of ["success", "failure", "cancelled"]) {
  test(`a ${outcome} send from A cannot overwrite a sent B task`, async () => {
    const turn = deferred();
    // The handler is allowed to abandon a superseded turn before attaching to
    // its transport promise. Keep the fixture rejection observed in that
    // ownership case so the test runner does not report an unrelated
    // unhandled rejection after the assertion completes.
    turn.promise.catch(() => {});
    const loads = [];
    const state = createStudioState({
      selectedSessionId: "task-a",
      planner: { intent: "A request", templateLocked: false, executionRouteMode: "auto", templateId: "" },
      product: { autonomyMode: "assisted" },
      desktop: { available: false, workspace: { projectId: "project-a" } },
      pendingConversationFiles: [],
      attachmentSaving: false,
    });
    let harness;
    harness = handlerHarness("sendOrchestratorMessage", state, {
      activeConversationForSelectedSession: () => false,
      conversationQueueForSession: () => [],
      planningBlocksTaskComposerSend: () => false,
      parseWorkflowCommand: () => null,
      saveTaskComposerContinuity: () => {},
      getSelectedConversationTarget: () => ({ connection: { connection_id: "connection-a" }, model: "model-a" }),
      workspaceMentionFiles: () => [],
      sendConversationSocketTurn: () => turn.promise,
      loadMissions: async () => {},
      loadSessions: async () => {},
      loadWorkspaceTaskInventory: async () => {},
      loadInbox: async () => {},
      loadSessionWorkspace: guardedWorkspaceLoader(state, null, loads),
    });
    harness.sandbox.loadSessionWorkspace = guardedWorkspaceLoader(state, harness.sandbox, loads);

    const running = harness.fns.sendOrchestratorMessage();
    await Promise.resolve();
    foregroundB(state, harness.sandbox);
    if (outcome === "success") turn.resolve();
    else {
      const error = new Error(`${outcome} A`);
      if (outcome === "cancelled") error.started = true;
      turn.reject(error);
    }
    await running;

    assert.equal(state.selectedSessionId, "task-b");
    assert.equal(state.workspaceDetail.session.session_id, "task-b");
    assert.equal(state.desktop.workspace.projectId, "project-b");
    assert.equal(state.planner.intent, "B draft survives");
    assert.equal(state.planner.error, "B error survives");
    assert.equal(state.error, "B request error survives");
    assert.equal(state.planning, true);
    assert.equal(state.conversationStream.requestId, "request-b");
    assert.ok(loads.every(({ options }) => options.requiresSelectedSession === true));
    assert.ok(loads.every(({ options }) => options.selectionGeneration === 0));
  });
}

for (const outcome of ["success", "failure", "cancelled"]) {
  test(`a ${outcome} resume from A cannot overwrite a new B draft`, async () => {
    const turn = deferred();
    turn.promise.catch(() => {});
    const loads = [];
    const state = createStudioState({
      selectedSessionId: "task-a",
      workspaceDetail: { session: { session_id: "task-a" } },
      planner: { intent: "A draft" },
      desktop: { workspace: { projectId: "project-a" } },
    });
    let harness;
    harness = handlerHarness("resumeLatestTaskInstruction", state, {
      getWorkspaceSessionId: (detail) => detail?.session?.session_id || "",
      resolvePendingTaskAgentDagGate: async () => false,
      getConversationTargets: () => [],
      getSelectedConversationTarget: () => ({ connection: { connection_id: "connection-a" }, model: "model-a" }),
      getTaskConversationTarget: () => null,
      sendConversationSocketTurn: () => turn.promise,
      loadMissions: async () => {},
      loadSessions: async () => {},
      loadInbox: async () => {},
      loadSessionWorkspace: guardedWorkspaceLoader(state, null, loads),
    });
    harness.sandbox.loadSessionWorkspace = guardedWorkspaceLoader(state, harness.sandbox, loads);

    const running = harness.fns.resumeLatestTaskInstruction();
    await Promise.resolve();
    foregroundB(state, harness.sandbox);
    if (outcome === "success") turn.resolve();
    else {
      const error = new Error(`${outcome} A`);
      if (outcome === "cancelled") error.started = true;
      turn.reject(error);
    }
    await running;

    assert.equal(state.selectedSessionId, "task-b");
    assert.equal(state.workspaceDetail.session.session_id, "task-b");
    assert.equal(state.desktop.workspace.projectId, "project-b");
    assert.equal(state.planner.intent, "B draft survives");
    assert.equal(state.planner.error, "B error survives");
    assert.equal(state.error, "B request error survives");
    assert.equal(state.planning, true);
    assert.equal(state.conversationStream.requestId, "request-b");
    assert.ok(loads.every(({ options }) => options.requiresSelectedSession === true));
    assert.ok(loads.every(({ options }) => options.selectionGeneration === 0));
  });
}

test("resume no-target and resolved-gate paths complete without a requestId ReferenceError", async () => {
  for (const scenario of ["no-target", "gate-resolved"]) {
    const state = createStudioState({
      selectedSessionId: "task-a",
      workspaceDetail: { session: { session_id: "task-a" } },
    });
    const loads = [];
    let harness;
    harness = handlerHarness("resumeLatestTaskInstruction", state, {
      getWorkspaceSessionId: (detail) => detail?.session?.session_id || "",
      resolvePendingTaskAgentDagGate: async () => scenario === "gate-resolved",
      getConversationTargets: () => [],
      getSelectedConversationTarget: () => null,
      getTaskConversationTarget: () => null,
      loadMissions: async () => {},
      loadSessions: async () => {},
      loadInbox: async () => {},
      loadSessionWorkspace: guardedWorkspaceLoader(state, null, loads),
    });
    harness.sandbox.loadSessionWorkspace = guardedWorkspaceLoader(state, harness.sandbox, loads);

    await assert.doesNotReject(harness.fns.resumeLatestTaskInstruction());
    assert.equal(state.planning, false, scenario);
    assert.equal(state.conversationStream, null, scenario);
    if (scenario === "no-target") {
      assert.equal(state.error, "Choose or verify a conversation model in Settings first.");
    } else {
      assert.equal(loads.length, 1);
      assert.equal(loads[0].options.requiresSelectedSession, true);
    }
  }
});
