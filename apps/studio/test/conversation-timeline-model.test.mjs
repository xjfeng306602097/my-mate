import test from "node:test";
import assert from "node:assert/strict";

import {
  buildConversationTurnTimeline,
  conversationActionStepTitle,
  conversationTurnHeadline,
  conversationTurnStatusLabel,
  foldConversationTurnSteps,
  isReadOnlyConversationTool,
} from "../src/conversation-timeline-model.js";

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

test("groups actions by turn_request_id into turns", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      action({ action_id: "a1", turn_request_id: "req-1" }),
      action({ action_id: "a2", turn_request_id: "req-1", created_at: "2026-04-28T10:00:03.000Z" }),
      action({ action_id: "b1", turn_request_id: "req-2", created_at: "2026-04-28T11:00:00.000Z" }),
    ],
  });
  assert.equal(timeline.turns.length, 2);
  assert.equal(timeline.turns[0].requestId, "req-1");
  assert.equal(timeline.turns[0].stepCount, 2);
  assert.equal(timeline.turns[1].requestId, "req-2");
});

test("adopts unkeyed actions inside a keyed turn time window", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      action({ action_id: "a1", turn_request_id: "req-1", created_at: "2026-04-28T10:00:00.000Z" }),
      action({
        action_id: "legacy-1",
        turn_request_id: null,
        created_at: "2026-04-28T10:00:01.000Z",
        completed_at: "2026-04-28T10:00:01.500Z",
      }),
    ],
  });
  assert.equal(timeline.turns.length, 1);
  assert.equal(timeline.turns[0].stepCount, 2);
});

test("groups far-apart unkeyed actions into synthetic legacy turns", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      action({ action_id: "l1", turn_request_id: null, created_at: "2026-04-28T08:00:00.000Z" }),
      action({ action_id: "l2", turn_request_id: null, created_at: "2026-04-28T08:01:00.000Z" }),
      action({ action_id: "l3", turn_request_id: null, created_at: "2026-04-28T12:00:00.000Z" }),
    ],
  });
  assert.equal(timeline.turns.length, 2);
  assert.ok(timeline.turns.every((turn) => turn.key.startsWith("legacy:")));
  assert.equal(timeline.turns[0].stepCount, 2);
  assert.equal(timeline.turns[1].stepCount, 1);
});

test("step titles follow the tool-specific summary rules", () => {
  assert.deepEqual(
    conversationActionStepTitle(action({
      tool_name: "workspace_apply_operations",
      arguments: { operations: [{ path: "a.ts", content: "x" }, { path: "b.ts", content: "y" }] },
    })),
    { icon: "✎", title: "写入 2 个文件" },
  );
  assert.equal(
    conversationActionStepTitle(action({ tool_name: "workspace_run_command", arguments: { command: "npm test" } })).title,
    "运行了命令",
  );
  assert.equal(
    conversationActionStepTitle(action({ tool_name: "workspace_read_text", arguments: { path: "src/app.js" } })).title,
    "查看 src/app.js",
  );
  assert.equal(
    conversationActionStepTitle(action({ tool_name: "workspace_search", arguments: { query: "timeline" } })).title,
    "搜索 timeline",
  );
  assert.equal(
    conversationActionStepTitle(action({ tool_name: "web_search", arguments: { query: "kimi" } })).title,
    "检索 kimi",
  );
  assert.equal(
    conversationActionStepTitle(action({ tool_name: "web_fetch", arguments: { url: "https://example.com" } })).title,
    "浏览 https://example.com",
  );
  assert.equal(
    conversationActionStepTitle(action({ tool_name: "browser_navigate", arguments: { url: "https://shop.example/cart" } })).title,
    "浏览 https://shop.example/cart",
  );
  assert.equal(
    conversationActionStepTitle(action({ tool_name: "browser_click", arguments: { ref: "@e7" } })).title,
    "点击 @e7",
  );
  assert.equal(
    conversationActionStepTitle(action({ tool_name: "browser_type", arguments: { ref: "@e9", text: "hunter2" } })).title,
    "在 @e9 输入",
    "typed text must never appear in the step title",
  );
  assert.equal(
    conversationActionStepTitle(action({ tool_name: "browser_press", arguments: { key: "Enter" } })).title,
    "按键 Enter",
  );
  assert.equal(
    conversationActionStepTitle(action({ tool_name: "mcp_custom_tool" })).title,
    "mcp_custom_tool",
  );
  // English locale is supported too.
  assert.equal(
    conversationActionStepTitle(action({
      tool_name: "workspace_apply_operations",
      arguments: { operations: [{ path: "a.ts" }] },
    }), "en").title,
    "Wrote 1 file",
  );
});

test("apply_operations detail lists paths and byte sizes", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [action({
      action_id: "w1",
      tool_name: "workspace_apply_operations",
      arguments: { operations: [{ path: "src/a.ts", content: "abcd" }, { path: "src/b.ts", content: "xy" }] },
    })],
  });
  const step = timeline.turns[0].steps[0];
  assert.equal(step.title, "写入 2 个文件");
  assert.deepEqual(step.detail.files, [
    { path: "src/a.ts", bytes: 4 },
    { path: "src/b.ts", bytes: 2 },
  ]);
});

test("folds runs of more than 3 consecutive successful read-only steps", () => {
  const reads = Array.from({ length: 5 }, (_, index) => action({
    action_id: `r${index}`,
    tool_name: "workspace_read_text",
    arguments: { path: `f${index}.ts` },
    created_at: `2026-04-28T10:0${index}:00.000Z`,
  }));
  const timeline = buildConversationTurnTimeline({ conversationActions: reads });
  assert.equal(timeline.turns[0].steps.length, 1);
  const merged = timeline.turns[0].steps[0];
  assert.equal(merged.title, "使用了 5 个工具");
  assert.equal(merged.merged.count, 5);
  assert.equal(merged.merged.steps.length, 5);
  // Headline still counts the flattened steps.
  assert.equal(timeline.turns[0].stepCount, 5);
});

test("failed steps are never folded and break read-only runs", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      action({ action_id: "r1", created_at: "2026-04-28T10:00:00.000Z" }),
      action({ action_id: "r2", created_at: "2026-04-28T10:01:00.000Z" }),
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
  const steps = timeline.turns[0].steps;
  const failed = steps.find((step) => step.actionId === "bad");
  assert.equal(failed.tone, "danger");
  assert.equal(failed.merged, null);
  // The two runs of 2 reads stay unfolded (below threshold).
  assert.equal(steps.length, 5);
  assert.equal(timeline.turns[0].status, "failed");
});

test("a later successful retry completes the turn with warnings", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      action({
        action_id: "first-attempt",
        tool_name: "workspace_run_command",
        status: "failed",
        error_code: "command_failed",
        created_at: "2026-04-28T10:00:00.000Z",
      }),
      action({
        action_id: "retry",
        tool_name: "workspace_run_command",
        status: "succeeded",
        created_at: "2026-04-28T10:00:03.000Z",
      }),
    ],
  });
  assert.equal(timeline.turns[0].status, "completed_with_warnings");
  assert.equal(timeline.turns[0].tone, "warn");
  assert.equal(timeline.turns[0].failedCount, 1);
  assert.equal(conversationTurnStatusLabel(timeline.turns[0].status), "已完成，有警告");
  assert.equal(conversationTurnStatusLabel(timeline.turns[0].status, "en"), "Completed with warnings");
});

for (const variant of ["verified-repair", "incomplete", "unresolved", "missing-receipt", "other-turn", "runtime-failure"] ) {
  test(`planning recovery uses the completion receipt without rewriting historical errors: ${variant}`, () => {
    const failed = action({ action_id: "bad-plan", tool_name: variant === "runtime-failure" ? "workspace_run_command" : "dag_propose",
      status: "failed", error_code: "invalid_arguments" });
    const repaired = action({ action_id: "good-plan", tool_name: "dag_propose", created_at: "2026-04-28T10:00:03.000Z",
      turn_request_id: variant === "other-turn" ? "req-2" : "req-1" });
    const contract = { status: variant === "incomplete" ? "incomplete" : "satisfied",
      failed_action_ids: variant === "unresolved" ? [failed.action_id] : [], successful_action_ids: [repaired.action_id] };
    const timeline = buildConversationTurnTimeline({ conversationActions: [failed, repaired],
      messages: [{ message_id: "ready", role: "orchestrator", content: { action_ids: [failed.action_id, repaired.action_id],
        ...(variant !== "missing-receipt" ? { completion_contract: contract } : {}) } }] });
    const turn = timeline.turns[0];
    const resolved = variant === "verified-repair";
    assert.equal(turn.failedCount, resolved ? 0 : 1);
    assert.equal(turn.recoveredCount || 0, resolved ? 1 : 0);
    assert.equal(turn.steps[0].failed, true);
    assert.equal(turn.steps[0].status, "failed");
    assert.equal(turn.steps[0].detail.error, "invalid_arguments");
    assert.equal(failed.status, "failed");
    if (resolved) {
      assert.equal(turn.status, "completed");
      assert.equal(turn.tone, "neutral");
      assert.equal(conversationTurnHeadline(turn), "2 个步骤 · 1 已恢复");
    }
  });
}

test("an in-progress retry takes precedence over an earlier live failure", () => {
  const timeline = buildConversationTurnTimeline({
    stream: {
      requestId: "req-live-retry",
      toolProgress: [
        { actionId: "failed-attempt", toolName: "web_fetch", status: "failed", summary: "Fetch failed" },
        { actionId: "browser-fallback", toolName: "browser_navigate", status: "running", summary: "Opening fallback" },
      ],
    },
  });
  assert.equal(timeline.liveTurn.status, "running");
  assert.equal(timeline.liveTurn.tone, "info");
  assert.equal(timeline.liveTurn.failedCount, 1);
});

test("claims turns for orchestrator messages via content.action_ids", () => {
  const timeline = buildConversationTurnTimeline({
    messages: [
      { message_id: "m-user", role: "user", content: { text: "hi" } },
      { message_id: "m-orch", role: "orchestrator", content: { text: "done", action_ids: ["a1"] } },
    ],
    conversationActions: [action({ action_id: "a1", turn_request_id: "req-9" })],
  });
  assert.deepEqual(timeline.turnsByMessageId["m-orch"], ["turn:req-9"]);
  assert.equal(timeline.orphanTurns.length, 0);
});

test("turns without an orchestrator message are exposed as orphan turns", () => {
  const timeline = buildConversationTurnTimeline({
    messages: [],
    conversationActions: [action({ action_id: "a1", turn_request_id: "lease-bg-1" })],
  });
  assert.equal(timeline.orphanTurns.length, 1);
  assert.equal(timeline.orphanTurns[0].requestId, "lease-bg-1");
});

test("a resumed reply citing old actions leaves their timeline under the original reply", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [action({ action_id: "original", turn_request_id: "old-turn" }), action({ action_id: "new", turn_request_id: "new-turn" })],
    messages: [
      { message_id: "old-reply", role: "orchestrator", content: { action_ids: ["original"] } },
      { message_id: "new-reply", role: "orchestrator", content: { action_ids: ["original", "new"] } },
    ],
  });
  assert.deepEqual(timeline.turnsByMessageId["old-reply"], ["turn:old-turn"]);
  assert.deepEqual(timeline.turnsByMessageId["new-reply"], ["turn:new-turn"]);
  assert.deepEqual(timeline.turns[0].messageIds, ["old-reply"]);
});

test("unclaimed historical tools precede the next visible message while a new turn runs", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [action({ action_id: "historical", turn_request_id: "old-turn" })],
    messages: [{ message_id: "new-user", role: "user", created_at: "2026-04-28T11:00:00.000Z", content: { text: "Show the preview" } }],
    stream: { requestId: "new-turn", toolProgress: [] },
  });
  assert.equal(timeline.orphanTurns.length, 1);
  assert.equal(timeline.orphanTurns[0].beforeMessageId, "new-user");
  assert.equal(timeline.liveTurn.requestId, "new-turn");
});

test("live turn merges stream progress with persisted actions and dedupes", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [action({ action_id: "a1", turn_request_id: "req-live", status: "succeeded" })],
    stream: {
      requestId: "req-live",
      toolProgress: [
        { actionId: "a1", toolName: "workspace_read_text", status: "succeeded", summary: "查看 a.ts" },
        { actionId: "a2", toolName: "workspace_run_command", status: "running", summary: "npm test" },
      ],
    },
  });
  const live = timeline.liveTurn;
  assert.ok(live);
  assert.equal(live.stepCount, 2);
  // Running entries sort ahead of completed ones.
  assert.equal(live.steps[0].actionId, "a2");
  assert.equal(live.steps[0].tone, "info");
  // The persisted record owns the detail for the deduped action.
  const persisted = live.steps.find((step) => step.actionId === "a1");
  assert.equal(persisted.toolName, "workspace_read_text");
  assert.equal(live.status, "running");
});

test("live receipts override stale persisted details and preserve tool identity on completion", () => {
  const argumentsValue = { query: "广州天气" };
  const stream = { requestId: "req-live", waterfall: true, toolProgress: [
    { actionId: "search", toolName: "web_search", status: "failed", arguments: argumentsValue,
      result: { message: "Search unavailable" }, errorCode: "web_search_unavailable",
      createdAt: "2026-10-10T10:00:00Z", completedAt: "2026-10-10T10:00:02Z" },
  ] };
  const live = buildConversationTurnTimeline({ stream, conversationActions: [action({ action_id: "search", turn_request_id: "req-live", status: "running" })] }).liveTurn;
  assert.equal(live.stepCount, 1);
  assert.equal(live.steps[0].key, "action:search");
  assert.equal(live.steps[0].title, "检索 广州天气");
  assert.equal(live.steps[0].durationMs, 2000);
  assert.equal(live.steps[0].detail.error, "web_search_unavailable");
  assert.equal(live.steps[0].resultPreview, "Search unavailable");
});

test("search results show actual count and titles without putting full pages in the visible rail", () => {
  const timeline = buildConversationTurnTimeline({ conversationActions: [action({ tool_name: "web_search", arguments: { query: "pi" },
    result: { results: [{ title: "Pi agent", url: "https://example.com" }, { title: "Agent loop" }] } })] });
  assert.equal(timeline.turns[0].steps[0].resultPreview, "返回 2 条结果 · Pi agent · Agent loop");
  assert.equal(timeline.turns[0].steps[0].detail.response.results.length, 2);
});

test("structured clock receipts expose the actual UTC result without opening raw response details", () => {
  const result = { iso_utc: "2026-10-10T11:58:11.113Z", timezone: "Etc/GMT-8", utc_offset: "+08:00" };
  const timeline = buildConversationTurnTimeline({ conversationActions: [action({ tool_name: "system_clock_read", result })] });
  assert.equal(timeline.turns[0].steps[0].resultPreview, result.iso_utc);
  assert.deepEqual(timeline.turns[0].steps[0].detail.response, result);
});

test("waterfall live turns preserve stream arrival order instead of moving running steps first", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      action({ action_id: "a1", turn_request_id: "req-waterfall", status: "succeeded" }),
    ],
    stream: {
      requestId: "req-waterfall",
      waterfall: true,
      toolProgress: [
        { actionId: "a1", toolName: "workspace_read_text", status: "succeeded", summary: "Viewed package.json" },
        { actionId: "a2", toolName: "workspace_run_command", status: "running", summary: "npm test" },
        { actionId: "a3", toolName: "workspace_read_text", status: "succeeded", summary: "Viewed test output" },
      ],
    },
  });

  assert.deepEqual(timeline.liveTurn.steps.map((step) => step.actionId), ["a1", "a2", "a3"]);
  assert.equal(timeline.liveTurn.steps[1].status, "running");
  assert.equal(timeline.liveTurn.steps.some((step) => step.merged), false);
});

test("waterfall live turns keep every read-only step visible", () => {
  const toolProgress = Array.from({ length: 5 }, (_, index) => ({
    actionId: `read-${index}`,
    toolName: "workspace_read_text",
    status: "succeeded",
    summary: `Viewed file-${index}.ts`,
  }));
  const timeline = buildConversationTurnTimeline({
    stream: { requestId: "req-waterfall-reads", waterfall: true, toolProgress },
  });

  assert.equal(timeline.liveTurn.steps.length, 5);
  assert.deepEqual(
    timeline.liveTurn.steps.map((step) => step.summary),
    toolProgress.map((progress) => progress.summary),
  );
  assert.ok(timeline.liveTurn.steps.every((step) => !step.merged));
});

test("read-only classification excludes mutating tools", () => {
  assert.equal(isReadOnlyConversationTool("workspace_read_text"), true);
  assert.equal(isReadOnlyConversationTool("workspace_list"), true);
  assert.equal(isReadOnlyConversationTool("web_search"), true);
  assert.equal(isReadOnlyConversationTool("browser_snapshot"), true);
  assert.equal(isReadOnlyConversationTool("browser_screenshot"), true);
  assert.equal(isReadOnlyConversationTool("workspace_apply_operations"), false);
  assert.equal(isReadOnlyConversationTool("workspace_run_command"), false);
  for (const mutating of ["browser_navigate", "browser_click", "browser_type", "browser_press", "browser_select", "browser_new_tab"]) {
    assert.equal(isReadOnlyConversationTool(mutating), false, `${mutating} must stay visible in the timeline`);
  }
});

test("browser steps keep typed text out of the collapsed preview", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [action({
      action_id: "type-secret",
      tool_name: "browser_type",
      arguments: { ref: "@e4", text: "hunter2" },
      status: "completed",
    })],
  });
  const step = timeline.turns[0].steps.find((entry) => entry.actionId === "type-secret");
  assert.equal(step.title, "在 @e4 输入");
  assert.doesNotMatch(step.preview, /hunter2/u);
});

test("foldConversationTurnSteps keeps short runs unfolded", () => {
  const steps = Array.from({ length: 3 }, (_, index) => ({
    key: `s${index}`,
    actionId: `s${index}`,
    icon: "◦",
    title: `查看 f${index}.ts`,
    tone: "success",
    status: "succeeded",
    readOnly: true,
    failed: false,
    merged: null,
    detail: {},
  }));
  const folded = foldConversationTurnSteps(steps);
  assert.equal(folded.length, 3);
  assert.ok(folded.every((step) => !step.merged));
});

test("live stream request is not duplicated as an orphan turn", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [action({ action_id: "a1", turn_request_id: "req-live" })],
    stream: {
      requestId: "req-live",
      toolProgress: [{ actionId: "a1", toolName: "workspace_read_text", status: "succeeded", summary: "查看 a.ts" }],
    },
  });
  assert.equal(timeline.orphanTurns.length, 0);
  assert.ok(timeline.liveTurn);
  // A different background turn still shows up as an orphan.
  const withBackground = buildConversationTurnTimeline({
    conversationActions: [
      action({ action_id: "a1", turn_request_id: "req-live" }),
      action({ action_id: "b1", turn_request_id: "lease-bg", created_at: "2026-04-28T12:00:00.000Z" }),
    ],
    stream: { requestId: "req-live", toolProgress: [] },
  });
  assert.equal(withBackground.orphanTurns.length, 1);
  assert.equal(withBackground.orphanTurns[0].requestId, "lease-bg");
});

test("headline aggregates step, running, and failure counts", () => {
  assert.equal(
    conversationTurnHeadline({ stepCount: 5, runningCount: 1, failedCount: 1 }),
    "5 个步骤 · 1 运行中 · 1 失败",
  );
  assert.equal(conversationTurnHeadline({ stepCount: 2, runningCount: 0, failedCount: 0 }, "en"), "2 steps");
});

test("legacy rows with missing or invalid timestamps never throw and still group", () => {
  // The shared action() helper replaces falsy timestamps with defaults, so
  // build these legacy rows literally to exercise truly missing values.
  const raw = (actionId, extra = {}) => ({
    action_id: actionId,
    tool_name: "workspace_read_text",
    turn_request_id: null,
    arguments: {},
    result: null,
    error_code: null,
    status: "succeeded",
    ...extra,
  });
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      raw("no-time-1"),
      raw("no-time-2", { created_at: "", completed_at: null }),
      raw("bad-time", { created_at: "not-a-date", completed_at: "also-not-a-date" }),
    ],
  });
  // Rows without a usable timestamp cannot be gap-grouped, so each one gets
  // its own synthetic legacy turn instead of throwing or vanishing.
  assert.equal(timeline.turns.length, 3);
  assert.ok(timeline.turns.every((turn) => turn.key.startsWith("legacy:")));
  assert.ok(timeline.turns.every((turn) => turn.stepCount === 1));
});

test("unclaimed legacy turns surface as orphan turns in historical view", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      action({ action_id: "legacy-1", turn_request_id: null, created_at: "2026-04-28T08:00:00.000Z" }),
    ],
  });
  assert.equal(timeline.orphanTurns.length, 1);
  assert.equal(timeline.orphanTurns[0].key, "legacy:legacy-1");
});

test("whitespace and non-string turn_request_id values fall back to legacy grouping", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      action({ action_id: "ws", turn_request_id: "   ", created_at: "2026-04-28T10:00:00.000Z" }),
      action({ action_id: "num", turn_request_id: 42, created_at: "2026-04-28T10:01:00.000Z" }),
    ],
  });
  assert.equal(timeline.turns.length, 1);
  assert.ok(timeline.turns[0].key.startsWith("legacy:"));
  assert.equal(timeline.turns[0].stepCount, 2);
});

test("recovery checkpoint ids form ordinary keyed turns", () => {
  const timeline = buildConversationTurnTimeline({
    conversationActions: [
      action({ action_id: "r1", turn_request_id: "recovery:cp-9:1", created_at: "2026-04-28T10:00:00.000Z" }),
      action({ action_id: "r2", turn_request_id: "recovery:cp-9:2", created_at: "2026-04-28T10:05:00.000Z" }),
    ],
  });
  assert.equal(timeline.turns.length, 2);
  assert.deepEqual(timeline.turns.map((turn) => turn.key), ["turn:recovery:cp-9:1", "turn:recovery:cp-9:2"]);
});

test("empty inputs and a bare stream request id stay well-formed", () => {
  const empty = buildConversationTurnTimeline({});
  assert.deepEqual(empty.turns, []);
  assert.deepEqual(empty.orphanTurns, []);
  assert.equal(empty.liveTurn, null);
  const bareStream = buildConversationTurnTimeline({ stream: { requestId: "req-x" } });
  assert.ok(bareStream.liveTurn);
  assert.equal(bareStream.liveTurn.stepCount, 0);
  assert.equal(bareStream.liveTurn.status, "running");
  assert.equal(bareStream.liveTurn.live, true);
});

test("stream-only failed progress marks the live turn as failed and dangerous", () => {
  const timeline = buildConversationTurnTimeline({
    stream: {
      requestId: "req-live",
      toolProgress: [{ actionId: "x1", toolName: "workspace_run_command", status: "failed", summary: "npm test" }],
    },
  });
  assert.equal(timeline.liveTurn.status, "failed");
  assert.equal(timeline.liveTurn.tone, "danger");
  assert.equal(timeline.liveTurn.failedCount, 1);
});

test("orchestrator messages referencing unknown action ids claim nothing", () => {
  const timeline = buildConversationTurnTimeline({
    messages: [
      { message_id: "m-orch", role: "orchestrator", content: { text: "done", action_ids: ["missing-1", "missing-2"] } },
    ],
    conversationActions: [action({ action_id: "a1", turn_request_id: "req-7" })],
  });
  assert.deepEqual(timeline.turnsByMessageId, {});
  assert.equal(timeline.orphanTurns.length, 1);
  assert.equal(timeline.orphanTurns[0].requestId, "req-7");
});
