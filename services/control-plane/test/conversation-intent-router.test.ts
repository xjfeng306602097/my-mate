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

test("an explicit Chinese execution proposal routes to review before file source selection", () => {
  assert.equal(routeConversationIntent("请创建两步执行提案供我确认：第一步准备内容，第二步生成一页pdf-delivery-smoke.pdf，加表格；先给提案，等待我确认。").intent, "ask_draft");
  assert.equal(routeConversationIntent("独立 PDF 功能验收：请创建两步执行提案供我确认，不要先执行。").intent, "ask_draft");
  assert.equal(routeConversationIntent("研究北京、上海、广州、深圳薪酬，交付 four-city-ai-salary.pdf。先创建提案等我确认：四城分别并行调研，再由汇总/PDF节点依赖全部四城成功。").intent, "ask_draft");
  assert.notEqual(routeConversationIntent("请生成 PDF，正文如下：先创建提案等我确认：四城分别并行调研。").intent, "ask_draft");
  assert.notEqual(routeConversationIntent("请把这句话翻译成英文：请创建两步执行提案供我确认。").intent, "ask_draft");
  assert.notEqual(routeConversationIntent("请生成 PDF，正文如下：请创建两步执行提案供我确认。").intent, "ask_draft");
  assert.notEqual(routeConversationIntent("请生成一页 report.pdf，不要创建执行提案。").intent, "ask_draft");
  assert.notEqual(routeConversationIntent("请写一份商业提案并生成 report.pdf。").intent, "ask_draft");
  assert.notEqual(routeConversationIntent("请先创建商业提案等我确认，最终生成 report.pdf。").intent, "ask_draft");
});

test("a first-turn DAG request is not mistaken for confirmation because it describes a future gate", () => {
  const request = [
    "\u8bf7\u8bbe\u8ba1\u4e00\u4e2a\u591a Agent \u6267\u884c\u65b9\u6848\uff0c",
    "\u5148\u751f\u6210\u5e76\u63a8\u8350 DAG Proposal\uff0c",
    "\u4e0d\u8981\u5728\u6211\u786e\u8ba4\u524d\u6267\u884c\u3002",
  ].join("");
  assert.equal(routeConversationIntent(request).intent, "ask_draft");
});

test("a counted Agent assignment stays a fresh goal for per-turn orchestration", () => {
  const request = "帮我开启3个agent，分别是deepseek v4 flash、gpt、glm-5.3-flash，拉起来3个agent分别调研儿童类书本app的优劣点。";
  const routed = routeConversationIntent(request);
  assert.equal(routed.intent, "capture_goal");
  assert.equal(routed.directive_text, request);
});

test("a single model-qualified Sub Agent assignment stays a fresh delegated goal", () => {
  const request = "创建一个使用 deepseek-flash 的 sub agent，列出北京、上海、广州。";
  const routed = routeConversationIntent(request);
  assert.equal(routed.intent, "capture_goal");
  assert.equal(routed.directive_text, request);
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

test("general knowledge questions mentioning 现在 stay on the provider path", () => {
  assert.equal(routeConversationIntent("\u6211\u60f3\u77e5\u9053\u73b0\u5728\u5e7f\u5dde\u5929\u6c14\u5982\u4f55").intent, "clarify");
});

test("a task that forbids DAG creation is not routed as a workflow draft", () => {
  const request = "在当前仓库创建一个文本文件，内容只写入 smoke A。不要创建 DAG、不要委派子 Agent。";
  assert.equal(routeConversationIntent(request).intent, "capture_goal");
});

test("a concise Chinese task remains a goal when it excludes orchestration", () => {
  const request = "请只用一句中文回答 2+2 等于 4。不要创建 DAG，不要委派子 Agent，不要使用 Workflow。";
  assert.equal(routeConversationIntent(request).intent, "capture_goal");
});

test("host cleanup requests keep their operation intent despite incidental constraints", () => {
  for (const request of [
    "现在请实际清理刚才 plan_id=cleanup_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee 的候选。如果被拒绝，不要自动重试。",
    "我现在重新明确授权清理同一个冻结计划 cleanup_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee，请调用 desktop_cleanup_execute，保留 recent-keep.txt，不要把删除字节数伪装成已验证的 C盘释放空间。",
    "Inspect Windows temporary files, keep recent files and do not delete anything.",
  ]) {
    const routed = routeConversationIntent(request);
    assert.equal(routed.intent, "capture_goal");
    assert.ok(routed.confidence >= 0.85);
  }
  assert.equal(routeConversationIntent("Why was desktop_cleanup_execute denied?").intent, "clarify");
  assert.equal(routeConversationIntent("生成 Windows 清理的 DAG Proposal，不要立即执行。").intent, "ask_draft");
});

test("an English negated DAG instruction is not routed as a workflow draft", () => {
  assert.equal(
    routeConversationIntent("Create a small note, but do not create a DAG or delegate to agents.").intent,
    "capture_goal",
  );
});

test("workflow explanations and negated draft aliases are not workflow creation commands", () => {
  for (const request of [
    "请详细解释为什么可恢复的 DAG 不应重复执行已完成节点，以及主 Agent 和子 Agent 如何协作。分八段讲清楚，直接用中文回复，不调用工具、不创建文件、不创建新工作流。",
    "Explain the workflow, do not draft workflow or execute it.",
    "解释已有的工作流草稿，不创建新工作流。",
  ]) {
    assert.notEqual(routeConversationIntent(request).intent, "ask_draft", request);
  }
  assert.equal(routeConversationIntent("创建工作流草稿，等待我确认，不执行。").intent, "ask_draft");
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

test("an explicit Proposal correction cannot become approval while waiting for review", () => {
  for (const request of ["请修订当前提案，明确人工驳回后的定向返工，并修复 Agent 绑定。不执行工作流。", "Please revise the current proposal without executing it.",
    "修订待审批计划：把 reconcile、review、deliver 固定为 deepseek-flash，使用 reviewer Agent task-agent-review。通过 supersedes_proposal_id 提交完整修订版，不要把修改请求当成审批确认。",
    "Please revise the current workflow: assign the review node to Agent reviewer-one and preserve all seven nodes.",
  ]) {
    const routed = routeConversationIntent(request);
    assert.equal(routed.intent, "ask_revise");
    assert.equal(resolveContextualConversationIntent(request, routed,
      { ...emptyContext, has_review_ready_proposal: true, has_route: true, requires_dag: true }).intent, "ask_revise");
  }
});


test("conversational research requests capture the objective instead of retaining a greeting", () => {
  for (const request of [
    "我想你帮我调研下广州，深圳，北京，上海这四个城市的程序员收入情况，以及职业类型分布，比如说Java开发，ai agent开发等等",
    "我需要你帮我调研广州的程序员收入",
    "I want you to research developer salaries in Guangzhou",
  ]) assert.equal(routeConversationIntent(request).intent, "capture_goal");
});

test("the first substantive question replaces a greeting only before execution exists", () => {
  const question = "现在广州天气如何？";
  const routed = routeConversationIntent(question);
  assert.equal(resolveContextualConversationIntent(question, routed, { ...emptyContext, current_goal: "hi" }).intent, "capture_goal");
  for (const context of [
    { ...emptyContext, current_goal: "Research salaries" },
    { ...emptyContext, current_goal: "hi", has_route: true },
    { ...emptyContext, current_goal: "hi", has_active_execution: true },
  ]) assert.equal(resolveContextualConversationIntent(question, routed, context).intent, "clarify");
  for (const social of ["hello!", "How are you?", "在吗？", "thanks", "好的", "继续", "What is the current task status?"]) {
    const socialRoute = routeConversationIntent(social);
    assert.equal(resolveContextualConversationIntent(social, socialRoute, { ...emptyContext, current_goal: "hi" }).intent, socialRoute.intent);
  }
});
