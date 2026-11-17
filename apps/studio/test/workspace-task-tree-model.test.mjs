import assert from "node:assert/strict";
import test from "node:test";
import {
  groupWorkspaceTasks,
  reassignSessionProjectMetadata,
} from "../src/workspace-task-tree-model.js";
import { createAppRenderHarness, createStudioState, indexAppFunctions } from "./helpers/app-render-harness.mjs";
import { upsertTaskInventoryMission } from "../src/task-workspace-model.js";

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

test("new task stays listed while binding and model work are pending and after a background failure", async () => {
  const events = [];
  let resolveBinding;
  let rejectTurn;
  let turnStarted = false;
  const binding = new Promise((resolve) => { resolveBinding = resolve; });
  const turn = new Promise((resolve, reject) => { rejectTurn = reject; });
  const createdSession = { session_id: "new-task", title: "Create the assigned task", metadata: {} };
  const backgroundSession = { session_id: "existing-task", status: "running", metadata: { local_project_id: "project-a" } };
  const state = createStudioState({
    missions: [backgroundSession],
    workspaceMissions: [backgroundSession],
    sessions: [backgroundSession],
    workspaceSessions: [backgroundSession],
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
    "syncTaskInventoryMission",
    "applyTaskProjectReassignment",
    "patchWorkspaceDetailProject",
  ];
  const excluded = [...indexAppFunctions().keys()].filter((name) => !extracted.includes(name));
  const harness = createAppRenderHarness({
    functions: ["sendOrchestratorMessage", "applyTaskProjectReassignment"],
    exclude: excluded,
    globals: {
      workspaceSelectionGeneration: 0,
      sessionWorkspaceCache: new Map(),
      upsertTaskInventoryMission,
      reassignSessionProjectMetadata,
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
        ? { session: createdSession, conversation_deferred: true }
        : { items: [] },
      ensureDesktopWorkspaceBinding: () => binding,
      sendConversationSocketTurn: async (sessionId) => {
        events.push(["turn", sessionId]);
        turnStarted = true;
        await turn;
      },
      loadMissions: async () => {},
      loadSessions: async () => {},
      loadWorkspaceTaskInventory: async () => { events.push(["inventory"]); },
      loadSessionWorkspace: async () => {},
      loadInbox: async () => {},
      render: () => {},
      renderDesktopWorkspaceTreeSurface: () => { events.push(["sidebar"]); },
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
  for (const inventory of [state.missions, state.workspaceMissions, state.sessions, state.workspaceSessions]) {
    assert.equal(inventory[0].session_id, "new-task", "Created tasks must be visible before workspace authorization or the model completes");
    assert.equal(inventory[1], backgroundSession);
  }
  assert.deepEqual(events, [["sidebar"]]);
  harness.state.selectedSessionId = "existing-task";
  harness.fns.applyTaskProjectReassignment("new-task", { task_workspace: {
    project: { project_id: "project-b" }, task_workspace_id: "task-workspace-b", output_relative_path: "deliverables",
  } });
  resolveBinding();
  for (let attempt = 0; attempt < 8 && !turnStarted; attempt += 1) await Promise.resolve();
  assert.equal(turnStarted, true);
  const grouped = groupWorkspaceTasks({ projects, sessions: state.workspaceSessions, missions: state.workspaceMissions });
  assert.deepEqual(grouped.groups[1].tasks.map(task => task.session_id), ["new-task"]);
  assert.equal(grouped.unassigned.length, 0);
  rejectTurn(new Error("Provider unavailable"));
  await send;
  assert.deepEqual(events, [["sidebar"], ["turn", "new-task"]]);
  assert.equal(state.workspaceSessions[0].metadata.local_project_id, "project-b");
  assert.equal(state.workspaceMissions[0].session_id, "new-task");
  assert.equal(state.planner.error, null);
  assert.equal(harness.state.selectedSessionId, "existing-task");
});

for (const refreshFails of [false, true]) test(`Desktop authorization publishes its project before catalog refresh (fails: ${refreshFails})`, async () => {
  const session = { session_id: "new-task", metadata: { retained: true } };
  const detail = { session };
  const cache = new Map([["new-task:default", { detail }]]);
  const taskWorkspace = { project: { project_id: "project-b" }, task_workspace_id: "task-workspace-b", output_relative_path: "deliverables" };
  const binding = { status: "active", access: "snapshot-read", display_name: "Beta" };
  const authorizations = [];
  let refreshes = 0;
  const state = createStudioState({
    activeNav: "orchestrator", sessions: [session], workspaceSessions: [session], workspaceDetail: detail,
    security: { workspaceId: "default" }, desktop: { workspace: { capabilityId: "current-project" } },
  });
  const functions = ["ensureDesktopWorkspaceBinding", "applyTaskProjectReassignment", "patchWorkspaceDetailProject"];
  const harness = createAppRenderHarness({ functions,
    exclude: [...indexAppFunctions().keys()].filter(name => !functions.includes(name)), state, globals: {
      sessionWorkspaceCache: cache, reassignSessionProjectMetadata, request: async () => ({ binding: null }),
      renderDesktopWorkspaceTreeSurface: () => { refreshes += 1; },
      desktopHost: { workspace: {
        authorize: async input => { authorizations.push(input); return { binding, task_workspace: taskWorkspace }; },
        ...(refreshFails ? { projects: async () => { throw new Error("Project catalog unavailable"); } } : {}),
      } },
    } });
  const authorize = harness.fns.ensureDesktopWorkspaceBinding("new-task", "snapshot-read", false, { capabilityId: "original-project" });
  if (refreshFails) await assert.rejects(authorize, /Project catalog unavailable/);
  else assert.equal(await authorize, binding);
  assert.equal(authorizations[0].capabilityId, "original-project");
  for (const item of [state.sessions[0], state.workspaceSessions[0], state.workspaceDetail.session, cache.get("new-task:default").detail.session]) {
    assert.equal(item.metadata.local_project_id, "project-b");
    assert.equal(item.metadata.retained, true);
  }
  assert.equal(state.workspaceDetail.workspace_binding, binding);
  assert.equal(refreshes, 1);
});
