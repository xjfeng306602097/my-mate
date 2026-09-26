// DOM-level regression coverage for the conversation execution timeline
// (Kimi/Codex-style turn/step disclosure) without a browser: the real
// app.js render functions are executed against fixture state through
// test/helpers/app-render-harness.mjs.

import test from "node:test";
import assert from "node:assert/strict";

import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import {
  buildConversationTurnTimeline,
  conversationTimelineCopy,
  conversationTurnHeadline,
  conversationTurnStatusLabel,
} from "../src/conversation-timeline-model.js";
import { formatWorkspaceBytes } from "../src/workspace-change-diff-model.js";
import { agentFieldLabel, visibleAgentResultEntries } from "../src/agent-conversation-presenter.js";
import { delegatedAgentLiveness } from "../src/agent-dag-liveness-model.js";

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
    functions: ["renderConversationTurnTimelineBlock", "renderConversationMessageTurns"],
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
  assert.match(html, /<small>运行中<\/small>/);
  assert.ok(html.indexOf("Viewed package.json") < html.indexOf("npm test"));
  assert.ok(html.indexOf("npm test") < html.indexOf("Viewed test output"));
  assert.equal((html.match(/conversation-turn-step /g) || []).length, 3);
  assert.match(html, /conversation-turn-step info is-running/);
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

  // Historical feed wiring: claimed turns under their message, orphan turns at
  // the feed end, live turn inside the streaming article.
  assert.match(source, /renderConversationMessageTurns\(message, turnTimeline\)/);
  assert.match(source, /turnTimeline\.orphanTurns\.map\(\(turn\) => renderConversationTurnTimelineBlock\(turn\)\)\.join\(""\)/);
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
