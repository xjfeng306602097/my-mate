import assert from "node:assert/strict";
import test from "node:test";
import { queueAfterSyncError, sendQueueControl, settleQueuedSend, synchronizeQueue } from "../src/conversation-queue-client.js";
import { submitSubagentInstruction } from "../src/subagent-instruction-client.js";
import { isCurrentConversationRequestEvent } from "../src/task-workspace-model.js";
import { createAppRenderHarness, createStudioState, indexAppFunctions } from "./helpers/app-render-harness.mjs";

function eventHarness(overrides = {}) {
  const state = createStudioState({ selectedSessionId: "session-a", workspaceDetail: { session: { session_id: "session-a" } }, conversationStream: null });
  return createAppRenderHarness({ functions: ["handleConversationSocketEvent"],
    exclude: [...indexAppFunctions().keys()].filter((name) => name !== "handleConversationSocketEvent"), state,
    globals: { conversationSocketSessionId: "session-a", conversationSocketRequests: new Map(), conversationQueueControls: new Map(),
      isCurrentConversationRequestEvent, settleQueuedSend, getWorkspaceSessionId: () => "session-a", renderTaskWorkspaceSurface() {},
      scheduleConversationStreamDomUpdate() {}, ...overrides },
  });
}

test("steering keeps its target turn through durable queue synchronization", async () => {
  const pending = { request_id: "adjust", content: "Use Chinese", mode: "steer", target_request_id: "active", provider_connection_id: "provider", model: "model" };
  let queue = [pending], sent;
  await synchronizeQueue({ readQueue: () => queue, writeQueue: value => { queue = value; }, applySnapshot() {},
    control: async command => { if (command.type === "conversation.queue") return { items: [] }; sent = command; return { items: [] }; } });
  assert.equal(sent.mode, "steer");
  assert.equal(sent.target_request_id, "active");
  assert.equal(sent.request_id, "adjust");
});

test("expired local steering is kept for review without blocking ordinary messages", async () => {
  const stale = { request_id: "stale", mode: "steer", target_request_id: "ended", content: "Keep evidence" };
  let queue = [stale, { request_id: "next", content: "Next task" }];
  const sent = [];
  await synchronizeQueue({ readQueue: () => queue, writeQueue: value => { queue = value; }, applySnapshot() {},
    control: async command => {
      if (command.type === "conversation.queue") return { items: [] };
      sent.push(command);
      if (command.request_id === "stale") throw Object.assign(new Error("Target ended"), { code: "steering_target_inactive" });
      return { items: [] };
    } });
  assert.deepEqual(sent.map(command => command.request_id), ["stale", "next"]);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].delivery_state, "recovery_required");
  assert.equal(queue[0].mode, "steer");
  assert.equal(queue[0].target_request_id, "ended");
});

test("uncertain steering transport errors retain the original pending command", async () => {
  const pending = { request_id: "adjust", mode: "steer", target_request_id: "active", content: "Keep evidence" };
  let queue = [pending];
  await assert.rejects(synchronizeQueue({ readQueue: () => queue, writeQueue: value => { queue = value; }, applySnapshot() {},
    control: async command => { if (command.type === "conversation.queue") return { items: [] }; throw new Error("Disconnected"); } }), /Disconnected/);
  assert.deepEqual(queue, [pending]);
});

test("a later network failure cannot restore quarantined steering to the pending queue", async () => {
  let queue = [{ request_id: "stale", mode: "steer", target_request_id: "ended" }, { request_id: "next", content: "Next task" }];
  try {
    await synchronizeQueue({ readQueue: () => queue, writeQueue: value => { queue = value; }, applySnapshot() {},
      control: async command => {
        if (command.type === "conversation.queue") return { items: [] };
        if (command.request_id === "stale") throw Object.assign(new Error("Target ended"), { code: "steering_target_inactive" });
        throw new Error("Disconnected");
      } });
    assert.fail("the ordinary enqueue should fail transiently");
  } catch (error) { queue = queueAfterSyncError(queue, error); }
  assert.equal(queue[0].delivery_state, "recovery_required");
  assert.equal(queue[0].target_request_id, "ended");
  assert.equal(queue[1].delivery_state, "pending_acceptance");
});

test("adjust-current-task uses the active route and preserves normal queued follow-ups", async () => {
  const state = createStudioState({ selectedSessionId: "session-a", planner: { intent: "Use Chinese" } });
  const active = { requestId: "active", providerConnectionId: "running-provider", model: "running-model" };
  let queued;
  const h = createAppRenderHarness({ functions: ["sendOrchestratorMessage"], state,
    exclude: [...indexAppFunctions().keys()].filter(name => name !== "sendOrchestratorMessage"),
    globals: { getSelectedConversationTarget: () => ({ connection: { connection_id: "selected-provider" }, model: "selected-model" }),
      activeConversationForSelectedSession: () => active, workspaceMentionFiles: () => [], renderTaskWorkspaceSurface() {}, saveTaskComposerContinuity() {},
      enqueueConversationMessage: (...args) => { queued = args; } } });
  await h.fns.sendOrchestratorMessage("steer");
  assert.equal(queued[1].connection.connection_id, "running-provider");
  assert.equal(queued[2], "steer");
  state.planner.intent = "A separate task";
  await h.fns.sendOrchestratorMessage();
  assert.equal(queued[1].connection.connection_id, "selected-provider");
  assert.equal(queued[2], "follow_up");
});

test("typing enables both current-task adjustment and ordinary send without a full rerender", () => {
  const buttons = [{ disabled: true }, { disabled: true }];
  const state = createStudioState();
  const h = createAppRenderHarness({ functions: ["syncTextareaState"], state,
    exclude: [...indexAppFunctions().keys()].filter(name => name !== "syncTextareaState"),
    globals: { document: { querySelector: selector => selector.includes("steer") ? buttons[1] : buttons[0] },
      planningBlocksTaskComposerSend: () => false, updateWorkspaceMentionQuery() {} } });
  const input = { dataset: { field: "planner.intent" }, isConnected: true, value: "Preserve evidence" };
  h.fns.syncTextareaState(input);
  assert.deepEqual(buttons.map(button => button.disabled), [false, false]);
  input.value = "";
  h.fns.syncTextareaState(input);
  assert.deepEqual(buttons.map(button => button.disabled), [true, true]);
});

test("user waiting queue excludes current and legacy internal coordination entries", () => {
  let saved;
  const harness = createAppRenderHarness({ functions: ["applyConversationQueueSnapshot"], state: createStudioState(),
    exclude: [...indexAppFunctions().keys()].filter(name => name !== "applyConversationQueueSnapshot"),
    globals: { conversationQueueForSession: () => [{ request_id: "draft", content: "User draft" }],
      setConversationQueueForSession: (id, items) => { saved = { id, items }; } },
  });
  harness.fns.applyConversationQueueSnapshot("session-a", [
    { request_id: "coordination-new", internal: true },
    { request_id: "dag-coordination:legacy", content: "internal JSON" },
    { request_id: "user", content: "User follow-up", server_accepted: true },
  ]);
  assert.equal(saved.id, "session-a");
  assert.deepEqual(Array.from(saved.items, item => item.request_id), ["user", "draft"]);
  assert.equal(harness.state.conversationServerBacklogBySession["session-a"], true);
  harness.fns.applyConversationQueueSnapshot("session-a", []);
  assert.equal(harness.state.conversationServerBacklogBySession["session-a"], false);
});

test("a hidden coordination backlog routes user follow-ups through the durable queue", async () => {
  const state = createStudioState({ selectedSessionId: "session-a", planner: { intent: "Keep the existing files" }, conversationServerBacklogBySession: { "session-a": true } });
  let queued;
  const harness = createAppRenderHarness({ functions: ["sendOrchestratorMessage"],
    exclude: [...indexAppFunctions().keys()].filter(name => name !== "sendOrchestratorMessage"), state,
    globals: { getSelectedConversationTarget: () => ({ connection: { connection_id: "fixture" }, model: "fixture" }),
      activeConversationForSelectedSession: () => false, conversationQueueForSession: () => [], workspaceMentionFiles: () => [],
      renderTaskWorkspaceSurface() {}, saveTaskComposerContinuity() {}, enqueueConversationMessage: content => { queued = content; } },
  });
  await harness.fns.sendOrchestratorMessage();
  assert.equal(queued, "Keep the existing files");
  assert.equal(state.planner.intent, "");
});

test("queue confirmation resolves only its matching session and control id", async () => {
  const controls = new Map();
  let sent;
  const snapshots = [];
  const harness = eventHarness({ conversationQueueControls: controls, applyConversationQueueSnapshot: (...args) => snapshots.push(args) });
  const pending = sendQueueControl("session-a", { type: "conversation.enqueue", request_id: "stable" },
    async () => ({ send: (text) => { sent = JSON.parse(text); } }), controls);
  await Promise.resolve();
  await harness.fns.handleConversationSocketEvent({ data: JSON.stringify({ type: "conversation.queue", session_id: "session-b", control_id: sent.control_id, items: [] }) });
  assert.equal(controls.size, 1);
  await harness.fns.handleConversationSocketEvent({ data: JSON.stringify({ type: "conversation.queue", session_id: "session-a", control_id: sent.control_id, items: [{ request_id: "stable" }] }) });
  assert.equal((await pending).items[0].request_id, "stable");
  assert.equal(controls.size, 0);
  assert.equal(snapshots.at(-1)[0], "session-a");
});

test("transport send failure clears the pending control instead of waiting for a false confirmation", async () => {
  const controls = new Map();
  await assert.rejects(sendQueueControl("session-a", { type: "conversation.queue" },
    async () => ({ send: () => { throw new Error("socket closed"); } }), controls), /socket closed/);
  assert.equal(controls.size, 0);
});

test("a server-started queued turn displays deltas without a local send Promise", async () => {
  const harness = eventHarness();
  const event = (payload) => harness.fns.handleConversationSocketEvent({ data: JSON.stringify({ session_id: "session-a", request_id: "from-inbox", ...payload }) });
  await event({ type: "conversation.active", partial_text: "", tool_progress: [], phase: { phase: "accepted", summary: "Request received" } });
  await event({ type: "conversation.delta", delta: "Background result" });
  assert.equal(harness.state.conversationStream.requestId, "from-inbox");
  assert.equal(harness.state.conversationStream.text, "Background result");
  assert.equal(harness.state.conversationStream.completed, false);
});

test("an idle-send race confirms durable queuing without displaying an interrupted response", async () => {
  let resolved;
  const requests = new Map([["racing-send", { sessionId: "session-a", resolve: value => { resolved = value; } }]]);
  const h = eventHarness({ conversationSocketRequests: requests });
  h.state.planning = true;
  h.state.conversationStream = { sessionId: "session-a", requestId: "racing-send", text: "" };
  await h.fns.handleConversationSocketEvent({ data: JSON.stringify({ type: "conversation.queued", session_id: "session-a", request_id: "racing-send" }) });
  assert.equal(requests.size, 0);
  assert.equal(resolved.type, "conversation.queued");
  assert.equal(h.state.conversationStream, null);
  assert.equal(h.state.planning, false);
  assert.equal(h.state.conversationSocketError || null, null);
});

test("a message in an active child is a scoped instruction and preserves its live output", async () => {
  const state = createStudioState({ selectedSessionId: "child", workspaceDetail: { session: { session_id: "child", metadata: { subagent: true, agent_dag_id: "dag", agent_task_id: "task" } } },
    planner: { intent: "Recheck the annual-to-monthly conversion" }, conversationStream: { sessionId: "child", requestId: "worker", text: "Progress" } });
  let sent;
  const h = createAppRenderHarness({ functions: ["sendOrchestratorMessage"], state,
    exclude: [...indexAppFunctions().keys()].filter(name => name !== "sendOrchestratorMessage"),
    globals: { submitSubagentInstruction, workspaceMentionFiles: () => [], isActionLoading: () => false, setActionLoading() {}, saveTaskComposerContinuity() {},
      renderTaskWorkspaceSurface() {}, crypto: { randomUUID: () => "instruction-1" },
      request: async (url, options) => { sent = { url, ...JSON.parse(options.body) }; } } });
  await h.fns.sendOrchestratorMessage();
  assert.equal(sent.url, "/api/sessions/child/messages");
  assert.equal(sent.content, "Recheck the annual-to-monthly conversion");
  assert.equal(state.conversationStream.text, "Progress");
  assert.equal(state.planner.intent, "");
});

test("queuing never silently drops local files from a draft", async () => {
  const state = createStudioState({ selectedSessionId: "session-a", planner: { intent: "Read the attachment" }, pendingConversationFiles: [{ name: "report.pdf" }] });
  let submitted = false;
  const harness = createAppRenderHarness({ functions: ["sendOrchestratorMessage"],
    exclude: [...indexAppFunctions().keys()].filter((name) => name !== "sendOrchestratorMessage"), state,
    globals: { getSelectedConversationTarget: () => ({ connection: { connection_id: "fixture" }, model: "fixture" }),
      activeConversationForSelectedSession: () => true, workspaceMentionFiles: () => [], renderTaskWorkspaceSurface() {},
      enqueueConversationMessage: () => { submitted = true; } },
  });
  await harness.fns.sendOrchestratorMessage();
  assert.equal(submitted, false);
  assert.equal(state.planner.intent, "Read the attachment");
  assert.equal(state.pendingConversationFiles[0].name, "report.pdf");
  assert.match(state.planner.error, /draft and file selections are retained/);
});
