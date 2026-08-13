import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveContextualConversationIntent,
  routeConversationIntent,
} from "../src/conversation-intent-router.js";

const emptyContext = {
  has_review_ready_proposal: false,
  has_confirmed_proposal: false,
  has_unconfirmed_plan: false,
  has_route: false,
  requires_dag: false,
};

test("a first-turn DAG request is not mistaken for confirmation because it describes a future gate", () => {
  const request = [
    "\u8bf7\u8bbe\u8ba1\u4e00\u4e2a\u591a Agent \u6267\u884c\u65b9\u6848\uff0c",
    "\u5148\u751f\u6210\u5e76\u63a8\u8350 DAG Proposal\uff0c",
    "\u4e0d\u8981\u5728\u6211\u786e\u8ba4\u524d\u6267\u884c\u3002",
  ].join("");
  assert.equal(routeConversationIntent(request).intent, "ask_draft");
});

test("a DAG creation command wins over a trailing next-step status phrase", () => {
  const request = [
    "\u8bf7\u5148\u751f\u6210\u5e76\u63a8\u8350\u4e00\u4e2a\u5305\u542b\u4ea7\u54c1\u62c6\u5206\u3001\u524d\u7aef\u3001\u540e\u7aef\u3001\u6d4b\u8bd5\u548c Reviewer \u7684 DAG Proposal\uff0c",
    "\u751f\u6210\u540e\u7b49\u5f85\u6211\u7684\u4e0b\u4e00\u6b65\u6307\u4ee4\u3002",
  ].join("");
  assert.equal(routeConversationIntent(request).intent, "ask_draft");
});

test("a game creation brief is not mistaken for status because it mentions saved unlock progress", () => {
  const request = [
    "\u5e2e\u6211\u4ece\u96f6\u5f00\u53d1\u4e00\u6b3e\u539f\u521b\u7684\u591a\u4eba\u53a8\u623f\u534f\u4f5c\u6e38\u620f\uff0c\u4f7f\u7528 React + TypeScript + Phaser 3\u3002",
    "\u4f7f\u7528 localStorage \u4fdd\u5b58\u6700\u9ad8\u5206\u3001\u8bbe\u7f6e\u548c\u5173\u5361\u89e3\u9501\u8fdb\u5ea6\u3002",
    "\u5b8c\u6210\u540e\u5b9e\u9645\u6267\u884c\u4f9d\u8d56\u5b89\u88c5\u3001TypeScript \u7c7b\u578b\u68c0\u67e5\u548c\u751f\u4ea7\u6784\u5efa\u3002",
  ].join("\n");
  assert.equal(routeConversationIntent(request).intent, "capture_goal");
});

test("an implementation brief may describe a progress UI without becoming a status request", () => {
  assert.equal(
    routeConversationIntent("Build a dashboard that displays task progress and current status for every worker.").intent,
    "capture_goal",
  );
});

test("explicit status questions still route to read-only status", () => {
  assert.equal(routeConversationIntent("\u76ee\u524d\u8fd9\u4e2a\u4efb\u52a1\u7684\u8fdb\u5ea6\u5982\u4f55\uff1f").intent, "ask_status");
  assert.equal(routeConversationIntent("What is the current task status?").intent, "ask_status");
});

test("a task that forbids DAG creation is not routed as a workflow draft", () => {
  const request = "在当前仓库创建一个文本文件，内容只写入 smoke A。不要创建 DAG、不要委派子 Agent。";
  assert.equal(routeConversationIntent(request).intent, "capture_goal");
});

test("a concise Chinese task remains a goal when it excludes orchestration", () => {
  const request = "请只用一句中文回答 2+2 等于 4。不要创建 DAG，不要委派子 Agent，不要使用 Workflow。";
  assert.equal(routeConversationIntent(request).intent, "capture_goal");
});

test("an English negated DAG instruction is not routed as a workflow draft", () => {
  assert.equal(
    routeConversationIntent("Create a small note, but do not create a DAG or delegate to agents.").intent,
    "capture_goal",
  );
});

test("bare Chinese confirmation is a confirmation intent", () => {
  assert.equal(routeConversationIntent("确认").intent, "ask_confirm");
});

test("recommended approach acceptance drafts a required DAG when no route exists", () => {
  const routed = routeConversationIntent("可以，按照这个你推荐的方式来做");
  const resolved = resolveContextualConversationIntent(
    "可以，按照这个你推荐的方式来做",
    routed,
    { ...emptyContext, requires_dag: true },
  );
  assert.equal(resolved.intent, "ask_draft");
  assert.equal(resolved.source, "deterministic");
});

test("a combined Chinese confirmation and start cue drafts a required DAG when none exists", () => {
  const text = "\u786e\u8ba4\u542f\u52a8";
  const resolved = resolveContextualConversationIntent(
    text,
    routeConversationIntent(text),
    { ...emptyContext, requires_dag: true },
  );
  assert.equal(resolved.intent, "ask_draft");
  assert.equal(resolved.source, "deterministic");
});

test("acceptance confirms a review-ready proposal and starts a confirmed proposal", () => {
  const confirmation = resolveContextualConversationIntent(
    "确认",
    routeConversationIntent("确认"),
    { ...emptyContext, has_review_ready_proposal: true, has_route: true },
  );
  assert.equal(confirmation.intent, "ask_confirm");

  const execution = resolveContextualConversationIntent(
    "好的，开始吧",
    routeConversationIntent("好的，开始吧"),
    { ...emptyContext, has_confirmed_proposal: true, has_route: true },
  );
  assert.equal(execution.intent, "ask_run");
});

test("a combined Proposal confirmation and start command cannot bypass the pending Proposal", () => {
  const text = "Confirm Proposal and start execution.";
  const resolved = resolveContextualConversationIntent(
    text,
    routeConversationIntent(text),
    { ...emptyContext, has_review_ready_proposal: true, has_route: true },
  );
  assert.equal(resolved.intent, "ask_confirm");
});

test("execution and confirmation intents are constrained by persisted route state", () => {
  const directRun = resolveContextualConversationIntent(
    "start run",
    routeConversationIntent("start run"),
    emptyContext,
  );
  assert.equal(directRun.intent, "ask_run");

  const requiredDagRun = resolveContextualConversationIntent(
    "start run",
    routeConversationIntent("start run"),
    { ...emptyContext, requires_dag: true },
  );
  assert.equal(requiredDagRun.intent, "ask_draft");

  const pendingProposalRun = resolveContextualConversationIntent(
    "start run",
    routeConversationIntent("start run"),
    { ...emptyContext, has_review_ready_proposal: true, has_route: true },
  );
  assert.equal(pendingProposalRun.intent, "ask_confirm");

  const noTargetConfirmation = resolveContextualConversationIntent(
    "confirm",
    routeConversationIntent("confirm"),
    emptyContext,
  );
  assert.equal(noTargetConfirmation.intent, "clarify");
});

test("a negated Chinese execution phrase does not start a run", () => {
  const routed = routeConversationIntent(
    "\u8bf7\u5148\u8ba8\u8bba\u65b9\u6848\uff0c\u4e0d\u8981\u76f4\u63a5\u6267\u884c\u3002",
  );
  assert.notEqual(routed.intent, "ask_run");
});

test("a negated English execution phrase does not start a run", () => {
  const routed = routeConversationIntent(
    "Please discuss the approach first and do not run the plan.",
  );
  assert.notEqual(routed.intent, "ask_run");
});

test("status requests stay read-only even while a proposal awaits confirmation", () => {
  const routed = routeConversationIntent("目前进度如何");
  const resolved = resolveContextualConversationIntent(
    "目前进度如何",
    routed,
    { ...emptyContext, has_review_ready_proposal: true, has_route: true, requires_dag: true },
  );
  assert.equal(resolved.intent, "ask_status");
});
