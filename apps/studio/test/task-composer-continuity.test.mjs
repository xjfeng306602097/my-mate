import { synchronizeQueue } from "../src/conversation-queue-client.js";
import assert from "node:assert/strict";
import test from "node:test";

import { createWorkspaceMentionComposer } from "../src/workspace-mention-model.js";
import { createAppRenderHarness, createStudioState, indexAppFunctions } from "./helpers/app-render-harness.mjs";

const names = [...indexAppFunctions().keys()];

function continuityHarness(functions, state, globals = {}) {
  const keep = new Set(functions);
  return createAppRenderHarness({
    functions,
    exclude: names.filter((name) => !keep.has(name)),
    state,
    globals: {
      synchronizeQueue,
      taskComposerContinuityByScope: new Map(),
      conversationQueueDrainingSessions: new Set(),
      conversationQueueRecoveryAttempts: new Map(),
      createWorkspaceMentionComposer,
      getWorkspaceSessionId: (detail) => detail?.session?.session_id || "",
      workspaceSelectionGeneration: 0,
      workspaceLoadSeq: 0,
      workspaceLoadController: null,
      closeSessionStream() {},
      resetWorkspaceDrilldownState() {},
      detachConversationSocketFromWorkspace() {},
      resetWorkspaceMentionComposer() {},
      workspaceReviewController: { resetForTaskSwitch() {} },
      activeConversationForSession: () => null,
      drainConversationQueue() {},
      ...globals,
    },
  });
}

test("task switches restore each session's draft, pending files, references, and queue", () => {
  const state = createStudioState({
    selectedSessionId: "task-a",
    workspaceDetail: { session: { session_id: "task-a" } },
    planner: { intent: "A draft" },
    conversationQueueSessionId: "task-a",
    conversationQueue: [{ queue_id: "a-queue", request_id: "a-request", content: "A queued" }],
    pendingConversationFiles: [{ name: "a.txt" }],
    workspaceMentions: {
      composer: createWorkspaceMentionComposer([{ type: "workspace-file", relativePath: "a.md" }]),
      selectionCapabilityId: "cap-a",
    },
    artifactPreview: {},
  });
  const harness = continuityHarness([
    "prepareWorkspaceSessionChange",
    "saveTaskComposerContinuity",
    "restoreTaskComposerContinuity",
    "taskComposerScopeKey",
    "conversationQueueStorageKey",
    "readPersistedConversationQueue",
    "persistConversationQueue",
  ], state);

  harness.fns.prepareWorkspaceSessionChange("task-b");
  state.selectedSessionId = "task-b";
  state.planner.intent = "B draft";
  state.pendingConversationFiles = [{ name: "b.txt" }];
  state.workspaceMentions.composer = createWorkspaceMentionComposer([{ type: "workspace-file", relativePath: "b.md" }]);
  state.conversationQueueSessionId = "task-b";
  state.conversationQueue = [{ queue_id: "b-queue", request_id: "b-request", content: "B queued" }];

  harness.fns.prepareWorkspaceSessionChange("task-a");
  state.selectedSessionId = "task-a";

  assert.equal(state.planner.intent, "A draft");
  assert.deepEqual(Array.from(state.pendingConversationFiles, (file) => file.name), ["a.txt"]);
  assert.deepEqual(Array.from(state.workspaceMentions.composer.parts, (part) => part.relativePath), ["a.md"]);
  assert.deepEqual(Array.from(state.conversationQueue, (item) => item.content), ["A queued"]);
  assert.equal(state.conversationQueueSessionId, "task-a");
});

function serverQueueHarness(queue, control) {
  const queueStore = new Map([["session:task-a", { queue }]]);
  const locks = new Set();
  const state = createStudioState({ selectedSessionId: "task-b", workspaceDetail: { session: { session_id: "task-b" } }, planner: {} });
  const harness = continuityHarness([
    "drainConversationQueue", "applyConversationQueueSnapshot", "conversationQueueForSession",
    "setConversationQueueForSession", "taskComposerScopeKey", "conversationQueueStorageKey", "persistConversationQueue",
  ], state, { taskComposerContinuityByScope: queueStore, conversationQueueDrainingSessions: locks,
    conversationQueueControl: control, renderTaskWorkspaceSurface() {} });
  return { harness, queueStore, locks, state };
}

test("background queue persists to its owning task and retains unconfirmed messages on failure", async () => {
  const sent = [];
  const source = { queue_id: "q", request_id: "stable", content: "A queued", provider_connection_id: "conn", model: "model" };
  const server = [];
  const { harness, queueStore, state, locks } = serverQueueHarness([source], async (sessionId, input) => {
    assert.equal(sessionId, "task-a");
    if (input.type === "conversation.enqueue") { sent.push(input); server.push({ ...source, server_accepted: true, delivery_state: "queued" }); }
    return { items: [...server] };
  });
  await harness.fns.drainConversationQueue("task-a");
  assert.deepEqual(sent.map((item) => item.request_id), ["stable"]);
  assert.equal(queueStore.get("session:task-a").queue[0].server_accepted, true);
  assert.equal(state.selectedSessionId, "task-b");
  assert.equal(locks.size, 0);
  queueStore.set("session:task-a", { queue: [source] });
  harness.sandbox.conversationQueueControl = async () => { throw new Error("offline"); };
  await harness.fns.drainConversationQueue("task-a");
  assert.equal(queueStore.get("session:task-a").queue[0].delivery_state, "pending_acceptance");
  assert.equal(queueStore.get("session:task-a").queue[0].request_id, "stable");
  assert.equal(locks.size, 0);
});

test("lost queue acknowledgement reconciles with server without submitting twice", async () => {
  const first = { queue_id: "a-1", request_id: "one", content: "first" };
  const second = { queue_id: "a-2", request_id: "two", content: "second" };
  const server = [{ ...first, server_accepted: true, delivery_state: "queued" }];
  const submitted = [];
  const { harness, queueStore, locks } = serverQueueHarness([first, second], async (_session, input) => {
    if (input.type === "conversation.enqueue") { submitted.push(input.request_id); server.push({ ...second, server_accepted: true, delivery_state: "queued" }); }
    return { items: [...server] };
  });
  await harness.fns.drainConversationQueue("task-a");
  assert.deepEqual(submitted, ["two"]);
  assert.deepEqual(Array.from(queueStore.get("session:task-a").queue, (item) => item.request_id), ["one", "two"]);
  assert.equal(locks.size, 0);
  server.length = 0;
  await harness.fns.drainConversationQueue("task-a");
  assert.equal(queueStore.get("session:task-a").queue.length, 0);
  assert.deepEqual(submitted, ["two"]);
});

test("a background active receipt does not consume its replayed completed event", async () => {
  const state = createStudioState({
    selectedSessionId: "task-b",
    workspaceDetail: { session: { session_id: "task-b" } },
    planner: {},
  });
  const settlements = [];
  const drains = [];
  const harness = continuityHarness(["handleConversationSocketEvent"], state, {
    conversationSocketSessionId: "task-b",
    conversationReceiptRequests: new Map(),
    conversationSocketRequests: new Map(),
    conversationReceiptKey: (sessionId, requestId) => `${sessionId}:${requestId}`,
    settleQueuedConversationRequest: (...args) => { settlements.push(args); return true; },
    drainConversationQueue: async (sessionId) => { drains.push(sessionId); },
    getConversationEventSequence: () => 6,
    setConversationEventSequence() {},
    getWorkspaceSessionId: (detail) => detail?.session?.session_id || "",
    renderTaskWorkspaceSurface() {},
  });

  await harness.fns.handleConversationSocketEvent({ data: JSON.stringify({
    type: "conversation.receipt", session_id: "task-a", request_id: "request-a", status: "active", sequence: 7,
  }) }, "task-a");
  await harness.fns.handleConversationSocketEvent({ data: JSON.stringify({
    type: "conversation.completed", session_id: "task-a", request_id: "request-a", sequence: 7,
  }) }, "task-a");

  assert.deepEqual(JSON.parse(JSON.stringify(settlements)), [
    ["task-a", "request-a", "active"],
    ["task-a", "request-a", "terminal"],
  ]);
  assert.deepEqual(drains, ["task-a"]);
});

test("queue reconciliation preserves and submits messages appended while confirmation is pending", async () => {
  let release;
  const server = [];
  const submitted = [];
  const { harness, queueStore } = serverQueueHarness([{ queue_id: "a-1", request_id: "one", content: "first" }], async (_session, input) => {
    if (input.type === "conversation.queue") return await new Promise((resolve) => { release = resolve; });
    submitted.push(input.request_id);
    server.push({ ...input, queue_id: input.request_id, server_accepted: true, delivery_state: "queued" });
    return { items: [...server] };
  });
  const pending = harness.fns.drainConversationQueue("task-a");
  await Promise.resolve();
  queueStore.get("session:task-a").queue.push({ queue_id: "a-2", request_id: "two", content: "second" });
  release({ items: [] });
  await pending;
  assert.deepEqual(submitted, ["one", "two"]);
  assert.equal(queueStore.get("session:task-a").queue.length, 2);
});

test("retrying queued messages preserves request ids and checks delivery before sending", () => {
  const queueStore = new Map([["session:task-a", { queue: [{
    queue_id: "a-1",
    request_id: "stable-request",
    content: "retry me",
    delivery_state: "queued",
    last_error: "Connection closed",
  }] }]]);
  const state = createStudioState({
    selectedSessionId: "task-a",
    workspaceDetail: { session: { session_id: "task-a" } },
    conversationQueueSessionId: "task-a",
    conversationQueue: queueStore.get("session:task-a").queue,
    planner: { error: "Connection closed" },
  });
  const drained = [];
  const recoveryAttempts = new Map([["task-a", 3]]);
  const harness = continuityHarness([
    "retryQueuedConversationMessages",
    "conversationQueueForSession",
    "setConversationQueueForSession",
    "taskComposerScopeKey",
    "conversationQueueStorageKey",
    "persistConversationQueue",
  ], state, {
    taskComposerContinuityByScope: queueStore,
    conversationQueueRecoveryAttempts: recoveryAttempts,
    drainConversationQueue: (sessionId) => { drained.push(sessionId); },
    renderTaskWorkspaceSurface() {},
  });

  harness.fns.retryQueuedConversationMessages();

  const [retry] = queueStore.get("session:task-a").queue;
  assert.equal(retry.request_id, "stable-request");
  assert.equal(retry.delivery_state, "awaiting_receipt");
  assert.equal(retry.last_error, "");
  assert.equal(recoveryAttempts.has("task-a"), false);
  assert.deepEqual(drained, ["task-a"]);
});

test("server recovery-required state remains visible and cannot be resent by queue drain", async () => {
  const saved = { queue_id: "q", request_id: "review", content: "review", server_accepted: true, delivery_state: "recovery_required" };
  const { harness, queueStore } = serverQueueHarness([saved], async (_session, input) => {
    assert.equal(input.type, "conversation.queue");
    return { items: [saved] };
  });
  await harness.fns.drainConversationQueue("task-a");
  assert.equal(queueStore.get("session:task-a").queue[0].delivery_state, "recovery_required");
});

test("restoring a persisted queue and an idle event both drain only the owning task", async () => {
  const state = createStudioState({
    selectedSessionId: "task-a",
    workspaceDetail: { session: { session_id: "task-a" } },
    planner: {},
  });
  const drains = [];
  const restoreHarness = continuityHarness(["restoreTaskComposerContinuity", "taskComposerScopeKey"], state, {
    taskComposerContinuityByScope: new Map(),
    readPersistedConversationQueue: () => [{ queue_id: "a-1", request_id: "request-1", content: "first" }],
    activeConversationForSession: () => null,
    drainConversationQueue: (sessionId) => { drains.push(sessionId); },
  });
  restoreHarness.fns.restoreTaskComposerContinuity("task-a");

  const eventHarness = continuityHarness(["handleConversationSocketEvent"], state, {
    conversationSocketSessionId: "task-b",
    conversationReceiptRequests: new Map(),
    conversationSocketRequests: new Map(),
    conversationReceiptKey: (sessionId, requestId) => `${sessionId}:${requestId}`,
    getConversationEventSequence: () => 0,
    setConversationEventSequence() {},
    drainConversationQueue: (sessionId) => { drains.push(sessionId); },
    getWorkspaceSessionId: (detail) => detail?.session?.session_id || "",
  });
  await eventHarness.fns.handleConversationSocketEvent({ data: JSON.stringify({
    type: "conversation.idle", session_id: "task-a",
  }) }, "task-a");

  assert.deepEqual(drains, ["task-a", "task-a"]);
  assert.equal(state.selectedSessionId, "task-a");
});

test("session inventory restores a background task queue from this workspace's storage after reload", () => {
  const sessionId = "task-a";
  const storageKey = "my-mate:conversation-queue:workspace-1:task-a";
  const storage = new Map([[storageKey, JSON.stringify([{
    queue_id: "a-1",
    request_id: "request-1",
    content: "continue safely",
    delivery_state: "awaiting_receipt",
  }])]]);
  const state = createStudioState({
    selectedSessionId: "task-b",
    workspaceDetail: { session: { session_id: "task-b" } },
    sessions: [{ session_id: sessionId }, { session_id: "task-b" }],
    missions: [],
    workspaceSessions: [],
    workspaceMissions: [],
    security: { workspaceId: "workspace-1" },
    planner: {},
  });
  const drained = [];
  const harness = continuityHarness([
    "restorePersistedConversationQueuesForKnownSessions",
    "readPersistedConversationQueue",
    "conversationQueueStorageKey",
    "taskComposerScopeKey",
  ], state, {
    taskComposerContinuityByScope: new Map(),
    drainConversationQueue: (id) => { drained.push(id); },
    sessionStorage: {
      get length() { return storage.size; },
      key: (index) => [...storage.keys()][index] || null,
      getItem: (key) => storage.get(key) || null,
    },
    globalThis: {
      sessionStorage: {
        get length() { return storage.size; },
        key: (index) => [...storage.keys()][index] || null,
        getItem: (key) => storage.get(key) || null,
      },
    },
  });

  harness.fns.restorePersistedConversationQueuesForKnownSessions();

  assert.equal(state.selectedSessionId, "task-b");
  assert.deepEqual(JSON.parse(JSON.stringify(harness.sandbox.taskComposerContinuityByScope.get("session:task-a").queue)), [{
    queue_id: "a-1",
    request_id: "request-1",
    content: "continue safely",
    delivery_state: "awaiting_receipt",
  }]);
  assert.deepEqual(drained, ["task-a"]);
});

test("an upload that outlives its task switch posts to its original task without mutating the new task", async () => {
  const state = createStudioState({
    selectedSessionId: "task-a",
    workspaceDetail: { session: { session_id: "task-a" }, attachments: [{ name: "A" }] },
    planner: {},
    attachmentFilePickerKey: 0,
  });
  const requests = [];
  let resolvePayload;
  const harness = continuityHarness([
    "createWorkspaceAttachmentsFromFiles",
    "createWorkspaceAttachmentRequest",
    "ownsTaskWorkspaceSelection",
  ], state, {
    assertConversationFileSupported() {},
    buildAttachmentPayloadFromFile: () => new Promise((resolve) => { resolvePayload = resolve; }),
    request: async (path) => {
      requests.push(path);
      return { items: [{ name: "A uploaded" }], attachment: { name: "A uploaded" } };
    },
    loadMissions: async () => undefined,
    loadSessions: async () => undefined,
    render() {},
  });

  const upload = harness.fns.createWorkspaceAttachmentsFromFiles([{ name: "a.txt" }]);
  state.selectedSessionId = "task-b";
  state.workspaceDetail = { session: { session_id: "task-b" }, attachments: [{ name: "B" }] };
  state.error = "B error";
  state.notice = "B notice";
  state.attachmentSaving = false;
  harness.sandbox.workspaceSelectionGeneration = 1;
  resolvePayload({ name: "a.txt" });
  await upload;

  assert.deepEqual(requests, ["/api/sessions/task-a/attachments"]);
  assert.deepEqual(state.workspaceDetail.attachments, [{ name: "B" }]);
  assert.equal(state.error, "B error");
  assert.equal(state.notice, "B notice");
  assert.equal(state.attachmentSaving, false);
});

test("a rejected new-task creation restores the request input and clears only its busy state", async () => {
  const state = createStudioState({
    selectedSessionId: null,
    planner: { intent: "Create task safely", executionRouteMode: "auto", templateLocked: false, templateId: "" },
    product: { autonomyMode: "assisted" },
    desktop: { available: false },
    pendingConversationFiles: [],
    attachmentSaving: false,
    workspaceMentions: { composer: createWorkspaceMentionComposer(), selectionCapabilityId: "" },
  });
  let renders = 0;
  const harness = continuityHarness([
    "sendOrchestratorMessage",
    "ownsTaskWorkspaceSelection",
    "ownsTaskConversationRequest",
    "ownsNewTaskConversationRequest",
    "taskComposerScopeKey",
    "saveTaskComposerContinuity",
    "conversationQueueStorageKey",
    "readPersistedConversationQueue",
    "persistConversationQueue",
  ], state, {
    crypto: { randomUUID: () => "new-request" },
    render: () => { renders += 1; },
    renderTaskWorkspaceSurface() {},
    activeConversationForSelectedSession: () => null,
      conversationQueueForSession: () => [],
    planningBlocksTaskComposerSend: () => false,
    parseWorkflowCommand: () => null,
    getSelectedConversationTarget: () => ({ connection: { connection_id: "conn" }, model: "model" }),
    taskExecutionRouteRequest: () => ({ mode: "auto" }),
    request: async () => { throw new Error("Service unavailable"); },
    workspaceMentionFiles: () => [],
  });

  await harness.fns.sendOrchestratorMessage();
  assert.equal(state.planner.intent, "Create task safely");
  assert.match(state.planner.error, /Service unavailable|Failed to create the Task\./u);
  assert.equal(state.planning, false);
  assert.equal(state.conversationStream, null);
  assert.ok(renders > 0);
});

test("conversation usage preserves a durable running checkpoint while the local stream reconnects", () => {
  const detail = {
    session: { session_id: "task-a" },
    task_checkpoint: { status: "running", long_task_runtime: { elapsed_ms: 1_000 } },
  };
  const state = createStudioState({ activeNav: "orchestrator", workspaceDetail: detail, conversationStream: null });
  let status = "";
  const harness = continuityHarness(["renderSidebarConversationUsage"], state, {
    getTaskConversationTarget: () => null,
    buildConversationUsageModel: () => ({ combinedTotalTokens: null, activeContextTokens: null, main: {}, dag: {}, contextPercent: null }),
    taskAttentionPresentation: (_waitState, runtimeStatus) => {
      status = runtimeStatus;
      return { tone: "info", label: runtimeStatus };
    },
    formatTokenCount: String,
    formatDashboardDuration: String,
    escapeHtml: String,
  });

  harness.fns.renderSidebarConversationUsage(detail);
  assert.equal(status, "running");
});
