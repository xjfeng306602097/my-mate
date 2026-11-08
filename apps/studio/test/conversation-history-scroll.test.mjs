import test from "node:test";
import assert from "node:assert/strict";
import { createAppRenderHarness, createStudioState, readAppSource, readSource } from "./helpers/app-render-harness.mjs";
import { mergeWorkspaceMessages } from "../src/workspace-snapshot-model.js";
import { TASK_CONVERSATION_PIN_THRESHOLD_PX, shouldStickConversationToLatest } from "../src/task-workspace-model.js";

function historyHarness(request) {
  const state = createStudioState({ activeNav: "orchestrator", workspaceDetail: {
    session: { session_id: "history-task" },
    messages: [{ message_id: "new", created_at: "2026-10-16T10:00:00Z" }],
    conversation_summary: { has_more: true, next_before_message_id: "new", loading_older: false },
    conversation_actions: [{ action_id: "new-action", status: "succeeded" }],
    conversation_action_summary: { has_more: true, next_before_action_id: "new-action", loading: false },
  } });
  const renders = [];
  return { ...createAppRenderHarness({
    functions: ["handleConversationHistoryScroll", "loadEarlierConversationMessages", "loadEarlierConversationActions"],
    exclude: ["request", "renderTaskWorkspaceSurface", "cacheSessionWorkspace"],
    state,
    globals: {
      workspaceSelectionGeneration: 0,
      getWorkspaceSessionId: detail => detail?.session?.session_id || "",
      mergeWorkspaceMessages,
      request,
      renderTaskWorkspaceSurface: options => renders.push(options),
      cacheSessionWorkspace() {},
    },
  }), renders };
}

function scroller(scrollTop = 0) {
  return { scrollTop, matches: selector => selector === "[data-task-conversation-scroll]" };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test("scrolling near the top loads messages and tool receipts once while requests are pending", async () => {
  const requests = [];
  const completions = [];
  const { fns, state, renders } = historyHarness(url => {
    requests.push(url);
    return new Promise(resolve => completions.push(resolve));
  });
  const event = { type: "scroll", target: scroller(80) };
  fns.handleConversationHistoryScroll(event);
  fns.handleConversationHistoryScroll(event);
  assert.equal(requests.length, 2);
  assert.match(requests[0], /messages\?limit=20&before=new$/);
  assert.match(requests[1], /conversation-actions\?limit=100&before=new-action$/);
  completions[0]({ items: [{ message_id: "old", created_at: "2026-10-16T09:00:00Z" }], has_more: false });
  completions[1]({ items: [{ action_id: "old-action" }, { action_id: "new-action", status: "running" }], has_more: false });
  await settle();
  assert.deepEqual(state.workspaceDetail.messages.map(message => message.message_id), ["old", "new"]);
  assert.equal(state.workspaceDetail.conversation_actions.length, 2);
  assert.equal(state.workspaceDetail.conversation_actions.find(action => action.action_id === "new-action").status, "succeeded");
  assert.equal(renders.filter(options => options?.prependConversation).length, 2);
  fns.handleConversationHistoryScroll(event);
  assert.equal(requests.length, 2);
});

test("upward wheel loads history even when the initial page is too short to scroll", async () => {
  const requests = [];
  const { fns } = historyHarness(async url => { requests.push(url); return { items: [], has_more: false }; });
  const target = { closest: () => scroller() };
  fns.handleConversationHistoryScroll({ type: "wheel", target, deltaY: 120 });
  fns.handleConversationHistoryScroll({ type: "scroll", target: scroller(121) });
  fns.handleConversationHistoryScroll({ type: "scroll", target: { matches: () => false } });
  assert.equal(requests.length, 0);
  fns.handleConversationHistoryScroll({ type: "wheel", target, deltaY: -120 });
  await settle();
  assert.equal(requests.length, 2);
});

test("history failures retain cursors and stop automatic retry until the explicit retry succeeds", async () => {
  let failing = true;
  let requests = 0;
  const { fns, state } = historyHarness(async () => {
    requests += 1;
    if (failing) throw Error("Network unavailable");
    return { items: [], has_more: false };
  });
  const event = { type: "scroll", target: scroller() };
  fns.handleConversationHistoryScroll(event);
  await settle();
  assert.equal(requests, 2);
  assert.equal(state.workspaceDetail.conversation_summary.error, "Network unavailable");
  assert.equal(state.workspaceDetail.conversation_action_summary.error, "Network unavailable");
  assert.equal(state.workspaceDetail.conversation_summary.next_before_message_id, "new");
  assert.equal(state.workspaceDetail.conversation_action_summary.next_before_action_id, "new-action");
  fns.handleConversationHistoryScroll(event);
  await settle();
  assert.equal(requests, 2);
  failing = false;
  await Promise.all([fns.loadEarlierConversationMessages(), fns.loadEarlierConversationActions()]);
  assert.equal(requests, 4);
  assert.equal(state.workspaceDetail.conversation_summary.error, "");
  assert.equal(state.workspaceDetail.conversation_action_summary.error, "");
});

for (const loader of ["loadEarlierConversationMessages", "loadEarlierConversationActions"]) {
  test(`${loader} ignores a stale response after switching away and back`, async () => {
    let complete;
    const { fns, state, sandbox } = historyHarness(() => new Promise(resolve => { complete = resolve; }));
    const pending = fns[loader]();
    const replacement = { session: { session_id: "history-task" }, messages: [{ message_id: "reopened" }] };
    state.workspaceDetail = replacement;
    sandbox.workspaceSelectionGeneration += 2;
    complete({ items: [{ message_id: "stale", action_id: "stale" }], has_more: false });
    await pending;
    assert.equal(state.workspaceDetail, replacement);
    assert.equal(state.workspaceDetail.messages[0].message_id, "reopened");
    assert.equal(state.workspaceDetail.conversation_actions, undefined);
  });
}

test("prepending history preserves the reading offset instead of pinning a short page to the bottom", () => {
  const state = createStudioState({ activeNav: "orchestrator", workspaceDetail: { session: { session_id: "history-task" } } });
  const frames = [];
  let chat = { scrollTop: 0, scrollHeight: 400, clientHeight: 400 };
  const { fns } = createAppRenderHarness({
    functions: ["captureTaskWorkspaceScroll", "restoreTaskWorkspaceScroll"], state,
    globals: {
      TASK_CONVERSATION_PIN_THRESHOLD_PX: 80,
      document: { querySelector: selector => selector === ".task-conversation-rail .task-conversation-scroll" ? chat : null },
      window: { scrollX: 0, scrollY: 0, matchMedia: () => ({ matches: false }), requestAnimationFrame: callback => frames.push(callback) },
    },
  });
  const snapshot = fns.captureTaskWorkspaceScroll({ prependConversation: true });
  assert.equal(snapshot.chatPinnedToBottom, true);
  chat = { scrollTop: 0, scrollHeight: 1900, clientHeight: 400 };
  fns.restoreTaskWorkspaceScroll(snapshot);
  frames.forEach(callback => callback());
  assert.equal(chat.scrollTop, 1500);
  state.workspaceDetail.session.session_id = "different-task";
  chat.scrollTop = 20;
  fns.restoreTaskWorkspaceScroll(snapshot);
  assert.equal(chat.scrollTop, 20);
});

test("scroll history wiring is passive and the conversation scrollbar is hidden without disabling overflow", () => {
  const source = readAppSource();
  assert.match(source, /addEventListener\("scroll", handleConversationHistoryScroll, \{ capture: true, passive: true \}\)/);
  assert.match(source, /addEventListener\("wheel", handleConversationHistoryScroll, \{ passive: true \}\)/);
  const styles = readSource("src/styles.css");
  assert.match(styles, /\.task-conversation-scroll\s*\{[^}]*overflow-y: auto;[^}]*scrollbar-width: none;/);
  assert.match(styles, /\.task-conversation-scroll::-webkit-scrollbar\s*\{[^}]*display: none;/);
});

test("the visible message anchors history even when other content changes height during the fetch", () => {
  const state = createStudioState({ activeNav: "orchestrator", workspaceDetail: { session: { session_id: "history-task" } } });
  let anchorTop = 100;
  const chat = { scrollTop: 60, scrollHeight: 6000, clientHeight: 400,
    getBoundingClientRect: () => ({ top: 50 }),
    querySelectorAll: () => [{ dataset: { conversationMessageId: "reading-message" },
      getBoundingClientRect: () => ({ top: anchorTop-chat.scrollTop, bottom: anchorTop-chat.scrollTop+400 }) }],
  };
  const { fns } = createAppRenderHarness({
    functions: ["captureTaskWorkspaceScroll", "restoreTaskWorkspaceScroll"], state,
    globals: { TASK_CONVERSATION_PIN_THRESHOLD_PX: 80,
      document: { querySelector: selector => selector === ".task-conversation-rail .task-conversation-scroll" ? chat : null },
      window: { scrollX: 0, scrollY: 0, matchMedia: () => ({ matches: false }), requestAnimationFrame: callback => callback() },
    },
  });
  const snapshot = fns.captureTaskWorkspaceScroll({ prependConversation: true });
  assert.equal(snapshot.chatAnchorOffset, -10);
  anchorTop = 1530;
  chat.scrollTop = 0;
  chat.scrollHeight = 9000;
  fns.restoreTaskWorkspaceScroll(snapshot);
  assert.equal(chat.scrollTop, 1490);
  assert.equal(chat.querySelectorAll()[0].getBoundingClientRect().top-chat.getBoundingClientRect().top, -10);
});

test("refresh keeps a small upward scroll instead of pulling the reader back to the bottom", () => {
  const state = createStudioState({ activeNav: "orchestrator", workspaceDetail: { session: { session_id: "reading-task" } } });
  const frames = [];
  let chat = { scrollTop: 940, scrollHeight: 1500, clientHeight: 500 };
  const { fns } = createAppRenderHarness({
    functions: ["captureTaskWorkspaceScroll", "restoreTaskWorkspaceScroll"], state,
    globals: {
      TASK_CONVERSATION_PIN_THRESHOLD_PX,
      document: { querySelector: selector => selector === ".task-conversation-rail .task-conversation-scroll" ? chat : null },
      window: { scrollX: 0, scrollY: 0, matchMedia: () => ({ matches: false }), requestAnimationFrame: callback => frames.push(callback) },
    },
  });
  const snapshot = fns.captureTaskWorkspaceScroll();
  assert.equal(snapshot.chatPinnedToBottom, false);
  chat = { scrollTop: 0, scrollHeight: 1800, clientHeight: 500 };
  fns.restoreTaskWorkspaceScroll(snapshot);
  frames.splice(0).forEach(callback => callback());
  assert.equal(chat.scrollTop, 940);
  chat.scrollTop = 1300;
  const bottomSnapshot = fns.captureTaskWorkspaceScroll();
  assert.equal(bottomSnapshot.chatPinnedToBottom, true);
  chat = { scrollTop: 0, scrollHeight: 2000, clientHeight: 500 };
  fns.restoreTaskWorkspaceScroll(bottomSnapshot);
  frames.splice(0).forEach(callback => callback());
  assert.equal(chat.scrollTop, chat.scrollHeight);
});

test("short streaming replies respect the reading position and resume following at the bottom", () => {
  const frames = [];
  const chat = { isConnected: true, scrollTop: 940, scrollHeight: 1500, clientHeight: 500 };
  const state = createStudioState({ conversationStream: { requestId: "reply", text: "Short reply" } });
  const { fns } = createAppRenderHarness({
    functions: ["updateConversationStreamDom"], state,
    globals: {
      shouldStickConversationToLatest,
      CSS: { escape: value => value },
      document: { querySelector: selector => selector === ".task-conversation-rail .task-conversation-scroll" ? chat : null },
      window: { requestAnimationFrame: callback => frames.push(callback) },
    },
  });
  fns.updateConversationStreamDom();
  assert.equal(chat.scrollTop, 940);
  assert.equal(frames.length, 0);
  chat.scrollTop = 1000;
  fns.updateConversationStreamDom();
  frames.forEach(callback => callback());
  assert.equal(chat.scrollTop, chat.scrollHeight);
});
