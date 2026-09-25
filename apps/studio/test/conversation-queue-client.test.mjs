import assert from "node:assert/strict";
import test from "node:test";
import { sendQueueControl } from "../src/conversation-queue-client.js";
import { isCurrentConversationRequestEvent } from "../src/task-workspace-model.js";
import { createAppRenderHarness, createStudioState, indexAppFunctions } from "./helpers/app-render-harness.mjs";

function eventHarness(overrides = {}) {
  const state = createStudioState({ selectedSessionId: "session-a", workspaceDetail: { session: { session_id: "session-a" } }, conversationStream: null });
  return createAppRenderHarness({ functions: ["handleConversationSocketEvent"],
    exclude: [...indexAppFunctions().keys()].filter((name) => name !== "handleConversationSocketEvent"), state,
    globals: { conversationSocketSessionId: "session-a", conversationSocketRequests: new Map(), conversationQueueControls: new Map(),
      isCurrentConversationRequestEvent, getWorkspaceSessionId: () => "session-a", renderTaskWorkspaceSurface() {},
      scheduleConversationStreamDomUpdate() {}, ...overrides },
  });
}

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
