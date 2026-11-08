// DOM-level regression coverage for the conversation execution timeline
// (Kimi/Codex-style turn/step disclosure) without a browser: the real
// app.js render functions are executed against fixture state through
// test/helpers/app-render-harness.mjs.

import test from "node:test";
import assert from "node:assert/strict";
import { conversationMessageContent, conversationMessageIdentity, mergeConversationMessages } from "../src/task-workspace-model.js";

import { createAppRenderHarness as createRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import { conversationEvidenceWarningPresentation, renderConversationCompletionMarkup } from "../src/task-recovery-view.js";
import {
  buildConversationTurnTimeline,
  conversationTimelineCopy,
  conversationTurnHeadline,
  conversationTurnStatusLabel,
} from "../src/conversation-timeline-model.js";
import { formatWorkspaceBytes } from "../src/workspace-change-diff-model.js";
import { agentFieldLabel, visibleAgentResultEntries } from "../src/agent-conversation-presenter.js";
import { delegatedAgentLiveness } from "../src/agent-dag-liveness-model.js";

function createAppRenderHarness(options) {
  return createRenderHarness({ ...options,
    functions: [...options.functions, "isActionLoading"], globals: {
    conversationEvidenceWarningPresentation, renderConversationCompletionMarkup, ...options.globals,
  } });
}

function action(input = {}) {
  return {
    action_id: input.action_id || `act-${Math.random().toString(36).slice(2, 8)}`,
    tool_name: input.tool_name || "workspace_read_text",
    turn_request_id: input.turn_request_id === undefined ? "req-1" : input.turn_request_id,
    arguments: input.arguments || {},
    result: input.result ?? null,
    error_code: input.error_code ?? null,
    status: input.status || "succeeded",
    risk_level: "T0",
    executor: "control-plane",
    created_at: input.created_at || "2026-04-28T10:00:00.000Z",
    completed_at: input.completed_at || "2026-04-28T10:00:02.000Z",
  };
}

function createTimelineHarness(stateOverrides = {}) {
  const state = createStudioState(stateOverrides);
  const harness = createAppRenderHarness({
    functions: ["renderConversationTurnTimelineBlock", "renderConversationMessageTurns", "renderConversationOrphanTurns"],
    globals: {
      buildConversationTurnTimeline,
      conversationTimelineCopy,
      conversationTurnHeadline,
      conversationTurnStatusLabel,
      formatWorkspaceBytes,
      agentFieldLabel,
      visibleAgentResultEntries,
    },
    state,
  });
  return { state, ...harness.fns };
}

test("historical turns render collapsed behind the step-count headline", () => {
  const { renderConversationTurnTimelineBlock } = createTimelineHarness();
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      action({ action_id: "a1", created_at: "2026-04-28T10:00:00.000Z" }),
      action({ action_id: "a2", created_at: "2026-04-28T10:00:03.000Z" }),
      action({ action_id: "a3", created_at: "2026-04-28T10:00:06.000Z" }),
    ],
  });
  const html = renderConversationTurnTimelineBlock(timeline.turns[0]);
  assert.match(html, /data-conversation-turn-key="turn:req-1"/);
  assert.match(html, /<summary>[\s\S]*?3 个步骤/);
  // Completed historical turns must NOT start expanded.
  assert.ok(!/data-conversation-turn-key="turn:req-1"\s+open>/.test(html));
});

test("a verified planning correction is a recovered history entry, not a task failure warning", () => {
  const { renderConversationTurnTimelineBlock } = createTimelineHarness();
  const timeline = buildConversationTurnTimeline({ conversationActions: [
    action({ action_id: "bad-plan", tool_name: "dag_propose", status: "failed", error_code: "invalid_arguments" }),
    action({ action_id: "good-plan", tool_name: "dag_propose", created_at: "2026-04-28T10:00:03.000Z" }),
  ], messages: [{ message_id: "ready", role: "orchestrator", content: { action_ids: ["bad-plan", "good-plan"],
    completion_contract: { status: "satisfied", failed_action_ids: [], successful_action_ids: ["good-plan"] } } }] });
  const html = renderConversationTurnTimelineBlock(timeline.turns[0]);
  assert.match(html, /2 个步骤 · 1 已恢复/);
  assert.doesNotMatch(html.match(/<summary>[\s\S]*?<\/summary>/u)?.[0] || "", /失败|警告/);
  assert.match(html, /invalid_arguments/);
});

test("user expansion state survives re-render (the 40ms refresh contract)", () => {
  // updateConversationStreamDom rewrites the timeline innerHTML every 40ms;
  // the toggle listener records user intent in state.ui so each rewrite keeps
  // the user's open/closed choice. This test pins that render-side contract.
  const expanded = createTimelineHarness({
    ui: { conversationTurnExpanded: { "turn:req-1": true } },
  });
  const timeline = buildConversationTurnTimeline({
    conversationActions: [action({ action_id: "a1" })],
  });
  const openHtml = expanded.renderConversationTurnTimelineBlock(timeline.turns[0]);
  assert.ok(/data-conversation-turn-key="turn:req-1"\s+open>/.test(openHtml));

  // A user's explicit collapsed state for a live turn must survive the next
  // refresh tick.
  const foldedLive = createTimelineHarness({
    ui: { conversationTurnExpanded: { "live:req-live": false } },
  });
  const liveTimeline = buildConversationTurnTimeline({
    conversationActions: [],
    stream: {
      requestId: "req-live",
      toolProgress: [{ actionId: "s1", toolName: "workspace_read_text", status: "running", summary: "查看 a.ts" }],
    },
  });
  const liveHtml = foldedLive.renderConversationTurnTimelineBlock(liveTimeline.liveTurn, { live: true });
  assert.ok(/data-conversation-turn-key="live:req-live"/.test(liveHtml));
  assert.ok(!/data-conversation-turn-key="live:req-live"\s+open>/.test(liveHtml));
});

test("live turns default to collapsed and carry the live marker", () => {
  const { renderConversationTurnTimelineBlock } = createTimelineHarness();
  const timeline = buildConversationTurnTimeline({
    conversationActions: [action({ action_id: "a1", turn_request_id: "req-live" })],
    stream: {
      requestId: "req-live",
      toolProgress: [
        { actionId: "a1", toolName: "workspace_read_text", status: "succeeded", summary: "查看 a.ts" },
        { actionId: "a2", toolName: "workspace_run_command", status: "running", summary: "npm test" },
      ],
    },
  });
  const html = renderConversationTurnTimelineBlock(timeline.liveTurn, { live: true });
  assert.match(html, /conversation-turn-timeline info is-live/);
  assert.ok(!/data-conversation-turn-key="live:req-live"\s+open>/.test(html));
  assert.match(html, /2 个步骤 · 1 运行中/);
  assert.match(html, /npm test/);

  const expanded = createTimelineHarness({
    ui: { conversationTurnExpanded: { "live:req-live": true } },
  });
  const expandedHtml = expanded.renderConversationTurnTimelineBlock(timeline.liveTurn, { live: true });
  assert.ok(/data-conversation-turn-key="live:req-live"\s+open>/.test(expandedHtml));
});

test("live waterfall turns render the chronological execution rail", () => {
  const { renderConversationTurnTimelineBlock } = createTimelineHarness();
  const timeline = buildConversationTurnTimeline({
    stream: {
      requestId: "req-waterfall-ui",
      waterfall: true,
      toolProgress: [
        { actionId: "first", toolName: "workspace_read_text", status: "succeeded", summary: "Viewed package.json" },
        { actionId: "current", toolName: "workspace_run_command", status: "running", summary: "npm test" },
        { actionId: "last", toolName: "workspace_read_text", status: "succeeded", summary: "Viewed test output" },
      ],
    },
  });
  const html = renderConversationTurnTimelineBlock(timeline.liveTurn, { live: true, waterfall: true });

  assert.match(html, /conversation-turn-timeline info is-live waterfall/);
  assert.doesNotMatch(html, /data-conversation-turn-key="live:req-waterfall-ui"\s+open>/);
  assert.match(html, /<small>运行中<\/small>/);
  assert.ok(html.indexOf("Viewed package.json") < html.indexOf("npm test"));
  assert.ok(html.indexOf("npm test") < html.indexOf("Viewed test output"));
  assert.equal((html.match(/conversation-turn-step /g) || []).length, 3);
  assert.match(html, /conversation-turn-step info is-running/);
});

test("live tools keep escaped query and command arguments inside the collapsed timeline", () => {
  const { renderConversationTurnTimelineBlock } = createTimelineHarness();
  const stream = { requestId: "visible-tools", waterfall: true, toolProgress: [
    { actionId: "search", toolName: "web_search", status: "running", arguments: { query: "广州天气 <script>" }, createdAt: "2026-10-10T10:00:00Z" },
    { actionId: "command", toolName: "workspace_run_command", status: "succeeded", arguments: { command: "node", args: ["--version"] }, result: { stdout: "v24.0.0" } },
  ] };
  const live = buildConversationTurnTimeline({ stream }).liveTurn;
  const html = renderConversationTurnTimelineBlock(live, { live: true, waterfall: true });
  assert.doesNotMatch(html, /data-conversation-turn-key="live:visible-tools"\s+open>/);
  assert.match(html, /conversation-turn-step-preview[\s\S]*?广州天气 &lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /node &quot;--version&quot;/);
  assert.match(html, /conversation-turn-step-result">v24.0.0/);
  assert.ok(html.indexOf("conversation-turn-step-preview") < html.indexOf("conversation-turn-step-detail"));
  assert.equal(live.steps[0].detail.response, null);
  assert.equal(live.steps[0].key, "action:search");
  const collapsed = createTimelineHarness({ ui: { conversationTurnExpanded: { "live:visible-tools": false } } });
  assert.doesNotMatch(collapsed.renderConversationTurnTimelineBlock(live, { live: true, waterfall: true }), /data-conversation-turn-key="live:visible-tools"\s+open>/);
});

test("earlier tool pages merge without dropping current receipts", async () => {
  const state = createStudioState({ workspaceDetail: { session: { session_id: "task-tools" },
    conversation_actions: [{ action_id: "new", tool_name: "web_search", status: "succeeded" }],
    conversation_action_summary: { has_more: true, next_before_action_id: "new", loading: false } } });
  let requested = "";
  const { fns } = createAppRenderHarness({ functions: ["loadEarlierConversationActions"],
    exclude: ["getWorkspaceSessionId", "request", "renderTaskWorkspaceSurface", "cacheSessionWorkspace"], state,
    globals: { getWorkspaceSessionId: (detail) => detail?.session?.session_id, renderTaskWorkspaceSurface() {}, cacheSessionWorkspace() {},
      request: async (url) => { requested = url; return { items: [{ action_id: "old", status: "succeeded" }, { action_id: "new", status: "running" }], has_more: false, next_before_action_id: "old" }; } } });
  await fns.loadEarlierConversationActions();
  assert.match(requested, /conversation-actions\?limit=100&before=new$/);
  assert.equal(state.workspaceDetail.conversation_actions.length, 2);
  assert.equal(state.workspaceDetail.conversation_actions.find((entry) => entry.action_id === "new").status, "succeeded");
  assert.equal(state.workspaceDetail.conversation_action_summary.has_more, false);
});

test("deduplicated provider replies retain their tool timeline under the visible message identity", () => {
  const { fns } = createAppRenderHarness({ functions: ["getVisibleOrchestratorMessages"], state: createStudioState(),
    globals: { conversationMessageIdentity, mergeConversationMessages } });
  const messages = [
    { message_id: "user", role: "user", content: { text: "Search pi" } },
    { message_id: "provider", role: "orchestrator", kind: "text", content: { text: "Done", response_source: "provider", action_ids: ["search"] } },
    { message_id: "saved-copy", role: "orchestrator", kind: "text", content: { text: "Done" } },
  ];
  const visible = fns.getVisibleOrchestratorMessages(messages);
  assert.equal(visible.length, 2);
  const timeline = buildConversationTurnTimeline({ messages: visible,
    conversationActions: [action({ action_id: "search", tool_name: "web_search", arguments: { query: "pi" } })] });
  assert.equal(timeline.turnsByMessageId[visible[1].message_id].length, 1);
  assert.match(readAppSource(), /const showOptimisticUser[\s\S]*?conversationTimelineProjection\(\{\s*messages: visible,/);
});

test("live timeline cache does not rebuild for text-only stream deltas", () => {
  let builds = 0;
  const harness = createAppRenderHarness({
    functions: ["cachedConversationLiveTurn"],
    globals: {
      buildConversationTurnTimeline: (input) => {
        builds += 1;
        return buildConversationTurnTimeline(input);
      },
      EMPTY_CONVERSATION_ACTIONS: Object.freeze([]),
      conversationActionTurnIndexCache: new WeakMap(),
      conversationLiveTimelineCache: new WeakMap(),
    },
    state: createStudioState(),
  });
  const actions = [action({ action_id: "a1", turn_request_id: "req-live" })];
  const stream = {
    requestId: "req-live",
    text: "first",
    toolProgressRevision: 0,
    toolProgress: [{ actionId: "a1", toolName: "workspace_read_text", status: "succeeded", summary: "查看 a.ts" }],
  };
  const first = harness.fns.cachedConversationLiveTurn(stream, actions);
  stream.text = "first plus another provider delta";
  const second = harness.fns.cachedConversationLiveTurn(stream, actions);
  assert.equal(second, first);
  assert.equal(builds, 1);

  stream.toolProgressRevision += 1;
  harness.fns.cachedConversationLiveTurn(stream, actions);
  assert.equal(builds, 2);
});

test("completed stream stays visible until the durable assistant message arrives", () => {
  const harness = createAppRenderHarness({
    functions: ["conversationStreamHasDurableReply"],
    state: createStudioState(),
  });
  const stream = {
    requestId: "req-complete",
    completed: true,
    completedMessageId: "assistant-1",
    text: "The final response",
  };

  assert.equal(harness.fns.conversationStreamHasDurableReply(stream, []), false);
  assert.equal(harness.fns.conversationStreamHasDurableReply(stream, [
    { message_id: "assistant-1", role: "orchestrator", content: { text: "The final response" } },
  ]), true);
  assert.equal(harness.fns.conversationStreamHasDurableReply(stream, [
    { message_id: "other", role: "user", content: { text: "The final response" } },
  ]), false);
});

test("legacy completed snapshots reconcile by exact response text when no message id is exposed", () => {
  const harness = createAppRenderHarness({
    functions: ["conversationStreamHasDurableReply"],
    state: createStudioState(),
  });
  const stream = {
    requestId: "req-legacy",
    completed: true,
    completedMessageId: "",
    text: "Saved answer",
  };
  assert.equal(harness.fns.conversationStreamHasDurableReply(stream, [
    { message_id: "assistant-legacy", role: "orchestrator", content: { text: "Saved answer" } },
  ]), true);
});

test("incomplete Provider replies render a durable interrupted status with saved step evidence", () => {
  const harness = createAppRenderHarness({
    functions: ["conversationCompletionPresentation", "renderConversationCompletionNotice"],
    globals: {
      escapeHtml: (value) => String(value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;"),
    },
    state: createStudioState(),
  });
  const message = {
    content: {
      completion_contract: {
        status: "incomplete",
        reason: "Provider interrupted after completed tools.",
        successful_action_ids: ["a1", "a2", "a3"],
        failed_action_ids: [],
      },
    },
  };
  const presentation = harness.fns.conversationCompletionPresentation(message);
  assert.deepEqual(
    JSON.parse(JSON.stringify(presentation)),
    {
      status: "interrupted",
      tone: "danger",
      title: "Model response interrupted",
      detail: "Provider interrupted after completed tools.",
      successful: 3,
      failed: 0,
    },
  );
  const html = harness.fns.renderConversationCompletionNotice(message);
  assert.match(html, /Model response interrupted/);
  assert.match(html, /3 completed steps; progress is saved/);
});

test("Web infrastructure failures are not presented as interrupted model responses", () => {
  const state = createStudioState({ workspaceDetail: { session: { session_id: "weather" }, conversation_actions: [
    { action_id: "dns", tool_name: "web_search", status: "failed", error_code: "web_fake_ip_resolution_failed" },
    { action_id: "search", tool_name: "web_search", status: "failed", error_code: "web_search_unavailable" },
  ] } });
  const { fns } = createAppRenderHarness({ functions: ["conversationCompletionPresentation"], state });
  for (const reason of [
    "Web lookup is unavailable (web_search_unavailable). Required Web evidence was not retrieved.",
    "The Provider returned 2 unresolved tool action failure(s); the task is not complete until they are resolved. Required Web evidence is still insufficient.",
  ]) {
    const source = { session_id: "weather", completionContract: { status: "incomplete", reason,
      auto_resume_eligible: false, successful_action_ids: [], failed_action_ids: ["dns", "search"] } };
    const presentation = fns.conversationCompletionPresentation(source);
    assert.equal(presentation.title, "Web lookup unavailable");
    assert.equal(presentation.tone, "warn");
    assert.equal(presentation.failed, 2);
    assert.match(presentation.detail, /live facts remain unverified/u);
    assert.doesNotMatch(presentation.detail, /The Provider returned/u);
    if (reason.startsWith("The Provider")) {
      assert.equal(fns.conversationCompletionPresentation({ ...source, session_id: "other" }).title, "Model response interrupted");
      state.workspaceDetail.conversation_actions[1].tool_name = "workspace_write_text";
      assert.equal(fns.conversationCompletionPresentation(source).title, "Model response interrupted");
    }
  }
});

test("missing evidence keeps a clear warning with diagnostics collapsed and no forced resume", () => {
  const { fns } = createAppRenderHarness({ functions: ["conversationCompletionPresentation", "renderConversationCompletionNotice"],
    globals: { escapeHtml: value => String(value) }, state: createStudioState() });
  const source = { completionContract: { status: "satisfied", reason: "Normal stop", successful_action_ids: [],
    failed_action_ids: ["web-failure"], evidence_warnings: ["Source unavailable; requested facts remain unverified."] } };
  const presentation = fns.conversationCompletionPresentation(source);
  assert.equal(presentation.status, "completed");
  assert.equal(presentation.failed, 1);
  const html = fns.renderConversationCompletionNotice(source);
  assert.match(html, /部分信息尚未核实/u);
  assert.match(html, /<details class="conversation-completion-diagnostics"><summary>查看执行详情<\/summary>/u);
  assert.ok(html.indexOf("Source unavailable") > html.indexOf("<details"));
  assert.doesNotMatch(html, /progress is saved|completed steps|failed steps/u);
  assert.doesNotMatch(html, /Model response interrupted|Response paused|Action required|data-action=/u);
});

test("the reported weather session presents failed attempts separately from final evidence limitations", () => {
  const { fns } = createAppRenderHarness({ functions: ["conversationCompletionPresentation", "renderConversationCompletionNotice"],
    globals: { escapeHtml: value => String(value) }, state: createStudioState() });
  const searchWarning = "web_search: web_search_unavailable. The failed receipt is retained; it does not verify the requested facts.";
  const fetchWarning = "web_fetch: web_dns_failed. The failed receipt is retained; it does not verify the requested facts.";
  const contract = { status: "satisfied", successful_action_ids: ["t1", "s1", "t2", "t3", "fetch", "read"],
    failed_action_ids: ["search", "dns"], evidence_warnings: [searchWarning, searchWarning, fetchWarning] };
  const source = { content: { completion_contract: contract } };
  const presentation = fns.conversationCompletionPresentation(source);
  assert.equal(presentation.tone, "info");
  assert.equal(presentation.title, "回复已生成，部分工具尝试失败");
  const html = fns.renderConversationCompletionNotice(source);
  const visible = html.slice(0, html.indexOf("<details"));
  assert.doesNotMatch(visible, /web_search_unavailable|web_dns_failed|source limitations|尚未核实|6|2/u);
  assert.equal(html.split(searchWarning).length - 1, 1);
  assert.match(html, /工具调用：6 次成功，2 次失败/u);
  assert.equal(contract.evidence_warnings.length, 3, "the durable receipts remain unchanged");

  contract.evidence_warnings.push("The requested Web facts or source document were not retrieved as sufficient evidence. This completed turn is not a verified business result.");
  assert.equal(fns.conversationCompletionPresentation(source).tone, "warn");
  assert.equal(fns.conversationCompletionPresentation(source).title, "部分信息尚未核实");
});

test("streaming tool updates respect the user's disclosure choice in every execution state", () => {
  const { state, renderConversationTurnTimelineBlock } = createTimelineHarness();
  const stream = { requestId: "disclosure", waterfall: true, toolProgress: [] };
  for (const status of ["running", "failed", "succeeded"]) {
    stream.toolProgress = [{ actionId: "fetch", toolName: "web_fetch", status, arguments: { url: "https://weather.example" } }];
    const turn = buildConversationTurnTimeline({ stream }).liveTurn;
    assert.doesNotMatch(renderConversationTurnTimelineBlock(turn, { live: true, waterfall: true }), /data-conversation-turn-key="live:disclosure"\s+open>/u);
    state.ui.conversationTurnExpanded[turn.key] = true;
    assert.match(renderConversationTurnTimelineBlock(turn, { live: true, waterfall: true }), /data-conversation-turn-key="live:disclosure"\s+open>/u);
    state.ui.conversationTurnExpanded[turn.key] = false;
  }
});

test("blocked Provider replies use an action-required presentation", () => {
  const harness = createAppRenderHarness({
    functions: ["conversationCompletionPresentation"],
    state: createStudioState(),
  });
  const presentation = harness.fns.conversationCompletionPresentation({
    completionContract: {
      status: "blocked",
      reason: "Approval is required.",
      successful_action_ids: ["a1"],
      failed_action_ids: [],
    },
    terminalStatus: "blocked",
  });
  assert.equal(presentation.status, "blocked");
  assert.equal(presentation.title, "Action required");
  assert.equal(presentation.tone, "warn");
});

test("a failed main response distinguishes continuing delegated work from a stopped task", () => {
  const state = createStudioState({ workspaceDetail: { session: { session_id: "parent" }, agent_dag: { dag_id: "dag", status: "running" } } });
  const { fns } = createAppRenderHarness({ functions: ["conversationCompletionPresentation"], globals: { delegatedAgentLiveness }, state });
  const source = { session_id: "parent", content: { completion_contract: { status: "incomplete", reason: "Reply validation failed." } } };
  const presentation = fns.conversationCompletionPresentation(source);
  assert.match(presentation.title, /Agents still running/);
  assert.match(presentation.detail, /Reply validation failed/);
  assert.match(presentation.detail, /continue independently/);
  state.workspaceDetail.agent_dag.status = "waiting_human";
  assert.equal(fns.conversationCompletionPresentation(source).title, "Model response interrupted");
});

test("queued Sub Agents with no runner offer Resume instead of claiming they are running", () => {
  const escapeHtml = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const queued = { status: "queued", updated_at: "2026-09-26T02:37:32.000Z" };
  const state = createStudioState({
    actionLoading: {},
    workspaceDetail: {
      session: { session_id: "parent" },
      agent_dag: { dag_id: "agent_dag_cf85", status: "ready", updated_at: "2026-09-26T02:37:32.000Z", nodes: [queued, queued, queued, queued] },
    },
  });
  const { fns } = createAppRenderHarness({
    functions: ["conversationCompletionPresentation", "renderConversationCompletionNotice"],
    globals: { delegatedAgentLiveness, escapeHtml },
    state,
  });
  const source = { session_id: "parent", content: { completion_contract: { status: "incomplete", reason: "Reply validation failed.", successful_action_ids: ["a"], failed_action_ids: [] } } };
  const presentation = fns.conversationCompletionPresentation(source);
  assert.equal(presentation.title, "Sub Agents are waiting to resume");
  assert.doesNotMatch(presentation.title, /still running/);
  assert.equal(presentation.tone, "warn");
  assert.equal(presentation.resumeDagId, "agent_dag_cf85");
  const html = fns.renderConversationCompletionNotice(source);
  assert.match(html, /data-action="resume-task-agents"/);
  assert.match(html, /data-dag-id="agent_dag_cf85"/);
  assert.match(html, />Resume Agents</);
  state.actionLoading = { "task-agent-dag-resume:agent_dag_cf85": true };
  assert.match(fns.renderConversationCompletionNotice(source), /disabled>Resume Agents/);
  state.workspaceDetail.agent_dag.nodes = [{ ...queued, status: "running" }, queued];
  assert.match(fns.conversationCompletionPresentation(source).title, /Agents still running/);
  assert.doesNotMatch(fns.renderConversationCompletionNotice(source), /resume-task-agents/);
});

test("a final summary that failed its check is shown as a draft with Retry final summary", () => {
  const escapeHtml = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const state = createStudioState({
    actionLoading: {},
    workspaceDetail: { session: { session_id: "parent" }, agent_dag: { dag_id: "agent_dag_17d7", status: "completed", nodes: [{ status: "completed" }] } },
  });
  const { fns } = createAppRenderHarness({
    functions: ["conversationCompletionPresentation", "renderConversationCompletionNotice"],
    globals: { delegatedAgentLiveness, escapeHtml },
    state,
  });
  const draft = {
    session_id: "parent",
    content: {
      text: "# Final summary draft",
      agent_dag_id: "agent_dag_17d7",
      orchestration_summary_draft: true,
      completion_contract: { status: "incomplete", reason: "The response still describes pending work.", successful_action_ids: [], failed_action_ids: [] },
    },
  };
  const presentation = fns.conversationCompletionPresentation(draft);
  assert.equal(presentation.title, "Final summary not verified");
  assert.equal(presentation.tone, "warn");
  assert.match(presentation.detail, /still describes pending work/);
  assert.match(presentation.detail, /Completed Sub Agent work is kept/);
  assert.equal(presentation.summaryDagId, "agent_dag_17d7");
  const html = fns.renderConversationCompletionNotice(draft);
  assert.match(html, /data-action="retry-task-summary"/);
  assert.match(html, /data-dag-id="agent_dag_17d7"/);
  assert.doesNotMatch(html, /resume-task-agents/);
  state.actionLoading = { "task-agent-dag-summary:agent_dag_17d7": true };
  assert.match(fns.renderConversationCompletionNotice(draft), /disabled>Retry final summary/);
  state.workspaceDetail.agent_dag.aggregation = { status: "completed" };
  assert.equal(fns.conversationCompletionPresentation(draft).title, "Final summary recovered");
  assert.doesNotMatch(fns.renderConversationCompletionNotice(draft), /retry-task-summary/);
  delete state.workspaceDetail.agent_dag.aggregation;
  state.workspaceDetail.agent_dag.state_revision = 26;
  state.workspaceDetail.session.metadata = { latest_aggregated_agent_dag_id: "agent_dag_17d7", latest_agent_dag_aggregation_status: "completed", latest_agent_dag_aggregation_state_revision: 26 };
  assert.doesNotMatch(fns.renderConversationCompletionNotice(draft), /retry-task-summary/);
  state.workspaceDetail.agent_dag.state_revision = 27;
  assert.match(fns.renderConversationCompletionNotice(draft), /retry-task-summary/);
  state.workspaceDetail.agent_dag.state_revision = 26;
  state.workspaceDetail.agent_dag.dag_id = "another-workflow";
  assert.match(fns.renderConversationCompletionNotice(draft), /retry-task-summary/);
});

test("turns waiting on the user default to collapsed", () => {
  const { renderConversationTurnTimelineBlock } = createTimelineHarness();
  const timeline = buildConversationTurnTimeline({
    conversationActions: [action({
      action_id: "gate-1",
      tool_name: "workspace_apply_operations",
      arguments: { operations: [{ path: "a.ts", content: "x" }] },
      status: "waiting_human",
    })],
  });
  const turn = timeline.turns[0];
  assert.equal(turn.status, "waiting_human");
  const html = renderConversationTurnTimelineBlock(turn);
  assert.match(html, /conversation-turn-timeline warn/);
  assert.ok(!/data-conversation-turn-key="turn:req-1"\s+open>/.test(html));
});

test("long read-only runs render as one collapsed merged disclosure with nested children", () => {
  const { renderConversationTurnTimelineBlock } = createTimelineHarness();
  const timeline = buildConversationTurnTimeline({
    conversationActions: Array.from({ length: 5 }, (_, index) => action({
      action_id: `r${index}`,
      arguments: { path: `f${index}.ts` },
      created_at: `2026-04-28T10:0${index}:00.000Z`,
    })),
  });
  const html = renderConversationTurnTimelineBlock(timeline.turns[0]);
  assert.match(html, /conversation-turn-step merged/);
  assert.match(html, /使用了 5 个工具/);
  assert.match(html, /conversation-turn-step-children/);
  const merged = html.match(/<details class="conversation-turn-step merged[^>]*data-conversation-step-key="merged:[^"]+"[^>]*>/);
  assert.ok(merged, "merged tools use a native disclosure");
  assert.ok(!/\sopen>$/.test(merged[0]), "merged tools start collapsed");
  // Folded children remain available inside the disclosure.
  assert.match(html, /查看 f0\.ts/);
  assert.match(html, /查看 f4\.ts/);
  // …and the collapsed headline still counts the flattened steps.
  assert.match(html, /5 个步骤/);
});

test("failed steps are never folded: danger tone, collapsed detail, failure headline", () => {
  const { renderConversationTurnTimelineBlock } = createTimelineHarness();
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      action({ action_id: "r1", arguments: { path: "f1.ts" }, created_at: "2026-04-28T10:00:00.000Z" }),
      action({ action_id: "r2", arguments: { path: "f2.ts" }, created_at: "2026-04-28T10:01:00.000Z" }),
      action({
        action_id: "bad",
        tool_name: "workspace_run_command",
        arguments: { command: "rm -rf /" },
        status: "failed",
        error_code: "command_failed",
        created_at: "2026-04-28T10:02:00.000Z",
      }),
      action({ action_id: "r3", created_at: "2026-04-28T10:03:00.000Z" }),
      action({ action_id: "r4", created_at: "2026-04-28T10:04:00.000Z" }),
    ],
  });
  const turn = timeline.turns[0];
  assert.equal(turn.status, "failed");
  const html = renderConversationTurnTimelineBlock(turn);
  assert.match(html, /conversation-turn-timeline danger/);
  assert.match(html, /5 个步骤 · 1 失败/);
  // The failed step's Request/Response detail starts expanded…
  const failedDetail = html.match(/<details class="conversation-turn-step-detail" data-conversation-step-key="action:bad"[^>]*>/);
  assert.ok(failedDetail, "failed step detail is present");
  assert.ok(!/\sopen>$/.test(failedDetail[0]));
  assert.match(html, /command_failed/);
  // …while the successful read steps keep their details folded.
  const okDetail = html.match(/<details class="conversation-turn-step-detail" data-conversation-step-key="action:r1"[^>]*>/);
  assert.ok(okDetail);
  assert.ok(!/\sopen>$/.test(okDetail[0]));
});

test("step detail expansion persists via conversationStepExpanded", () => {
  const { renderConversationTurnTimelineBlock } = createTimelineHarness({
    ui: { conversationStepExpanded: { "action:a1": true } },
  });
  const timeline = buildConversationTurnTimeline({
    conversationActions: [action({ action_id: "a1", arguments: { path: "src/app.js" }, result: { summary: "ok" } })],
  });
  const html = renderConversationTurnTimelineBlock(timeline.turns[0]);
  const detail = html.match(/<details class="conversation-turn-step-detail" data-conversation-step-key="action:a1"[^>]*>/);
  assert.ok(detail);
  assert.match(detail[0], /\sopen>$/);
});

test("legacy null turn_request_id actions render through synthetic legacy turns", () => {
  const { renderConversationTurnTimelineBlock } = createTimelineHarness();
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      action({ action_id: "legacy-1", turn_request_id: null, created_at: "2026-04-28T08:00:00.000Z" }),
      action({ action_id: "legacy-2", turn_request_id: null, created_at: "2026-04-28T08:01:00.000Z" }),
    ],
  });
  assert.equal(timeline.turns.length, 1);
  const turn = timeline.turns[0];
  assert.ok(turn.key.startsWith("legacy:"));
  const html = renderConversationTurnTimelineBlock(turn);
  assert.match(html, /data-conversation-turn-key="legacy:legacy-1"/);
  assert.match(html, /2 个步骤/);

  // Legacy turns participate in expansion persistence like any other turn.
  const expanded = createTimelineHarness({
    ui: { conversationTurnExpanded: { [turn.key]: true } },
  });
  const openHtml = expanded.renderConversationTurnTimelineBlock(turn);
  assert.ok(new RegExp(`data-conversation-turn-key="${turn.key}"\\s+open>`).test(openHtml));
});

test("renderConversationMessageTurns attaches claimed turns to their orchestrator message", () => {
  const { renderConversationMessageTurns } = createTimelineHarness();
  const timeline = buildConversationTurnTimeline({
    messages: [
      { message_id: "m-user", role: "user", content: { text: "hi" } },
      { message_id: "m-orch", role: "orchestrator", content: { text: "done", action_ids: ["a1"] } },
    ],
    conversationActions: [action({ action_id: "a1", turn_request_id: "req-9" })],
  });
  const claimed = renderConversationMessageTurns(
    { message_id: "m-orch", role: "orchestrator", content: { text: "done", action_ids: ["a1"] } },
    timeline,
  );
  assert.match(claimed, /data-conversation-turn-key="turn:req-9"/);
  // Unclaimed messages render nothing.
  const unclaimed = renderConversationMessageTurns(
    { message_id: "m-other", role: "orchestrator", content: { text: "unrelated" } },
    timeline,
  );
  assert.equal(unclaimed, "");
});

test("orphan history is dated and rendered at its chronological anchor, outside the current stream", () => {
  const { renderConversationOrphanTurns } = createTimelineHarness();
  const timeline = buildConversationTurnTimeline({
    conversationActions: [action({ action_id: "old-step", turn_request_id: "old-turn" })],
    messages: [{ message_id: "new-user", role: "user", created_at: "2026-04-28T11:00:00Z", content: { text: "Show the preview" } }],
    stream: { requestId: "new-turn", toolProgress: [] },
  });
  const historical = renderConversationOrphanTurns(timeline, "new-user");
  assert.match(historical, /历史工具调用/);
  assert.ok(historical.includes(new Date("2026-04-28T10:00:00.000Z").toLocaleString()));
  assert.match(historical, /data-conversation-turn-key="turn:old-turn"/);
  assert.equal(renderConversationOrphanTurns(timeline), "");
});

test("the chat feed keeps orphan tools before the new user message and live response", () => {
  const stream = { sessionId: "session", requestId: "new-turn", userText: "Show the preview", text: "Working", toolProgress: [] };
  const state = createStudioState({ workspaceDetail: { session: { session_id: "session" },
    conversation_actions: [action({ action_id: "old-step", turn_request_id: "old-turn" })] }, conversationStream: stream });
  const { fns } = createAppRenderHarness({ functions: ["renderOrchestratorConversation"], state,
    exclude: ["renderSubAgentTaskConversation", "renderAgentActivityMessage", "renderAgentDagFinalDelivery", "renderConversationChangeReceipt", "renderMarkdown"],
    globals: { buildConversationTurnTimeline, conversationMessageContent, conversationMessageIdentity, mergeConversationMessages,
      conversationTimelineCopy, conversationTurnHeadline, conversationTurnStatusLabel, formatWorkspaceBytes,
      agentFieldLabel, visibleAgentResultEntries, EMPTY_CONVERSATION_MESSAGES: [], EMPTY_CONVERSATION_ACTIONS: [],
      conversationActionTurnIndexCache: new WeakMap(), conversationHistoryTimelineCache: new WeakMap(), conversationLiveTimelineCache: new WeakMap(),
      renderAgentDagFinalDelivery: (_message, text) => text, renderConversationChangeReceipt: () => "",
      renderWebCitationPanel: () => "", renderMarkdown: text => text || "" } });
  const messages = [{ message_id: "new-user", role: "user", created_at: "2026-04-28T11:00:00Z", content: { text: stream.userText } }];
  for (const visibleMessages of [messages, []]) {
    const html = fns.renderOrchestratorConversation(visibleMessages);
    const historical = html.indexOf('data-conversation-turn-key="turn:old-turn"');
    const user = html.indexOf(visibleMessages.length ? 'data-conversation-message-id="new-user"' : 'orchestrator-message user pending');
    const live = html.indexOf('data-conversation-stream-id="new-turn"');
    assert.ok(historical >= 0 && historical < user && user < live, "history stays before both persisted and optimistic new messages");
    assert.equal(html.split('data-conversation-turn-key="turn:old-turn"').length - 1, 1);
  }
});

test("app.js source contract: live refresh, toggle delegation, and orphan wiring stay intact", () => {
  const source = readAppSource();
  // The 40ms stream refresh must re-render the timeline through the state.ui-
  // backed renderer (that is what preserves user expansion across rewrites).
  const streamUpdateStart = source.indexOf("function updateConversationStreamDom()");
  const streamUpdateEnd = source.indexOf("function scheduleConversationStreamDomUpdate", streamUpdateStart);
  assert.ok(streamUpdateStart > 0 && streamUpdateEnd > streamUpdateStart);
  const streamUpdate = source.slice(streamUpdateStart, streamUpdateEnd);
  assert.match(streamUpdate, /toolNode\.innerHTML = renderConversationTurnTimelineBlock\(liveTurn, \{ live: true, waterfall: true \}\)/);
  assert.match(streamUpdate, /cachedConversationLiveTurn\(stream, state\.workspaceDetail\?\.conversation_actions\)/);
  assert.match(source, /toolProgressRevision = Number\(state\.conversationStream\.toolProgressRevision \|\| 0\) \+ 1/);
  // The scheduling cadence is the documented 40ms.
  assert.match(source, /\},\s*40\);/);

  // The document-level toggle listener (capture phase) persists expansion
  // intent for every disclosure family before any re-render.
  assert.match(source, /document\.addEventListener\("toggle"/);
  assert.match(source, /state\.ui\.conversationTurnExpanded\[turnTimeline\.dataset\.conversationTurnKey\] = turnTimeline\.open;/);
  assert.match(source, /state\.ui\.conversationStepExpanded\[turnStep\.dataset\.conversationStepKey\] = turnStep\.open;/);
  assert.match(source, /state\.ui\.agentActivityExpanded\[agentActivity\.dataset\.agentActivityKey\] = agentActivity\.open;/);
  assert.match(source, /state\.ui\.taskGuideGroupsExpanded\[guideGroup\.dataset\.taskGuideGroup\] = guideGroup\.open;/);

  // Historical feed wiring: claimed turns under their message, orphan turns
  // at their chronological anchor, live turn inside the streaming article.
  assert.match(source, /renderConversationMessageTurns\(message, turnTimeline\)/);
  assert.match(source, /const precedingTurns = renderConversationOrphanTurns\(turnTimeline, message\.message_id\)/);
  assert.match(source, /renderConversationTurnTimelineBlock\(turnTimeline\.liveTurn, \{ live: true, waterfall: true \}\)/);
  assert.match(source, /conversationStreamHasDurableReply\(stream, state\.workspaceDetail\?\.messages\)/);
  assert.match(source, /const refreshRequestId = completedRequestId \|\| \(/);
  assert.match(source, /stream\?\.sessionId === sessionId && stream\.completed === true/);
  assert.match(source, /state\.conversationStream\.completed = true/);
  assert.match(source, /state\.conversationStream\.completed !== true/);
  // Sub-Agent conversations reuse the same timeline rendering.
  const subAgentStart = source.indexOf("function renderSubAgentTaskConversation");
  const subAgentEnd = source.indexOf("function renderAgentDelegationPanel", subAgentStart);
  const subAgent = source.slice(subAgentStart, subAgentEnd);
  assert.match(subAgent, /conversationTimelineProjection\(\{/);
  assert.match(subAgent, /historicalTurns\.map\(\(turn\) => renderConversationTurnTimelineBlock\(turn\)\)/);
  assert.match(subAgent, /renderConversationTurnTimelineBlock\(turnTimeline\.liveTurn, \{ live: true, waterfall: true \}\)/);
});

test("active conversations expose Stop & save and turn it into a resumable interrupt", () => {
  const source = readAppSource();
  const railStart = source.indexOf("function renderTaskConversationRail");
  const railEnd = source.indexOf("function renderTaskTechnicalSection", railStart);
  const rail = source.slice(railStart, railEnd);
  assert.match(rail, /data-action="interrupt-conversation"/);
  assert.match(rail, /Stop and save progress/);
  assert.match(rail, /Task paused and saved/);
  assert.match(rail, /data-action="resume-task-checkpoint"/);

  const interruptStart = source.indexOf("async function interruptConversationTurn()");
  const interruptEnd = source.indexOf("function getWorkspaceRenderSignature", interruptStart);
  const interrupt = source.slice(interruptStart, interruptEnd);
  assert.match(interrupt, /type: "conversation\.interrupt"/);
  assert.match(interrupt, /Stopping safely and saving progress/);
  assert.match(source, /payload\.type === "conversation\.interrupted" \|\| payload\.type === "conversation\.blocked"/);
  assert.match(source, /state\.conversationStream\.terminalStatus = blocked \? "blocked" : "interrupted"/);
  assert.match(source, /scheduleConversationWorkspaceRefresh\(payload\.session_id, true, payload\.assistant_message \? requestId : ""\)/);
  assert.match(source, /if \(action === "interrupt-conversation"\) void interruptConversationTurn\(\)/);

  const runControlsStart = source.indexOf("function renderExecutionRunControls");
  const runControlsEnd = source.indexOf("function renderExecutionInterventionComposer", runControlsStart);
  const runControls = source.slice(runControlsStart, runControlsEnd);
  assert.match(runControls, /Cancel permanently/);
  assert.match(runControls, /Use Stop in the active Task conversation/);
});

test("browser screenshots render as a bounded image gallery on their step", () => {
  const harness = createTimelineHarness({
    ui: { conversationStepExpanded: { "action:shot-1": true } },
  });
  const evidence = Array.from({ length: 6 }, (_value, index) => ({
    attachment_id: `att-${index + 1}`,
    mime_type: "image/png",
    download_url: `http://127.0.0.1:4900/api/sessions/s1/attachments/att-${index + 1}/download`,
  }));
  const timeline = buildConversationTurnTimeline({ conversationActions: [
    action({
      action_id: "shot-1",
      tool_name: "browser_screenshot",
      arguments: { session: "browser-1", include_snapshot: true },
      result: { url: "https://shop.example/cart", image_evidence: [...evidence, { attachment_id: "broken" }, null] },
    }),
  ] });
  const html = harness.renderConversationTurnTimelineBlock(timeline.turns[0]);
  const gallery = html.match(/<div class="conversation-step-images">([\s\S]*?)<\/div>/u)?.[1] || "";
  assert.ok(gallery, "the step renders a screenshot gallery");
  const sources = [...gallery.matchAll(/<img src="([^"]+)"/gu)].map((match) => match[1]);
  assert.equal(sources.length, 4, "only the newest four screenshots travel to the timeline");
  assert.equal(sources[0], "http://127.0.0.1:4900/api/sessions/s1/attachments/att-3/download");
  assert.equal(sources[3], "http://127.0.0.1:4900/api/sessions/s1/attachments/att-6/download");
  assert.match(gallery, /loading="lazy" decoding="async"/u);
  assert.match(html, /<strong>截图证据<\/strong>/u);

  const plain = createTimelineHarness();
  const plainTimeline = buildConversationTurnTimeline({ conversationActions: [
    action({ action_id: "shot-2", tool_name: "browser_snapshot", result: { url: "https://shop.example/cart", text: "Cart" } }),
  ] });
  const plainHtml = plain.renderConversationTurnTimelineBlock(plainTimeline.turns[0]);
  assert.doesNotMatch(plainHtml, /conversation-step-images/u, "steps without attachments keep the plain detail");
});
