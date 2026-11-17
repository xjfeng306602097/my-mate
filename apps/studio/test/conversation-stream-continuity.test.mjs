import assert from "node:assert/strict";
import test from "node:test";
import { createAppRenderHarness, createStudioState, indexAppFunctions } from "./helpers/app-render-harness.mjs";
import { mergeWorkspaceMessages } from "../src/workspace-snapshot-model.js";

test("delegated Workspace authorization binds the parent but acknowledges the child's Action", async () => {
  const authorizations = [];
  const acknowledgements = [];
  const state = createStudioState({ selectedSessionId: "parent", security: { workspaceId: "default" },
    desktop: { workspace: { capabilityId: "project" } }, workspaceDetail: { session: { session_id: "parent" } } });
  const harness = createAppRenderHarness({ functions: ["handleConversationDesktopAction"],
    exclude: ["openConversationSocket", "renderTaskWorkspaceSurface", "scheduleConversationSocketReconnect"],
    globals: { desktopHost: { workspace: { authorize: async args => { authorizations.push(args); return { binding: {} }; } } },
      openConversationSocket: async sessionId => ({ send: text => acknowledgements.push({ sessionId, payload: JSON.parse(text) }) }),
      renderTaskWorkspaceSurface: () => {}, scheduleConversationSocketReconnect: () => {} }, state });
  await harness.fns.handleConversationDesktopAction({ session_id: "parent", action_session_id: "child", workspace_session_id: "parent",
    action_id: "child-pdf", capability_request_id: "request", action_type: "workspace.authorize", workspace_access: "sandbox-write" });
  assert.equal(authorizations[0]?.sessionId, "parent");
  assert.equal(acknowledgements[0]?.sessionId, "parent");
  assert.equal(acknowledgements[0]?.payload.action_id, "child-pdf");
});

test("a Desktop authorization handler failure reports the child Action without granting it", async () => {
  const acknowledgements = [];
  const state = createStudioState({ selectedSessionId: "parent", security: { workspaceId: "default" },
    desktop: { workspace: { capabilityId: "project" } }, workspaceDetail: { session: { session_id: "parent" } } });
  const harness = createAppRenderHarness({ functions: ["handleConversationDesktopAction"],
    exclude: ["openConversationSocket", "renderTaskWorkspaceSurface", "scheduleConversationSocketReconnect"],
    globals: { desktopHost: { workspace: { authorize: async () => { throw new Error("No active Project"); } } },
      openConversationSocket: async sessionId => ({ send: text => acknowledgements.push({ sessionId, payload: JSON.parse(text) }) }),
      renderTaskWorkspaceSurface: () => {}, scheduleConversationSocketReconnect: () => {} }, state });
  await harness.fns.handleConversationDesktopAction({ session_id: "parent", action_session_id: "child", workspace_session_id: "parent",
    action_id: "child-pdf", capability_request_id: "request", action_type: "workspace.authorize" });
  assert.equal(state.conversationSocketError, "No active Project");
  assert.deepEqual(acknowledgements, [{ sessionId: "parent", payload: {
    type: "conversation.desktop_unavailable", capability_request_id: "request", action_id: "child-pdf",
  } }]);
});

function streamHarness() {
  let sequence = 0;
  const frames = [];
  const desktopActions = [];
  const state = createStudioState({
    selectedSessionId: "task-a",
    workspaceDetail: { session: { session_id: "task-a" }, messages: [] },
    conversationStream: { requestId: "request-a", sessionId: "task-a", userText: "question", text: "", toolProgress: [] },
  });
  const keep = new Set(["handleConversationSocketEvent", "mergeTerminalConversationMessage"]);
  const harness = createAppRenderHarness({
    functions: [...keep],
    exclude: [...indexAppFunctions().keys()].filter((name) => !keep.has(name)),
    state,
    globals: {
      conversationSocketSessionId: "task-a",
      conversationSocketRequests: new Map(),
      conversationReceiptRequests: new Map(),
      getWorkspaceSessionId: (detail) => detail?.session?.session_id || "",
      getConversationEventSequence: () => sequence,
      setConversationEventSequence: (_sessionId, value) => { sequence = value; },
      isCurrentConversationRequestEvent: () => true,
      scheduleConversationStreamDomUpdate: () => frames.push(state.conversationStream?.text),
      renderTaskWorkspaceSurface: () => frames.push(state.conversationStream?.text || state.workspaceDetail.messages.at(-1)?.content?.text),
      scheduleConversationWorkspaceRefresh() {},
      mergeWorkspaceMessages: (current, incoming) => [...current, ...incoming],
      uiLanguageMessage: (message) => message,
      handleConversationDesktopAction: async payload => { desktopActions.push(payload.action_id); },
    },
  });
  const event = (payload) => harness.fns.handleConversationSocketEvent({ data: JSON.stringify({
    session_id: "task-a", request_id: "request-a", ...payload,
  }) }, "task-a");
  return { state, frames, event, desktopActions, sequence: () => sequence };
}

test("Desktop approval replay advances history without reopening native prompts", async () => {
  const { event, desktopActions, sequence } = streamHarness();
  await event({ type: "conversation.desktop_action", sequence: 1, action_id: "expired-action", replayed: true });
  await event({ type: "conversation.desktop_action", sequence: 2, action_id: "live-action", replayed: true });
  assert.equal(sequence(), 2);
  assert.deepEqual(desktopActions, []);
  await event({ type: "conversation.desktop_action", action_id: "live-action" });
  assert.deepEqual(desktopActions, ["live-action"]);
});

test("normal deltas and the terminal handoff never expose an empty response", async () => {
  const { event, state, frames } = streamHarness();
  for (const delta of ["First ", "second ", "last."]) await event({ type: "conversation.delta", delta });
  await event({ type: "conversation.completed", assistant_message: {
    message_id: "reply", role: "orchestrator", kind: "text", content: { text: "First second last." },
  } });
  assert.deepEqual(frames, ["First ", "First second ", "First second last.", "First second last."]);
  assert.equal(state.conversationStream, null);
  assert.equal(state.workspaceDetail.messages.length, 1);
});

test("tool events merge live arguments and results without clearing streamed text and survive active snapshots", async () => {
  const { event, state } = streamHarness();
  await event({ type: "conversation.delta", delta: "Checking sources" });
  await event({ type: "conversation.tool", action_id: "search", tool_name: "web_search", status: "running",
    arguments: { query: "pi agent loop" }, created_at: "2026-10-10T10:00:00Z" });
  await event({ type: "conversation.tool", action_id: "search", tool_name: "web_search", status: "succeeded",
    result: { results: [{ title: "Pi" }] }, completed_at: "2026-10-10T10:00:02Z" });
  assert.equal(state.conversationStream.text, "Checking sources");
  assert.equal(state.conversationStream.toolProgress.length, 1);
  assert.equal(state.conversationStream.toolProgress[0].arguments.query, "pi agent loop");
  assert.equal(state.conversationStream.toolProgress[0].result.results[0].title, "Pi");
  assert.equal(state.conversationStream.toolProgressRevision, 2);
  await event({ type: "conversation.active", partial_text: "Checking sources", tool_progress: [
    { action_id: "search", tool_name: "web_search", status: "succeeded", arguments: { query: "pi agent loop" },
      result: { results: [{ title: "Pi" }] }, created_at: "2026-10-10T10:00:00Z", completed_at: "2026-10-10T10:00:02Z" },
  ] });
  assert.equal(state.conversationStream.toolProgress[0].arguments.query, "pi agent loop");
  assert.equal(state.conversationStream.toolProgress[0].completedAt, "2026-10-10T10:00:02Z");
  assert.equal(state.conversationStream.toolProgress[0].result.results[0].title, "Pi");
  await event({ type: "conversation.completed", assistant_message: {
    message_id: "reply-tools", role: "orchestrator", kind: "text", content: { text: "Done", action_ids: ["search"] },
  } });
  assert.equal(state.conversationStream, null);
  assert.equal(state.workspaceDetail.conversation_actions.length, 1);
  assert.equal(state.workspaceDetail.conversation_actions[0].turn_request_id, "request-a");
  assert.equal(state.workspaceDetail.conversation_actions[0].result.results[0].title, "Pi");
});

test("retry keeps the previous text through an empty snapshot and replaces it on the first nonempty delta", async () => {
  const { event, state, frames } = streamHarness();
  await event({ type: "conversation.delta", delta: "Previous partial" });
  await event({ type: "conversation.phase", phase: "retrying" });
  await event({ type: "conversation.active", partial_text: "", phase: { phase: "retrying" } });
  await event({ type: "conversation.delta", delta: "" });
  assert.equal(state.conversationStream.text, "Previous partial");
  await event({ type: "conversation.delta", delta: "Recovered " });
  await event({ type: "conversation.delta", delta: "answer" });
  assert.equal(state.conversationStream.text, "Recovered answer");
  assert.ok(frames.every(Boolean));
  assert.equal(frames.includes("Previous partialRecovered "), false);
});

test("snapshot watermark rejects stale resets and replayed deltas without duplicating the text", async () => {
  const { event, state, sequence } = streamHarness();
  await event({ type: "conversation.delta", sequence: 1, delta: "First " });
  await event({ type: "conversation.active", latest_sequence: 3, partial_text: "First second " });
  assert.equal(sequence(), 3);
  assert.equal(state.conversationStream.userText, "question");
  await event({ type: "conversation.delta", sequence: 2, delta: "second " });
  await event({ type: "conversation.active", latest_sequence: 1, partial_text: "" });
  assert.equal(state.conversationStream.text, "First second ");
  await event({ type: "conversation.delta", sequence: 4, delta: "last" });
  assert.equal(state.conversationStream.text, "First second last");
});

test("a replacement snapshot adopts the new attempt instead of appending it to the old attempt", async () => {
  const { event, state } = streamHarness();
  await event({ type: "conversation.delta", delta: "Old attempt" });
  await event({ type: "conversation.phase", phase: "retrying" });
  await event({ type: "conversation.active", latest_sequence: 2, partial_text: "New attempt" });
  await event({ type: "conversation.delta", sequence: 3, delta: " continues" });
  assert.equal(state.conversationStream.text, "New attempt continues");
});

test("thinking progress is visible by default and respects the user's collapsed choice", () => {
  const state = createStudioState({ conversationStream: { requestId: "request-a" } });
  const harness = createAppRenderHarness({ functions: ["renderConversationReasoningProgress"], state });
  assert.match(harness.fns.renderConversationReasoningProgress("Checking sources"), /<details[^>]* open>/);
  state.conversationStream.reasoningExpanded = false;
  assert.doesNotMatch(harness.fns.renderConversationReasoningProgress("Checking more sources"), /<details[^>]* open>/);
  state.conversationStream.reasoningExpanded = true;
  assert.match(harness.fns.renderConversationReasoningProgress("Checking <sources>"), /&lt;sources&gt;/);
  assert.equal(harness.fns.renderConversationReasoningProgress(""), "");
});

test("active snapshots preserve the thinking-progress disclosure choice", async () => {
  const { event, state } = streamHarness();
  state.conversationStream.reasoningExpanded = false;
  await event({ type: "conversation.reasoning", progress: "Checking sources" });
  await event({ type: "conversation.active", latest_sequence: 1, reasoning_progress: "Checking more sources" });
  assert.equal(state.conversationStream.reasoningExpanded, false);
  assert.equal(state.conversationStream.reasoningProgress, "Checking more sources");
});

test("terminal failures without a durable reply keep the partial response and an explicit failure state", async () => {
  for (const type of ["conversation.error", "conversation.interrupted", "conversation.blocked"]) {
    const { event, state } = streamHarness();
    await event({ type: "conversation.delta", delta: "Saved partial" });
    await event({ type, message: "Provider unavailable" });
    assert.equal(state.conversationStream.text, "Saved partial");
    assert.equal(state.conversationStream.completed, true);
    assert.equal(state.conversationStream.terminalStatus, type === "conversation.blocked" ? "blocked" : "interrupted");
    assert.equal(state.conversationStream.completionContract.reason, "Provider unavailable");
  }
});

test("late active snapshots cannot revive a completed live copy", async () => {
  const { event, state } = streamHarness();
  await event({ type: "conversation.delta", delta: "Final text" });
  await event({ type: "conversation.completed" });
  await event({ type: "conversation.active", partial_text: "", latest_sequence: 1 });
  assert.equal(state.conversationStream.text, "Final text");
  assert.equal(state.conversationStream.completed, true);
});

test("replayed active snapshots from an older turn cannot steal a newly submitted turn's Stop target", async () => {
  const { event, state } = streamHarness();
  state.planning = true;
  state.conversationStream.requestId = "new-followup";
  state.conversationStream.text = "New explanation";
  await event({ type: "conversation.active", request_id: "old-dag-delivery", sequence: 1,
    partial_text: "Previously completed DAG result", phase: { phase: "responding" } });
  assert.equal(state.conversationStream.requestId, "new-followup");
  assert.equal(state.conversationStream.text, "New explanation");
  await event({ type: "conversation.active", request_id: "new-followup", latest_sequence: 2,
    partial_text: "New explanation continued" });
  assert.equal(state.conversationStream.requestId, "new-followup");
  assert.equal(state.conversationStream.text, "New explanation continued");
});

test("same-session refresh cannot replace a terminal socket reply with an older cached message list", async () => {
  const user = { message_id: "user", role: "user", content: { text: "question" } };
  const reply = { message_id: "reply", role: "orchestrator", content: { text: "Final response" } };
  const cached = { session: { session_id: "task-a" }, messages: [user] };
  const state = createStudioState({ selectedSessionId: "task-a", workspaceDetail: { ...cached, messages: [user, reply] } });
  let rejectNetwork;
  const network = new Promise((_resolve, reject) => { rejectNetwork = reject; });
  const harness = createAppRenderHarness({
    functions: ["loadSessionWorkspace"],
    exclude: [...indexAppFunctions().keys()].filter(name => name !== "loadSessionWorkspace"),
    state,
    globals: {
      AbortController,
      URLSearchParams,
      workspaceLoadSeq: 0,
      workspaceLoadController: null,
      getCachedSessionWorkspace: () => cached,
      getWorkspaceSessionId: detail => detail?.session?.session_id || "",
      applyWorkspaceSnapshot: snapshot => {
        state.workspaceDetail = { ...snapshot, messages: mergeWorkspaceMessages(state.workspaceDetail?.messages, snapshot.messages) };
      },
      request: () => network,
    },
  });
  const loading = harness.fns.loadSessionWorkspace("task-a", false);
  assert.equal(state.workspaceDetail.messages.find(message => message.message_id === "reply")?.content.text, "Final response");
  rejectNetwork(Object.assign(new Error("Test refresh stopped"), { name: "AbortError" }));
  await loading;
});

test("reloading a retried DAG reconnects Desktop approvals after the main response completed", async () => {
  for (const dagStatus of ["running", "waiting_human", "completed"]) {
    const detail = { session: { session_id: "task-a" }, task_checkpoint: { status: "completed" },
      agent_dag: { dag_id: "retried-dag", status: dagStatus }, messages: [] };
    const state = createStudioState({ selectedSessionId: "task-a", workspaceDetail: detail });
    const subscribed = [];
    const harness = createAppRenderHarness({
      functions: ["loadSessionWorkspace"],
      exclude: [...indexAppFunctions().keys()].filter(name => name !== "loadSessionWorkspace"),
      state,
      globals: {
        AbortController, URLSearchParams, workspaceLoadSeq: 0, workspaceLoadController: null,
        getCachedSessionWorkspace: () => null,
        getWorkspaceSessionId: current => current?.session?.session_id || "",
        applyWorkspaceSnapshot: snapshot => { state.workspaceDetail = snapshot; },
        request: async endpoint => endpoint.includes("?include=summary") ? detail : {},
        openConversationSocket: async sessionId => { subscribed.push(sessionId); },
        synchronizeDesktopProjectForTask: () => {}, synchronizeRouteCompareSelection: () => {},
        syncTaskInventoryFromDetail: () => {}, buildStudioLocationState: () => {},
        getWorkspaceSelectedRunId: () => "", cacheSessionWorkspace: () => {}, openSessionStream: () => {},
        queueRestoredWorkspaceFocusFromLocation: () => {}, hydrateSessionWorkspaceSecondary: async () => {},
        shouldRetryMissingProposal: () => false,
      },
    });
    await harness.fns.loadSessionWorkspace("task-a", false);
    assert.equal(state.error ?? null, null);
    assert.deepEqual(subscribed, dagStatus === "completed" ? [] : ["task-a"], dagStatus);
  }
});
