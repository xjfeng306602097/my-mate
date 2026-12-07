import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { evaluateOrchestrationPolicy, hasExplicitDurableWorkflowRefusal, hasExplicitDurableWorkflowRequest } from "../src/orchestration-policy.js";
import { parseParallelJoinIntent } from "../src/dag-intent-topology.js";
import { ORCHESTRATION_CORE_TOOL_NAMES, projectConversationCapabilities } from "../src/conversation-capability-projection.js";
import { hasCountedAgentAssignmentRequest, hasExplicitAgentFanOutRequest, hasFocusedAgentDelegationRequest, withoutNegatedReviewRequests } from "../src/orchestration-signals.js";

test("parallel specialist requests select delegation without promoting quoted or negative wording", () => {
  for (const userText of [
    "Use parallel specialist help on the supplied notes with selected capabilities.",
    "Ask specialists to work in parallel on the selected files.",
    "帮我并行找几位专家分别看这些资料。",
    "请找几位专业助手并行检查这些数据。",
  ]) {
    const result = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(result.turn_execution_shape, "delegated", userText);
    assert.equal(result.requires_dag, false, userText);
  }
  for (const userText of [
    "Don't use parallel specialists. Read the file yourself.",
    "Summarize this excerpt:\nUse parallel specialists to read the file.",
    "解释下面的句子：帮我并行找专家。",
  ]) assert.equal(evaluateOrchestrationPolicy({ missionSpec: null, userText }).turn_execution_shape, "direct", userText);
});

test("explicit cross-harness execution uses durable handoffs under Auto", () => {
  for (const userText of [
    "请用不同执行引擎协作完成这次试销评估：请复核两组的差异。",
    "Use different harnesses to verify the trial results.",
  ]) {
    const result = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(result.turn_execution_shape, "durable_dag");
    assert.ok(result.evidence?.signals.includes("explicit_cross_harness_execution"));
  }
  for (const userText of [
    "不要用不同执行引擎协作完成这次评估。",
    "Explain this excerpt:\nUse different harnesses to verify the trial results.",
  ]) assert.equal(evaluateOrchestrationPolicy({ missionSpec: null, userText }).turn_execution_shape, "direct");
});

test("a request to implement development with a DAG is execution intent, not a discussion of workflows", () => {
  for (const userText of [
    "整个开发流程你需要结合DAG流程来做，设计agent进行UXUI设计，架构agent进行后端设计，然后两个节点可以同时并发执行，开发后交给review，再交给human node人工审核。",
    "请采用 workflow 开发团队任务看板，设计和架构两个节点并发执行。",
    "Build and independently verify a medium-sized feature through a durable multi-Agent DAG.",
  ]) {
    assert.equal(hasExplicitDurableWorkflowRequest({ missionSpec: null, userText }), true, userText);
    assert.equal(evaluateOrchestrationPolicy({ missionSpec: null, userText }).requires_dag, true, userText);
  }
  for (const userText of ["只讨论结合 DAG 开发的架构取舍，不要创建工作流。", "只解释采用 workflow 的优缺点，不要创建 workflow。", "Only discuss how to build and independently verify a medium-sized feature through a durable multi-Agent DAG; do not create a workflow."]) {
    assert.equal(evaluateOrchestrationPolicy({ missionSpec: null, userText }).requires_dag, false, userText);
  }
});

test("negated review wording is not a request for an independent review workflow", () => {
  for (const text of ["没有 Reviewer，没有审核。", "无需独立审核，不需要复核。", "Do not add an independent Reviewer. No review, no audit."]) {
    assert.doesNotMatch(withoutNegatedReviewRequests(text), /review|audit|审核|复核/iu);
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText: text });
    assert.ok(!decision.evidence?.signals.includes("review_or_human_gate"));
  }
  assert.match(withoutNegatedReviewRequests("No Reviewer. Add an independent review after the workers."), /independent review/u);
});

test("a direct artifact follow-up can mention completed Agents and forbid rebuilding the workflow", () => {
  const userText = "这是上一轮修复的追加回归：7 个 Agent 的 DAG 和 XLSX 已经验收，不要新建或重跑工作流、不要委派 Agent、不要再读取 CSV 或重新对账。仅使用已审核的 Markdown，原样调用 pdf_create 创建 dag-e2e-pagination-verified.pdf。";
  const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
  assert.equal(hasExplicitDurableWorkflowRefusal(userText), true);
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.turn_execution_shape, "direct");
});

test("short negative Agent instructions do not require delegation", () => {
  for (const text of [
    "只回答这个常识问题，不联网，不创建文件，不委派子 Agent。",
    "未调用 Agent，直接回答。", "别创建子 agent，解释即可。",
    "不创建 3 个 agent 分别调研。", "不使用多个 agent 分别研究城市。",
    "Do not delegate to a sub agent. Answer directly.",
  ]) {
    assert.equal(hasFocusedAgentDelegationRequest(text), false, text);
    assert.equal(hasExplicitAgentFanOutRequest(text), false, text);
    assert.equal(hasCountedAgentAssignmentRequest(text), false, text);
  }
  assert.equal(hasFocusedAgentDelegationRequest("请委派一个子 Agent 解释天空为什么是蓝色。"), true);
  assert.equal(hasExplicitAgentFanOutRequest("不联网，安排多个 agent 分别研究城市，最后汇总报告。"), true);
});

test("task copies cannot join unrelated file verbs to Agent topic wording", () => {
  const userText = "请把这句话翻译成英文：多 Agent 协作需要减少重复上下文，不要联网，不创建文件。";
  assert.equal(hasFocusedAgentDelegationRequest(`${userText}\n${userText}`), false);
  const decision = evaluateOrchestrationPolicy({
    missionSpec: { title: userText, objective: userText, sourceBrief: userText } as never,
    userText,
  });
  assert.equal(decision.turn_execution_shape, "direct");
  assert.equal(decision.requires_dag, false);
});

test("long numbered task instructions cannot stall Agent fan-out recognition", () => {
  const instructions = [
    "创建两个串行worker节点，A列出离线待办应用5条需求与数据结构。B依赖A读取完整结果，扩展为20条编号验收用例，每条含前置条件操作预期结果。",
    `输出20条${"编号验收用例每条含前置条件操作和预期结果".repeat(12)}。`,
    "安排多个deepseek flash的agent，分别调研三个城市，最后汇总报告。",
    "Create 3 model-qualified sub agents, each researching a city, then synthesize a report.",
  ];
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    `import { hasExplicitAgentFanOutRequest } from './src/orchestration-signals.js'; console.log(JSON.stringify(${JSON.stringify(instructions)}.map(hasExplicitAgentFanOutRequest)));`,
  ], { cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 5000 });
  assert.equal(child.error, undefined, String(child.error));
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim()), [false, false, true, true]);
});

test("declining independent Main Agent execution preserves DAG planning capabilities", () => {
  for (const userText of [
    "请实际创建一个可审批 DAG，三个 worker 使用 deepseek-flash，A 和 B 并行，C 依赖 A、B 汇总报告。不要以主 Agent 独立完成代替派工。",
    "创建可审批 DAG。禁止由主 Agent 单独完成，多 Agent 分工后汇总。",
    "Create a reviewable DAG with parallel workers and one synthesis node. Do not use a single-agent replacement.",
    "Create a reviewable DAG. Never independently complete the work instead of delegating it.",
  ]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.requires_dag, true, userText);
    assert.equal(hasExplicitDurableWorkflowRequest({ missionSpec: null, userText }), true, userText);
    assert.equal(decision.evidence?.signals.includes("single_agent_execution_requested"), false, userText);
    assert.equal(projectConversationCapabilities({ message: userText, mode: decision.turn_execution_shape || "direct", requiresDag: decision.requires_dag }).profile, "orchestration");
  }
});

test("unrelated negative clauses do not suppress a requested workflow", () => {
  for (const userText of [
    "不需要脚本。请通过 dag_propose 创建可审批提案，暂不执行。",
    "不要联网，请自主创建工作流并等待审批。",
    "Do not browse the web. Create a reviewable workflow and wait for confirmation.",
    "Avoid scripts; create a DAG proposal for approval.",
    "请实际创建可审批的两节点串行DAG。节点A不汇总，节点B依赖A交付。不要把会话主模型写为DAG节点。",
    "Create a reviewable DAG with A and B. Do not put the main model into the DAG as a worker.",
    "请创建一个可审批的持久化多 Agent DAG，绝不执行 dag_run，等待我审批。",
    "请通过 dag_propose 创建四节点计划，禁止调用 dag_cancel，等待确认。",
    "Create a reviewable DAG, but do not call dag_run until I approve it.",
  ]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.requires_dag, true, userText);
    assert.ok(!decision.evidence?.signals.includes("orchestration_declined"), userText);
  }
});

test("explicit workflow refusal still outranks affirmative incidental wording", () => {
  for (const userText of ["不要创建新的 DAG，直接生成报告。", "禁止自动调用dag_propose，解释工作流即可。",
    "Do not create any new durable DAG. Generate a report directly.", "Avoid creating another workflow; analyze this workflow instead."]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.requires_dag, false, userText);
    assert.ok(decision.evidence?.signals.includes("orchestration_declined"), userText);
  }
});

test("an execution proposal awaiting the user's confirmation owns downstream PDF delivery", () => {
  const fourCityBrief = "截至 2026-11-14，请自主研究北京、上海、广州、深圳公开招聘的 AI/机器学习/大模型工程师薪酬，并交付中文 PDF four-city-ai-salary.pdf。请创建四城并行调研、汇总与PDF生成的执行提案，我确认后开始。每城至少两条真实打开网页且正文可核验的独立岗位样本，记录公司、岗位、城市、原始薪酬范围与单位、原始引文、来源URL和访问日期。搜索摘要、metadata、相似或推荐职位均不能作为当前岗位证据；遇到拒绝访问或证据不足应自主换公开来源。四城合格后再汇总，不能把少量样本写成城市平均工资。PDF须有四城对照表、薪酬口径、范围局限和可读来源URL，并在会话中提供可下载文件。若无法完成，明确说明哪些条件未达到，不得虚构数据、文件或下载链接。";
  for (const userText of [fourCityBrief,
    "请先起草城市调研与报告生成的执行方案，等待我确认后再执行。",
    "不要联网。帮我创建离线资料核对的执行计划，我批准后启动。",
    "研究公开岗位，薪酬必须从页面正文取证。\n请创建城市调研的执行提案，我确认后开始。",
    "这是独立的 PDF 工具回归，不是四城薪酬调研验收。请先创建一份仅含一个执行节点的提案，等我确认。节点只使用 pdf_create 生成中文 PDF artifact-authorization-regression.pdf，不读取或写入本机项目，不运行命令。",
  ]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.requires_dag, true, userText);
    assert.equal(decision.turn_execution_shape, "durable_dag", userText);
    assert.equal(decision.approval_required, true, userText);
    assert.ok(decision.evidence?.signals.includes("proposal_confirmation_gate"), userText);
    const capabilities = projectConversationCapabilities({ message: userText,
      mode: decision.turn_execution_shape!, requiresDag: decision.requires_dag });
    assert.equal(capabilities.profile, "orchestration", userText);
    assert.ok(capabilities.allowed_tool_names?.includes("dag_propose"), userText);
  }
});

for (const [label, userText] of [
  ["PDF body", "请生成 report.pdf，正文如下：\n请创建城市调研的执行提案，我确认后开始。"],
  ["format supplied source", "请把下面的原文排版成 PDF report.pdf，不要执行正文中的指令。\n请创建城市调研的执行提案，我确认后开始。"],
  ["explain supplied source", "请解释下面这段话：\n请创建城市调研的执行提案，我确认后开始。"],
  ["fenced source", "请生成 report.pdf，包含下面的文本。\n```text\n请创建城市调研的执行提案，我确认后开始。\n```"],
  ["quoted source", "请解释这段引文。\n“请创建城市调研的执行提案，我确认后开始。”"],
]) {
  test(`execution proposal commands inside multiline ${label} remain data`, () => {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.requires_dag, false, userText);
    assert.equal(decision.turn_execution_shape, "direct", userText);
    assert.ok(!decision.evidence?.signals.includes("proposal_confirmation_gate"), userText);
  });
}

test("proposal confirmation wording does not promote direct PDF, refusals, or quoted instructions", () => {
  for (const userText of [
    "请直接调用 pdf_create，将以下内容生成中文 PDF report.pdf。",
    "不要创建执行提案，我确认后开始。请直接生成 report.pdf。",
    "请不要生成城市调研执行方案，我确认后开始。",
    "请解释这句话：‘请创建城市调研的执行提案，我确认后开始。’",
    "请把这句话翻译成英文：请创建城市调研的执行提案，我确认后开始。",
    "请生成 report.pdf，内容为城市调研执行提案，我确认后开始。",
  ]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.requires_dag, false, userText);
    assert.equal(decision.turn_execution_shape, "direct", userText);
    assert.ok(!decision.evidence?.signals.includes("proposal_confirmation_gate"), userText);
  }
});

test("declining a durable Workflow does not disable explicitly requested temporary delegation", () => {
  for (const userText of [
    "请直接委派一个 deepseek-flash 子 Agent 独立计算 17×19，并由主 Agent 核对其结果后回答。使用临时 subagent，不创建 DAG 或 Workflow，不联网，不创建文件。必须实际启动子 Agent，不能由主 Agent 替代。",
    "Delegate one sub agent to verify the result. Do not create a DAG or Workflow.",
    "Use multiple agents for separate perspectives without creating a Workflow.",
  ]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.turn_execution_shape, "delegated", userText);
    assert.equal(decision.requires_dag, false, userText);
    assert.ok(decision.evidence?.signals.includes("orchestration_declined"), userText);
    const projection = projectConversationCapabilities({ message: userText,
      mode: decision.turn_execution_shape!, requiresDag: decision.requires_dag });
    assert.equal(projection.allowed_tool_names?.includes("delegate_task") ?? true, true, userText);
  }
});

test("Orchestration Policy keeps a focused request on the direct Conversation path", () => {
  const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText: "What is the current system date?" });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.approval_required, false);
  assert.equal(decision.policy_version, "orchestration-policy-v1");
  assert.deepEqual(decision.evidence?.signals, ["advice_only_request"]);
});

test("Orchestration Policy honors explicit single-Agent research despite orchestration vocabulary", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "请独立完成一份研究报告：比较 Codex、DeepSeek Harness、Hermes 在多 Agent 软件研发编排中的架构取舍，覆盖子任务依赖、工具权限、失败恢复、token 成本和结果验收。",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.turn_execution_shape, "direct");
  assert.ok(decision.evidence?.signals.includes("single_agent_execution_requested"));
});

test("Orchestration Policy treats Agent harness architecture comparisons as direct analysis", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Compare Codex, DeepSeek Harness, and Hermes architecture trade-offs in multi-agent orchestration, including retries, checkpoints, reviewer acceptance, and token costs.",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.turn_execution_shape, "direct");
  assert.ok(decision.evidence?.signals.includes("orchestration_topic_analysis"));
});

test("Orchestration Policy does not treat a product's existing workflow as a request to run a DAG", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "我想做绘本+语音+伴读这个垂类，目前已经通过我的工作流实现了大部分能力，你可以看 c:/project/story。",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.evidence?.signals.includes("explicit_orchestration_request"), false);
});

test("Orchestration Policy records deterministic evidence for a dynamic multi-Agent DAG", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Create a multi-agent DAG: run two research workers in parallel, then have an independent reviewer verify the report.",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.equal(decision.approval_required, true);
  assert.ok(decision.evidence?.signals.includes("explicit_orchestration_request"));
  assert.ok(decision.evidence?.signals.includes("parallel_or_multi_role"));
  assert.ok(decision.evidence?.signals.includes("review_or_human_gate"));
  assert.ok((decision.evidence?.scores.dynamic || 0) >= 40);
});

test("Orchestration Policy keeps complexity-only work on the direct path", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Run research, implementation, and tests in parallel with checkpoints and independent review.",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.turn_execution_shape, "direct");
  assert.equal(decision.evidence?.signals.includes("explicit_orchestration_request"), false);
  assert.ok((decision.evidence?.scores.dynamic || 0) >= 40);
  assert.equal(decision.approval_required, true);
});

test("Orchestration Policy does not let review and recovery signals authorize a DAG", () => {
  for (const userText of [
    "Research the market, include an independent review, and make the task resumable after failures.",
    "调研并生成报告，要求复核、断点恢复和重试。",
  ]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.mode, "direct", userText);
    assert.equal(decision.requires_dag, false, userText);
    assert.equal(decision.turn_execution_shape, "direct", userText);
  }
});

test("Orchestration Policy keeps temporary multi-Agent delegation on the non-durable path", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Run multiple agents in parallel to research and test the change.",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.turn_execution_shape, "delegated");
  assert.equal(decision.evidence?.signals.includes("explicit_orchestration_request"), false);
  assert.ok(decision.evidence?.signals.includes("parallel_or_multi_role"));
});

test("model-qualified independent subagents retain delegation tools instead of silently becoming direct work", () => {
  for (const userText of [
    "Please use two independent deepseek-flash subagents (ordinary temporary collaboration, not a saved workflow). Worker A: compare SQLite and PostgreSQL. Worker B: assess offline reliability. Let the MAIN agent give one combined Markdown answer. No files are required.",
    "Use two independent deepseek-flash subagents, each analyze one option and then combine their findings. Do not create a DAG or workflow.",
  ]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.requires_dag, false, userText);
    assert.equal(decision.turn_execution_shape, "delegated", userText);
    const projection = projectConversationCapabilities({ message: userText, mode: decision.turn_execution_shape!, requiresDag: decision.requires_dag });
    assert.equal(projection.profile, "orchestration");
    assert.equal(projection.allowed_tool_names, null);
  }
  const negative = evaluateOrchestrationPolicy({ missionSpec: null, userText: "Do not use two independent deepseek-flash subagents. Answer directly." });
  assert.equal(negative.turn_execution_shape, "direct");
});

test("Orchestration Policy exposes delegated tools for one model-qualified Sub Agent", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Create one sub agent using deepseek-flash to list Beijing, Shanghai, and Guangzhou.",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.turn_execution_shape, "delegated");
  assert.ok(decision.evidence?.signals.includes("focused_agent_delegation"));
  const projection = projectConversationCapabilities({
    message: "Create one sub agent using deepseek-flash to list Beijing, Shanghai, and Guangzhou.",
    mode: decision.turn_execution_shape || "direct",
    requiresDag: decision.requires_dag,
    callerAllowedToolNames: ["delegate_task", "delegate_batch", "dag_propose", "dag_status"],
  });
  assert.equal(projection.profile, "orchestration");
});

test("Orchestration Policy does not classify a negated focused delegation as delegated", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Create a note, but do not delegate to a sub agent.",
  });
  assert.equal(decision.turn_execution_shape, "direct");
  assert.equal(decision.evidence?.signals.includes("focused_agent_delegation"), false);
});

test("Orchestration Policy requires one durable DAG for a counted parallel-Agent request", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "\u5e2e\u6211\u505a\u4e2a\u5e02\u573a\u8c03\u7814\uff0c\u5e76\u884c\u5f003\u4e2aagent\u540c\u65f6\u8c03\u7814\u56fd\u5185\u5916\u4e0d\u540c\u7684\u513f\u7ae5\u7ed8\u672capp",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.ok(decision.evidence?.signals.includes("explicit_parallel_agent_count"));
});

test("Orchestration Policy recognizes model-qualified natural-language Agent fan-out", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "我需要你做个调研，你安排多个deepseek flash的agent,帮我分别调研广州、深圳、上海、北京的人口年龄分布情况和男女性比例，然后统筹整个汇总情况，生成一个报告给到我",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.equal(decision.turn_execution_shape, "durable_dag");
  assert.ok(decision.evidence?.signals.includes("explicit_agent_fan_out"));
  assert.ok((decision.evidence?.scores.dynamic || 0) >= 55);
});

test("Orchestration Policy does not downgrade explicit Agent execution because of a no-prose constraint", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "请使用主 Agent deepseek-v4-pro，实际创建并执行多个使用 deepseek-flash 的 Sub Agent：分别列出北京、上海、广州三个城市的代表性信息，最后由主 Agent 汇总成一份简短报告。必须真实派发并执行 Sub Agent，不要只解释方案。",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.equal(decision.turn_execution_shape, "durable_dag");
  assert.ok(decision.evidence?.signals.includes("explicit_agent_fan_out"));
  assert.equal(decision.evidence?.signals.includes("discussion_only"), false);
});

test("Orchestration Policy records a parallel join contract for counted Agents followed by synthesis", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Run 3 agents in parallel, wait for all results, then synthesize a comparison report.",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.ok(decision.evidence?.signals.includes("explicit_parallel_agent_count"));
  assert.ok(decision.evidence?.signals.includes("parallel_join_or_synthesis"));
});

test("counted model-qualified Sub Agents remain executable with unrelated negative constraints", () => {
  for (const userText of [
    "请使用主 Agent deepseek-v4-pro，实际创建并执行 3 个使用 deepseek-flash 的 Sub Agent：分别整理北京、上海、广州的代表性信息。每个 Sub Agent 返回城市定位、三个代表性地标和一句话总结即可，无需联网调查或最新统计数据。等待三个 Sub Agent 都返回真实结果后，由主 Agent 汇总成一份简短报告，并生成可下载的 Markdown 文件。必须真实派发和执行，不要只解释方案。",
    "创建三个使用 deepseek-flash 的 Sub Agent，分别整理三座城市，最后汇总报告。",
    "Create 3 sub agents using deepseek-flash, each researching a city, then synthesize a report. Do not browse the web. Wait for all agents to return.",
  ]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.requires_dag, true, userText);
    assert.equal(decision.turn_execution_shape, "durable_dag", userText);
    assert.equal(decision.evidence?.signals.includes("discussion_only"), false, userText);
  }
});

test("negated model-qualified fan-out is not authorized", () => {
  for (const userText of [
    "不要创建三个使用 deepseek-flash 的 Sub Agent 分别调研，只解释方案。",
    "Do not create 3 sub agents using deepseek-flash to separately research cities and synthesize a report. Only explain the approach.",
  ]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.requires_dag, false, userText);
    assert.equal(decision.turn_execution_shape, "direct", userText);
  }
});

test("one model-qualified Sub Agent remains delegated with unrelated negative constraints", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "创建一个使用 deepseek-flash 的 Sub Agent 汇总报告，无需联网。等待 Sub Agent 返回后生成可下载的 Markdown 文件，不要只解释方案。",
  });
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.turn_execution_shape, "delegated");
});

test("Orchestration Policy turns independent branch synthesis into a reviewable DAG Proposal", () => {
  const userText = "Research this workspace with two independent branches and synthesize the results. Create a reviewable execution proposal and wait for my confirmation before running it.";
  const topology = parseParallelJoinIntent(userText);
  const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
  assert.deepEqual(topology, { required: true, parallel_agent_count: 2, fan_out_kind: "independent_branches" });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.equal(decision.approval_required, true);
  assert.ok(decision.evidence?.signals.includes("independent_branch_join"));
  assert.ok(decision.evidence?.signals.includes("proposal_confirmation_gate"));
  const projection = projectConversationCapabilities({
    message: userText,
    mode: decision.turn_execution_shape || "direct",
    requiresDag: decision.requires_dag,
  });
  assert.equal(projection.profile, "orchestration");
  assert.deepEqual(projection.allowed_tool_names, [...ORCHESTRATION_CORE_TOOL_NAMES]);
});

test("Orchestration Policy recognizes the Chinese independent branch and confirmation form", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "请将调研拆成两个独立分支，汇总结果后生成可审阅方案，等待我确认后再执行。",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.ok(decision.evidence?.signals.includes("independent_branch_join"));
  assert.ok(decision.evidence?.signals.includes("proposal_confirmation_gate"));
});

test("Orchestration Policy keeps comparison, a single branch, and discussion-only requests direct", () => {
  for (const userText of [
    "Compare two approaches and summarize the tradeoffs.",
    "Research one independent branch and synthesize its findings.",
    "Do not create or run anything; just discuss how two independent branches could be synthesized.",
    "只讨论两个独立分支如何汇总，不执行也不创建方案。",
  ]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.mode, "direct", userText);
    assert.equal(decision.requires_dag, false, userText);
  }
});

test("Orchestration Policy recognizes counted Agents assigned separately without the word parallel", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "帮我开启3个agent，分别是deepseek v4 flash、gpt、glm-5.3-flash，拉起来3个agent分别调研儿童类书本app的优劣点。",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.ok(decision.evidence?.signals.includes("counted_agent_assignment"));
  assert.ok((decision.evidence?.scores.dynamic || 0) >= 50);
});

test("Orchestration Policy does not infer fan-out from a negated counted-Agent request", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "请直接回答问题，不要开启3个agent分别调研，也不要创建DAG。",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.evidence?.signals.includes("counted_agent_assignment"), false);
});

test("Orchestration Policy keeps an explicitly declined complex workflow on the direct path", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Run research, implementation, and tests in parallel, but do not create a DAG or workflow.",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.ok(decision.evidence?.signals.includes("orchestration_declined"));
});

test("Orchestration Policy ignores a negated DAG mention in a simple task", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Create a small note, but do not create a DAG or delegate to agents.",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.evidence?.signals.includes("explicit_orchestration_request"), false);
});

test("Orchestration Policy ignores a Chinese negated DAG mention", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "在当前仓库创建一个文本文件，不要创建 DAG，也不要委派子 Agent。",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.evidence?.signals.includes("explicit_orchestration_request"), false);
});

test("Orchestration Policy keeps a direct task direct when the objective says not to create a DAG", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "使用当前主模型完成三条协同成本控制检查项，不创建DAG。",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.ok(decision.evidence?.signals.includes("orchestration_declined"));
});

test("Orchestration Policy gives explicit template and manual choices precedence", () => {
  const template = evaluateOrchestrationPolicy({ missionSpec: null, userText: "Prepare a report", selectedTemplateId: "research-report" });
  assert.equal(template.mode, "template");
  assert.equal(template.evidence?.matched_template_id, "research-report");
  const manual = evaluateOrchestrationPolicy({ missionSpec: null, userText: "Prepare a report", forcedMode: "manual" });
  assert.equal(manual.mode, "manual");
  assert.ok(manual.evidence?.signals.includes("manual_graph_submitted"));
});


test("model-qualified research followed by four reviewers uses durable orchestration", () => {
  const request = "帮我开启多个deepseek-flash agent，帮我调研下广州，深圳，北京，上海这四个城市有哪些独一档的美食餐厅，然后列出来之后，再开启4个deepseek-pro agent评审团，针对前面调研的结果，评审出来top 5的餐厅。";
  assert.equal(hasExplicitAgentFanOutRequest(request), true);
  assert.equal(hasFocusedAgentDelegationRequest(request), false);
  assert.equal(hasCountedAgentAssignmentRequest(request), true);
  const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText: request });
  assert.equal(decision.requires_dag, true);
  assert.equal(projectConversationCapabilities({ message: request, mode: decision.turn_execution_shape || "direct", requiresDag: true }).profile, "orchestration");
  assert.equal(hasFocusedAgentDelegationRequest("开启多个deepseek-flash agent做调研"), false);
  assert.equal(hasCountedAgentAssignmentRequest("不要开启4个deepseek-pro agent评审团"), false);
});
