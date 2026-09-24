import assert from "node:assert/strict";
import test from "node:test";
import {
  groupWorkspaceTasks,
  reassignSessionProjectMetadata,
} from "../src/workspace-task-tree-model.js";
import { createAppRenderHarness, createStudioState, indexAppFunctions } from "./helpers/app-render-harness.mjs";

const projects = [
  { projectId: "local-a", registeredProjectId: "project-a", name: "Alpha", rootPath: "C:/alpha" },
  { projectId: "local-b", registeredProjectId: "project-b", name: "Beta", rootPath: "C:/beta" },
];
const sessions = [
  { session_id: "session-a", metadata: { local_project_id: "project-a" } },
  { session_id: "session-b", metadata: { local_project_id: "project-b" } },
  { session_id: "session-old", metadata: {} },
];
const missions = [
  { session_id: "session-a", title: "Translate report", status: "draft" },
  { session_id: "session-b", title: "Build spreadsheet", status: "running" },
  { session_id: "session-old", title: "Legacy task", status: "draft" },
];

test("groups tasks beneath their registered Desktop Workspace", () => {
  const result = groupWorkspaceTasks({ projects, sessions, missions });
  assert.deepEqual(result.groups.map((group) => group.tasks.map((task) => task.session_id)), [
    ["session-a"],
    ["session-b"],
  ]);
  assert.deepEqual(result.unassigned.map((task) => task.session_id), ["session-old"]);
});

test("keeps a parent Workspace when its child task matches search", () => {
  const result = groupWorkspaceTasks({ projects, sessions, missions, query: "spreadsheet" });
  assert.deepEqual(result.groups.map((group) => group.project.projectId), ["local-b"]);
  assert.deepEqual(result.groups[0].tasks.map((task) => task.session_id), ["session-b"]);
  assert.equal(result.unassigned.length, 0);
});

test("matching a Workspace name keeps all of its tasks visible", () => {
  const result = groupWorkspaceTasks({ projects, sessions, missions, query: "alpha" });
  assert.deepEqual(result.groups.map((group) => group.project.projectId), ["local-a"]);
  assert.deepEqual(result.groups[0].tasks.map((task) => task.session_id), ["session-a"]);
});

test("regroups a task after its durable Project association changes", () => {
  const reassignedSessions = sessions.map((session) =>
    session.session_id === "session-a"
      ? { ...session, metadata: { ...session.metadata, local_project_id: "project-b" } }
      : session,
  );
  const result = groupWorkspaceTasks({ projects, sessions: reassignedSessions, missions });
  assert.deepEqual(result.groups[0].tasks, []);
  assert.deepEqual(
    result.groups[1].tasks.map((task) => task.session_id),
    ["session-a", "session-b"],
  );
});

test("patches only Project metadata after a durable task reassignment", () => {
  const session = { session_id: "session-a", title: "Keep me", metadata: { retained: true } };
  const updated = reassignSessionProjectMetadata(session, {
    task_workspace_id: "task-workspace-b",
    output_relative_path: "deliverables",
    project: { project_id: "project-b" },
  });
  assert.deepEqual(updated, {
    session_id: "session-a",
    title: "Keep me",
    metadata: {
      retained: true,
      local_project_id: "project-b",
      task_workspace_id: "task-workspace-b",
      task_output_relative_path: "deliverables",
    },
  });
  assert.notEqual(updated, session);
});

test("task creation refresh waits for the workspace binding before inventory load", async () => {
  const source = await (await import("node:fs/promises")).readFile(new URL("../src/app.js", import.meta.url), "utf8");
  assert.match(
    source,
    /workspaceRefreshPromise = workspaceBindingPromise\s*\.then\(refreshWorkspaceInventory, refreshWorkspaceInventory\)/u,
  );
});

test("new task entry does not start its turn before Desktop binding completes", async () => {
  const events = [];
  let resolveBinding;
  const binding = new Promise((resolve) => { resolveBinding = resolve; });
  const state = createStudioState({
    selectedSessionId: "",
    planner: {
      intent: "Create the assigned task",
      templateLocked: false,
      executionRouteMode: "auto",
      templateId: "",
      conversationProviderConnectionId: "connection",
      conversationModel: "model",
    },
    product: { autonomyMode: "assisted" },
    desktop: {
      available: true,
      loading: false,
      workspace: { capabilityId: "capability", name: "hichenai" },
    },
    pendingConversationFiles: [],
    attachmentSaving: false,
  });
  const extracted = [
    "sendOrchestratorMessage",
    "taskComposerScopeKey",
    "ownsTaskConversationRequest",
    "moveNewTaskComposerContinuityToSession",
    "readPersistedConversationQueue",
    "conversationQueueStorageKey",
  ];
  const excluded = [...indexAppFunctions().keys()].filter((name) => !extracted.includes(name));
  const harness = createAppRenderHarness({
    functions: ["sendOrchestratorMessage"],
    exclude: excluded,
    globals: {
      workspaceSelectionGeneration: 0,
      taskComposerContinuityByScope: new Map(),
      ownsTaskWorkspaceSelection: (sessionId, generation) =>
        state.selectedSessionId === sessionId && generation === 0,
      desktopHost: { workspace: {} },
      activeConversationForSelectedSession: () => false,
      conversationQueueForSession: () => [],
      planningBlocksTaskComposerSend: () => false,
      parseWorkflowCommand: () => null,
      saveTaskComposerContinuity: () => {},
      getSelectedConversationTarget: () => ({ connection: { connection_id: "connection" }, model: "model" }),
      workspaceMentionFiles: () => [],
      taskExecutionRouteRequest: () => ({ mode: "auto" }),
      request: async (path) => path === "/api/sessions"
        ? { session: { session_id: "new-task" }, conversation_deferred: true }
        : { items: [] },
      ensureDesktopWorkspaceBinding: () => binding,
      sendConversationSocketTurn: async (sessionId) => {
        events.push(["turn", sessionId]);
      },
      loadMissions: async () => {},
      loadSessions: async () => {},
      loadWorkspaceTaskInventory: async () => {},
      loadSessionWorkspace: async () => {},
      loadInbox: async () => {},
      render: () => {},
      renderTaskWorkspaceSurface: () => {},
      conversationSocketAuth: () => ({}),
      crypto: { randomUUID: () => "request-id" },
    },
    state,
  });

  const send = harness.fns.sendOrchestratorMessage();
  for (let attempt = 0; attempt < 8 && harness.state.selectedSessionId !== "new-task"; attempt += 1) {
    await Promise.resolve();
  }
  assert.equal(harness.state.selectedSessionId, "new-task");
  assert.deepEqual(events, []);
  harness.state.selectedSessionId = "existing-task";
  resolveBinding();
  await send;
  assert.deepEqual(events, [["turn", "new-task"]]);
  assert.equal(harness.state.selectedSessionId, "existing-task");
});
