import assert from "node:assert/strict";
import test from "node:test";
import { assessQuotedResearchSamples, reportedResearchGap, missingSalaryEvidence, salaryPageEvidenceGap } from "../src/web-research-evidence.js";
import { completionContractForReply, restoreWebCompletionEvidence, recordWebInfrastructureFailures, toolsAllowedForRound, runConversationToolCalls } from "../src/conversation-provider.js";
import { createConversationWebTurnState } from "../src/conversation-tools.js";
import { createConversationAction, completeConversationAction } from "../src/conversation-action-store.js";
import { createSession } from "../src/session-store.js";
import { extractedHtml } from "../src/web-capabilities.js";
import { unavailableWebPage } from "../src/web-page-status.js";
import { userResearchNodeRequiresWeb, requiresTaskWebEvidence, isRequiredWebSource } from "../src/agent-task-web-contract.js";
import { isUpstreamResultConsumer } from "../src/agent-task-execution-policy.js";
import { resetTestRoot } from "./helpers.js";

const request = "联网调研广州 AI 开发岗位薪酬，至少 3 条样本，逐条核验来源。";

test("salary detail evidence accepts public posting URL formats and browser body receipts", () => {
const missingSalaryEvidenceFor = (scopes: string[], request: string, receipts: Parameters<typeof missingSalaryEvidence>[1], reply?: string) => missingSalaryEvidence(request, receipts, reply, new Date(), scopes); // single-scope requests have no reliable enumeration, so scopes are explicit
  const request = "调研上海招聘岗位薪酬，至少2条独立岗位详情页样本。";
  const urls = ["https://jobs.example/intern/inn_abc", "https://jobs.example/job2056110339.shtml",
    "https://jobs.example/jobs/recruit/detail/ABC123", "https://jobs.example/detail/job?id=42"];
  const pages = urls.map((url, index) => ({ tool_name: index % 2 ? "browser_snapshot" : "web_fetch", is_error: false,
    content: { ok: true, url, content: `公司${index} 算法工程师\n上海\n薪酬：20-30K/月\n职位描述：训练模型。\n## 推荐职位\n北京 某公司 AI工程师 99-100K/月` } }));
  const reply = urls.map(url => `${url} 20-30K/月`).join("\n");
  assert.equal(missingSalaryEvidenceFor(["上海"], request, pages, reply), null);
  assert.ok(missingSalaryEvidenceFor(["上海"], request, pages.slice(0, 1), reply));
  assert.ok(missingSalaryEvidenceFor(["上海"], request, pages.map(page => ({ ...page, content: { ...page.content, content: "上海 算法工程师\n薪酬：面议\n## 推荐职位\n上海 20-30K/月" } })), reply));
});

test("quoted salary samples reuse source facts across URL shapes and still enforce each city quota", () => {
  const request = "调研北京上海招聘岗位薪酬，每城至少2条独立岗位详情页样本。";
  const samples = ["北京", "北京", "上海", "上海"].map((city, index) => ({ company: `公司${index}`, position: "AI工程师", city,
    salary_range: "20-30K/月", salary_unit: "K/月", quote: "薪酬：20-30K/月", source_url: `https://careers.example/openings/${index}` }));
  const pages = samples.map(sample => ({ tool_name: "browser_snapshot", is_error: false, content: { ok: true, url: sample.source_url,
    content: `${sample.company} ${sample.position}\n${sample.city}\n薪酬：20-30K/月\n岗位职责：训练模型。` } }));
  assert.equal(missingSalaryEvidence(request, pages, JSON.stringify({ samples })), null);
  assert.ok(missingSalaryEvidence(request, pages, JSON.stringify({ samples: samples.slice(0, 3) })));
  for (const invalidPages of [pages.map(page => ({ ...page, content: { ...page.content, evidence_kind: "link_index" } })),
    pages.map(page => ({ ...page, content: { ...page.content, content: page.content.content.replace("薪酬：20-30K/月", "薪酬：面议\n## 推荐职位\n薪酬：20-30K/月") } }))]) {
    assert.ok(missingSalaryEvidence(request, invalidPages, JSON.stringify({ samples })));
  }
});

test("quoted salary ranges preserve repeated units, daily pay and unrelated experience ranges", () => {
  const request = "调研上海招聘岗位薪酬，至少1条岗位样本。";
  for (const [salary, unit, prefix] of [["20k-30k/月", "K/月", "经验3-5年，"], ["15K~15K", "原文未标注周期", ""], ["200-400/天", "原文未标注货币单位，按天", ""]]) {
    const sample = { company: "样本公司", position: "AI工程师", city: "上海", salary_range: salary, salary_unit: unit,
      quote: `${prefix}薪酬：${salary}`, source_url: "https://careers.example/openings/1" };
    const page = { tool_name: "web_fetch", is_error: false, content: { ok: true, url: sample.source_url, content: `样本公司 AI工程师 上海\n${sample.quote}` } };
    assert.equal(salaryPageEvidenceGap(request, { ...page.content, url: "https://jobs.example/intern/inn_daily" }), null, salary);
    assert.equal(missingSalaryEvidence(request, [page], JSON.stringify({ samples: [sample] })), null, salary);
    const mixed = { ...sample, salary_range: "20-30K/月", salary_unit: "K/月", quote: "薪酬：20K-30元/月" };
    assert.ok(missingSalaryEvidence(request, [{ ...page, content: { ...page.content, content: `样本公司 AI工程师 上海\n${mixed.quote}` } }], JSON.stringify({ samples: [mixed] })));
  }
});

test("live Workspace and current code are local capabilities rather than implicit Web research", () => {
  for (const objective of ["Use live workspace capabilities", "Inspect current project files", "检查最新代码并更新当前工作区"]) {
    assert.equal(requiresTaskWebEvidence({ objective }), false, objective);
    assert.equal(requiresTaskWebEvidence({ objective, requiresLiveVerification: true }), true, "explicit verification is preserved");
  }
  assert.equal(requiresTaskWebEvidence({ objective: "Inspect current project files and research latest AI salaries online" }), true);
});

test("recovering persisted live model results does not impose a new Web research contract", () => {
  const objective = "Recover a completed live result without another provider invocation.";
  const node = { kind: "agent_task", role: "worker", name: "Durable arithmetic branch",
    objective: 'Return only JSON {"answer": 42}. This is offline arithmetic without using tools.', depends_on: [] };
  for (const text of [objective, "Restore the saved live Provider output from its checkpoint.", "Reuse the persisted live model result."]) {
    assert.equal(requiresTaskWebEvidence({ objective: text }), false, text);
    assert.equal(requiresTaskWebEvidence({ objective: text, requiresLiveVerification: true }), true);
  }
  assert.equal(userResearchNodeRequiresWeb(objective, node), false);
  for (const text of ["Get live news.", "Research live market prices.", "Recover the saved model result, then check current weather.",
    "Recover completed live results and verify official sources online."]) {
    assert.equal(requiresTaskWebEvidence({ objective: text }), true, text);
    assert.equal(userResearchNodeRequiresWeb(text, node), true, "a child cannot silently lower a research requirement");
  }
});
const rows = Array.from({ length: 3 }, (_, index) => ({ company: `公司${index}`, title: "AI开发工程师", salary_min: 15000, salary_max: 25000,
  salary_unit: "CNY/月", raw_salary_text: "15-25K/月", source_url: `https://jobs.example/${index}`, verified_page_opened: true }));
const reply = JSON.stringify({ city: "广州", samples: rows });
const receipts = rows.map((row, index) => ({ tool_call_id: String(index), tool_name: "web_fetch", action_id: String(index), is_error: false,
  content: { ok: true, url: row.source_url, content: `广州 ${row.company} ${row.title} ${row.raw_salary_text} 招聘职位详情` } }));
const input = { text: reply, userRequest: request, requiresWebEvidence: true, finishReason: "stop" as const, continuationLimitReached: false, toolRoundLimitReached: false };

test("rendering an upstream research report does not become independent research because of its title", () => {
  const node = { kind: "agent_task", name: "生成PDF并交付下载链接", objective: "把汇总报告渲染成PDF，标题为四城AI开发工程师薪酬调研。不重新联网。",
    depends_on: ["summary"], join_policy: "all", metadata: { execution_purpose: "integration", requires_upstream_evidence: true, evidence_mode: "mixed" } };
  assert.equal(userResearchNodeRequiresWeb(request, node), false);
  assert.equal(isUpstreamResultConsumer({ ...node, metadata: { execution_purpose: "integration", entry_policy: { requires_upstream_evidence: true } } }), true);
  assert.equal(requiresTaskWebEvidence({ objective: node.objective, evidenceMode: "mixed", isJoinAggregator: isUpstreamResultConsumer(node) }), false);
  assert.equal(userResearchNodeRequiresWeb(request, { ...node, metadata: { ...node.metadata, requires_live_verification: true } }), true);
  assert.equal(userResearchNodeRequiresWeb(request, { ...node, depends_on: [] }), true);
  assert.equal(userResearchNodeRequiresWeb(request, { ...node, name: "补充调研", objective: "重新调研北京岗位来源", metadata: { execution_purpose: "work" } }), true);
});

test("the live Guangzhou missing-acceptance report cannot be rescued by unrelated successful reads", () => {
  for (const text of [
    '给汇总节点的要点：**本节点未能满足验收标准 1–3**（分岗位薪酬区间、来源链接、时间口径）。已满足标准4（明确缺口、零编造）。',
    '本任务尚未达到验收要求，需要补充必需证据。',
    'This research did not satisfy the acceptance requirements.',
    '本节点未达成验收标准，未完成，不可作为汇总数据使用。',
    '未能达到 8 条北京数据点下限，不做任何虚构填补。',
    '本轮受搜索工具不可用与平台反爬双重限制，未能完成验收标准第1条与第2条。',
    '深圳 × 6 类岗位 × 3 个层级的 18 个单元格，**全部缺失**。',
    '下文岗位 × 层级薪酬表的**所有单元格标记为「缺失」**，不以记忆填充。',
    '验收标准 1（北京 ≥5 类岗位按层级拆分区间）**未达成**。',
    '### 7. 验收对照\n\n| 验收项 | 状态 |\n|---|---|\n| 1) ≥5 类岗位薪酬区间并按层级拆分 | **未达成**（0/18 单元格有数；骨架已就绪） |\n| 4) 明确列出数据缺口 | **达成** |',
    '```json\n{"city":"北京","data_gaps":["严重缺口：北京单列为0条，验收标准1、2未能满足。"]}\n```',
    JSON.stringify({ city: "深圳", data_gaps: ["交付未达标（硬缺口）：仅核实4条，未达8条。"] }),
  ]) {
    assert.match(reportedResearchGap(text) || "", /acceptance criteria are unmet/u);
    const contract = completionContractForReply({ ...input, text, toolResults: receipts });
    assert.equal(contract.status, "incomplete");
    assert.equal(contract.auto_resume_eligible, false, "do not repeat the same research automatically");
  }
  for (const text of [
    "必需证据已完成；可选的13薪信息缺失。",
    "> 本节点未能满足验收标准，仅为引用示例。\n已完成当前任务。",
    "```text\n本节点未能满足验收标准，仅为代码示例。\n```\n已完成当前任务。",
    JSON.stringify({ data_gaps: ["可选字段缺少发布时间，不影响已满足的验收标准。"] }),
    '岗位矩阵已完成；可选营业时间的18个单元格存在个别缺失。',
    '### 验收对照\n| 验收项 | 状态 |\n|---|---|\n| 必需证据 | 达成 |\n| 可选字段 | 未完成 |',
    '### 来源原文\n| 项目 | 状态 |\n|---|---|\n| 另一项目 | 未达成 |\n### 验收对照\n| 必需证据 | 达成 |',
  ]) assert.equal(reportedResearchGap(text), null);
});

test("salary acceptance requires source-body figures, not download indexes or metadata snippets", () => {
  const incompleteRows = { city: "上海", records: [
    { monthly_min_cny: 20000, monthly_max_cny: 50000 },
    { monthly_min_cny: 20000, monthly_max_cny: 50000 },
    { salary_text: "面议", monthly_min_cny: null, monthly_max_cny: null },
    { salary_text: "薪资仅在元数据中", monthly_min_cny: null, monthly_max_cny: null },
  ] };
  assert.match(missingSalaryEvidence("上海岗位薪酬调研，至少4条可核查记录", receipts, JSON.stringify(incompleteRows)) || "", /only 2 numeric records; 4 required/u);
  const contract = completionContractForReply({ ...input, userRequest: "上海岗位薪酬调研，至少4条可核查记录", text: JSON.stringify(incompleteRows), toolResults: receipts });
  assert.equal(contract.status, "incomplete");
  assert.equal(contract.auto_resume_eligible, false);
  const completeRows = { records: Array.from({ length: 4 }, () => ({ monthly_min_cny: 20000, monthly_max_cny: null })) };
  assert.equal(missingSalaryEvidence("上海岗位薪酬调研，至少4条可核查记录", receipts, JSON.stringify(completeRows)), null);
  const landing = { tool_name: "web_fetch", is_error: false, content: { ok: true, title: "2026 薪酬报告", description: "AI工程师月薪15-25K/月",
    content: "下载2026薪酬报告，需要注册；本页介绍薪酬工具口径，没有具体数值。" } };
  assert.ok(missingSalaryEvidence(request, [landing]));
  assert.equal(completionContractForReply({ ...input, text: "已取得薪酬报告入口。", toolResults: [{ ...landing, tool_call_id: "landing", action_id: "landing" }] }).status, "incomplete");
  assert.equal(missingSalaryEvidence(request, receipts), null);
  assert.equal(missingSalaryEvidence(request, [{ ...landing, content: { ...landing.content, content: "广州 AI工程师月薪15-25K/月，来自2026年招聘岗位。" } }]), null);
  assert.equal(missingSalaryEvidence(request, [{ ...landing, tool_name: "browser_snapshot", content: { ok: true, text: "广州AI工程师月薪15-25K/月" } }]), null);
  assert.ok(missingSalaryEvidence(request, receipts.map(row => ({ ...row, tool_name: "web_search" }))));
  assert.equal(missingSalaryEvidence("整理给定笔记，不调研天气", [landing]), null);
  assert.match(reportedResearchGap('本轮已完成来源线索整理，但无法满足“≥6 类岗位 × 分职级 × 月薪+年薪区间”的完整覆盖要求。') || "", /acceptance criteria are unmet/u);
});

test("a closed soft Web budget is not misreported as revoked authorization", async () => {
  resetTestRoot();
  const session = createSession({ title: "Soft budget boundary" });
  const state = createConversationWebTurnState();
  state.exhausted_tools.add("web_fetch");
  for (const authorized of [true, false]) {
    const results = await runConversationToolCalls({ session, calls: [{ id: "closed", name: "web_fetch", arguments: { url: "https://jobs.example/0" } }],
      allowedToolNames: [], discoverableToolNames: authorized ? ["web_fetch"] : [], webTurnState: state,
      toolExecutor: async () => { throw new Error("No network operation may execute after closure"); } });
    assert.equal(results[0]?.content.code, authorized ? "web_research_budget_reached" : "tool_not_allowed");
  }
});

test("retain original wording does not require original table extraction", () => {
  const toolResults = receipts.map(row => ({ ...row, content: { ...row.content, evidence_kind: "page" } }));
  assert.equal(completionContractForReply({ ...input, userRequest: request + "保留薪资原始表述。", text: "已核验招聘页面并保留原始薪资措辞。", toolResults }).status, "satisfied");
  assert.equal(completionContractForReply({ ...input, userRequest: "读取官方的原始表格。", text: "已读取页面。", toolResults }).status, "incomplete");
  assert.equal(completionContractForReply({ ...input, text: "广州可核验的「AI 应用开发 / 大模型应用开发」岗位薪酬样本数 = 0 条。", toolResults }).status, "incomplete");
});

test("source timeouts preserve alternative fetch while policy failures still stop web access", () => {
  const state = createConversationWebTurnState();
  const failure = (code: string) => ({ tool_call_id: code, tool_name: "web_fetch", action_id: code, is_error: true, content: { code } });
  recordWebInfrastructureFailures(state, [failure("web_request_timeout"), failure("web_request_timeout")]);
  assert.equal(state.budget_exhausted, false);
  assert.equal(toolsAllowedForRound("default", new Set(["web_fetch"]), state)?.has("web_fetch"), true);
  recordWebInfrastructureFailures(state, [failure("web_url_private_blocked")]);
  assert.equal(state.budget_exhausted, true);
});

test("off-topic search allows one refinement then closes search while keeping fetch available", () => {
  const state = createConversationWebTurnState();
  const failure = { tool_call_id: "search", tool_name: "web_search", action_id: "search", is_error: true,
    content: { ok: false, code: "web_search_unavailable", query_refinement_available: true } };
  recordWebInfrastructureFailures(state, [failure]);
  assert.equal(toolsAllowedForRound("default", new Set(["web_search", "web_fetch"]), state)?.has("web_search"), true);
  recordWebInfrastructureFailures(state, [failure]);
  assert.equal(toolsAllowedForRound("default", new Set(["web_search", "web_fetch"]), state)?.has("web_search"), false);
  assert.equal(toolsAllowedForRound("default", new Set(["web_search", "web_fetch"]), state)?.has("web_fetch"), true);
  const outage = createConversationWebTurnState();
  recordWebInfrastructureFailures(outage, [{ ...failure, content: { ...failure.content, query_refinement_available: false } }]);
  assert.equal(toolsAllowedForRound("default", new Set(["web_search"]), outage)?.has("web_search"), false);
});

test("a usable search result resets the consecutive off-topic refinement limit", () => {
  const state = createConversationWebTurnState();
  const allowed = new Set(["web_search", "web_fetch"]);
  const unrelated = { tool_call_id: "search-1", tool_name: "web_search", action_id: "search-1", is_error: true,
    content: { ok: false, code: "web_search_unavailable", query_refinement_available: true } };
  recordWebInfrastructureFailures(state, [unrelated]);
  recordWebInfrastructureFailures(state, [{ tool_call_id: "search-2", tool_name: "web_search", action_id: "search-2", is_error: false,
    content: { ok: true, search_status: "results", results: [{ title: "relevant job", url: "https://jobs.example/1" }] } }]);
  recordWebInfrastructureFailures(state, [{ ...unrelated, tool_call_id: "search-3", action_id: "search-3" }]);
  assert.equal(toolsAllowedForRound("default", allowed, state)?.has("web_search"), true);
});

test("strict research accepts recovered samples after optional source failures or a soft web budget stop", () => {
  for (const code of ["web_search_unavailable", "web_fetch_empty_content", "web_fetch_challenge", "web_research_budget_reached"]) {
    const failure = { tool_call_id: "failed", tool_name: code === "web_search_unavailable" ? "web_search" : "web_fetch", action_id: "failed", is_error: true, content: { ok: false, code } };
    const contract = completionContractForReply({ ...input, toolResults: [failure, ...receipts] });
    assert.equal(contract.status, "satisfied", code);
    assert.deepEqual(contract.failed_action_ids, ["failed"], "audit is retained");
    assert.equal(completionContractForReply({ ...input, toolResults: [failure] }).status, "incomplete");
  }
});

test("a candidate source challenge does not veto research supported by other readable sources", () => {
  resetTestRoot();
  const url = "https://source.example/blocked";
  assert.equal(isRequiredWebSource(`候选线索（须自行 fetch 核实）：${url}`, url), false);
  assert.equal(isRequiredWebSource(`必须读取指定来源 ${url}`, url), true);
  const session = createSession({ initial_message: request });
  const action = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "blocked", toolName: "web_fetch", arguments: { url }, riskLevel: "T0" });
  completeConversationAction({ action, result: { ok: false, code: "web_fetch_challenge" }, errorCode: "web_fetch_challenge" });
  const failure = { tool_call_id: "blocked", tool_name: "web_fetch", action_id: action.action_id, is_error: true, content: { ok: false, code: "web_fetch_challenge" } };
  const optional = completionContractForReply({ ...input, session, userRequest: `${request}\n候选线索：${url}`, toolResults: [failure, ...receipts] });
  assert.equal(optional.status, "satisfied", optional.reason);
  const required = completionContractForReply({ ...input, session, userRequest: `${request}\n必须读取指定来源 ${url}`, toolResults: [failure, ...receipts] });
  assert.equal(required.status, "incomplete");
});

test("Web extraction retains job-header div fields beside paragraph descriptions", () => {
  const page = extractedHtml('<html><head><title>AI工程师招聘</title></head><body><nav>无关导航</nav><div><h1>AI工程师</h1><div>上海示例科技有限公司</div><div>职位薪酬：<span>15000-20000元/月</span></div><div>工作地域：<span>上海市</span></div><p>负责模型训练与部署。</p></div></body></html>', "https://source.example/job");
  assert.match(page.content, /职位薪酬：[\s]*15000-20000元\/月/u);
  assert.match(page.content, /工作地域：[\s]*上海市/u);
  assert.equal(page.content.match(/负责模型训练与部署/gu)?.length, 1);
  assert.doesNotMatch(page.content, /无关导航/u);
});

test("sample acceptance rejects search snippets, missing cities, duplicate jobs and altered salaries", () => {
  assert.equal(assessQuotedResearchSamples(request, "广州样本明细见下表。", receipts), null, "do not invent a JSON output requirement for prose/table contracts");
  assert.equal(assessQuotedResearchSamples(request, reply, receipts)?.satisfied, true);
  assert.equal(assessQuotedResearchSamples(request, reply, receipts.map(row => ({ ...row,
    content: { ...row.content, title: "公开招聘详情", description: row.content.content, content: "岗位描述及投递方式。" } })))?.satisfied, false,
    "fetched metadata cannot replace the required original source body");
  assert.equal(assessQuotedResearchSamples(request, JSON.stringify({ city: "广州", samples: rows.map(({ title, raw_salary_text, ...row }) =>
    ({ ...row, position: title, page_evidence: `来源显示薪资 ${raw_salary_text}，岗位及公司见正文。` })) }), receipts)?.satisfied, true);
  const variants = [
    [{ ...rows[0], salary_max: 99000 }, ...rows.slice(1)],
    [{ ...rows[0], salary_min: 25000 }, ...rows.slice(1)],
    [{ ...rows[0], source_url: "https://unread.example/job" }, ...rows.slice(1)],
    [rows[0], rows[0], rows[2]],
    [{ ...rows[0], company: "编造公司" }, ...rows.slice(1)],
    [{ ...rows[0], raw_salary_text: "不存在的报价" }, ...rows.slice(1)],
  ];
  for (const samples of variants) assert.equal(assessQuotedResearchSamples(request, JSON.stringify({ city: "广州", samples }), receipts)?.satisfied, false);
  const paidThirteen = [{ ...rows[0]!, raw_salary_text: "15-25K/月·13薪", salary_min: 13000 }, ...rows.slice(1)];
  assert.equal(assessQuotedResearchSamples(request, JSON.stringify({ city: "广州", samples: paidThirteen }), receipts.map(row => ({ ...row, content: { ...row.content, content: row.content.content.replace("15-25K/月", "15-25K/月·13薪") } })))?.satisfied, false, "salary count is not a salary bound");
  assert.equal(assessQuotedResearchSamples(request, reply, receipts.map(row => ({ ...row, content: { ...row.content, content: row.content.content.replace("广州", "北京") } })))?.satisfied, false);
  assert.equal(assessQuotedResearchSamples(request, reply, receipts.map(row => ({ ...row, tool_name: "web_search" })))?.satisfied, false);
  assert.equal(completionContractForReply({ ...input, text: JSON.stringify({ city: "广州", samples: [], gaps: ["未获得有效证据"] }), toolResults: receipts }).status, "incomplete");
  assert.equal(completionContractForReply({ ...input, text: "## 可核验北京样本数 = 0（不足 3 条）\n已打开其他地区页面，但不能作为北京证据。", toolResults: receipts }).status, "incomplete", "successful unrelated pages cannot override an explicit zero verified samples report");
  assert.equal(completionContractForReply({ ...input, budgetLimitReason: "wall_time", toolResults: receipts }).status, "incomplete", "hard execution limits still apply");
  assert.equal(completionContractForReply({ ...input, text: "No source evidence was obtained.", toolResults: [...receipts,
    { tool_call_id: "denied", tool_name: "workspace_apply_operations", action_id: "denied", is_error: true, content: { code: "workspace_write_not_authorized" } }] }).status, "blocked", "missing source reports do not hide authorization boundaries");
});

test("prose salary reports cannot use ended postings as current recruitment evidence", () => {
  const ended = receipts.map(row => ({ ...row, content: { ...row.content, content: `收藏 已结束\n${row.content.content}` } }));
  const prose = "广州 AI 岗位薪酬样本已整理，来源页面均已打开。";
  assert.equal(completionContractForReply({ ...input, text: prose, toolResults: ended }).status, "incomplete");
  assert.equal(completionContractForReply({ ...input, userRequest: "广州历史招聘岗位薪酬回顾，至少 3 条历史样本", text: prose, toolResults: ended }).status, "satisfied");
});

test("prose current-job research needs enough distinct salary-bearing detail pages", () => {
  const userRequest = "截至2026-11-14，调研广州公开招聘岗位薪酬，每城至少2条彼此独立的岗位招聘页面。";
  const report = "有效样本1条。另一条来自2025年招聘会，来源页标注已下线。https://jobs.example/zpdetail/5 20-30K/月 https://jobs.example/job/detail/6 25-35K/月";
  const invalidReceipts = [
    { tool_call_id: "listing", action_id: "listing", tool_name: "web_fetch", is_error: false, content: { ok: true, url: "https://jobs.example/hotword/guangzhou",
      title: "广州大模型工程师招聘汇总", content: "广州 公司甲 AI工程师 18-28万/年\n公司乙 算法工程师 30-50万/年 已下线" } },
    { tool_call_id: "recommended", action_id: "recommended", tool_name: "web_fetch", is_error: false, content: { ok: true, url: "https://jobs.example/job/detail/3",
      title: "AI工程师招聘", content: "# AI工程师\n广州 公司丙\n**-**元\n## 相似职位\n大模型工程师 20-30K/月 广州 公司丁" } },
    { tool_call_id: "ended", action_id: "ended", tool_name: "web_fetch", is_error: false, content: { ok: true, url: "https://jobs.example/job/detail/4",
      title: "算法工程师招聘", content: "# 算法工程师\n广州 公司戊\n招聘状态：已下线\n薪酬：15-25K/月" } },
    { tool_call_id: "zp-recommended", action_id: "zp-recommended", tool_name: "web_fetch", is_error: false, content: { ok: true, url: "https://jobs.example/zpdetail/5",
      title: "大模型工程师招聘", content: "# 大模型工程师\n广州 公司己\n**-**元\n## 相似职位\n大模型工程师 20-30K/月 广州 公司庚" } },
    { tool_call_id: "multi-city", action_id: "multi-city", tool_name: "web_fetch", is_error: false, content: { ok: true, url: "https://jobs.example/job/detail/6",
      title: "算法工程师招聘", content: "# 算法工程师\n工作地点：广州/上海\n公司辛\n薪酬：25-35K/月" } },
  ];
  const rejected = completionContractForReply({ ...input, userRequest, text: report, toolResults: invalidReceipts });
  assert.equal(rejected.status, "incomplete");
  assert.match(rejected.reason, /广州 has only [01] distinct current job-detail page\(s\).*2 required/u);

  const detailPages = ["甲", "乙"].map((suffix, index) => ({ tool_call_id: `detail-${index + 1}`, action_id: `detail-${index + 1}`, tool_name: "web_fetch", is_error: false,
    content: { ok: true, url: `https://jobs.example/job/detail/${index + 1}`, title: `AI工程师招聘 - 公司${suffix}`,
      content: `# AI工程师\n广州\n公司${suffix}\n薪酬：${15 + index * 5}-${25 + index * 5}K/月\n负责算法研发。` } }));
  const validReport = `有效样本2条：15-25K/月 ${detailPages[0]!.content.url}；20-30K/月 ${detailPages[1]!.content.url}`;
  assert.equal(completionContractForReply({ ...input, userRequest, text: validReport, toolResults: detailPages }).status, "satisfied");
});

test("prose multi-city salary minimums are enforced independently per city", () => {
  const userRequest = "截至2026-11-14，调研北京和上海公开招聘的AI工程师薪酬，每城至少2条彼此独立的岗位详情页样本。";
  const page = (city: string, id: string, salary: string) => ({ tool_call_id: id, action_id: id, tool_name: "web_fetch", is_error: false,
    content: { ok: true, url: `https://jobs.example/job/detail/${id}`, title: `${city} AI工程师招聘`, content: `# AI工程师\n${city}\n公司${id}\n薪酬：${salary}` } });
  const partial = [page("北京", "bj-1", "15-25K/月"), page("上海", "sh-1", "20-30K/月"), page("上海", "sh-2", "25-35K/月")];
  const report = (pages: typeof partial) => pages.map(row => `${row.content.url} ${row.content.content.match(/\d+-\d+K\/月/u)?.[0]}`).join("；");

  const incomplete = completionContractForReply({ ...input, userRequest, text: report(partial), toolResults: partial });
  assert.equal(incomplete.status, "incomplete");
  assert.match(incomplete.reason, /北京 has only 1 distinct current job-detail page\(s\).*2 required/u);

  const complete = [...partial, page("北京", "bj-2", "30-40K/月")];
  assert.equal(completionContractForReply({ ...input, userRequest, text: report(complete), toolResults: complete }).status, "satisfied");
});

test("opaque job identifiers count source-body salaries and exclude recommended salaries", () => {
  const userRequest = "截至2026-11-16，调研北京招聘岗位薪酬，每城至少2条独立岗位详情页样本。";
  const detailPages = ["6abcf549c5a9095338b75281", "6a85cb2fc24b0728e6377be0"].map((id, index) => ({
    tool_name: "web_fetch", is_error: false, content: { ok: true, url: `https://jobs.example/job/${id}`,
      title: "大模型工程师招聘", content: `大模型工程师\n北京\n公司${index}\n2-4万\n负责模型研发。\n猜你喜欢\n上海 AI工程师 8-9万` },
  }));
  const report = detailPages.map(page => `2-4万 ${page.content.url}`).join("\n");
  assert.equal(missingSalaryEvidence(userRequest, detailPages, report), null);
  const masked = detailPages.map(page => ({ ...page, content: { ...page.content, content: page.content.content.replace("2-4万", "面议") } }));
  assert.match(missingSalaryEvidence(userRequest, masked, report + "\n8-9万") || "", /only 0 distinct current job-detail/u);
});

test("application deadlines compare zoned timestamps as instants and date-only deadlines by day", () => {
  const now = new Date("2026-11-14T10:26:00Z");
  const withDeadline = (deadline: string) => receipts.map(row => ({ ...row,
    content: { ...row.content, content: `${row.content.content}\nvalidThrough: ${deadline}` } }));
  assert.equal(assessQuotedResearchSamples(request, reply, withDeadline("2026-11-14T10:25:00Z"), now)?.satisfied, false);
  assert.equal(assessQuotedResearchSamples(request, reply, withDeadline("2026-11-14T03:00:00+08:00"), now)?.satisfied, false,
    "an offset is applied before comparing the deadline with the current instant");
  assert.equal(assessQuotedResearchSamples(request, reply, withDeadline("2026-11-14T10:27:00Z"), now)?.satisfied, true);
  assert.equal(assessQuotedResearchSamples(request, reply, withDeadline("2026-11-14"), now)?.satisfied, true,
    "a date-only deadline remains valid through its named day");
});

test("salary samples reject metadata-only figures and recommendations attributed to a different opened job", () => {
  // Sanitized from the live Zhaopin receipts: the main salary was hidden,
  // while another company's fully quoted job appeared under 相似职位.
  const sourceUrl = "https://www.zhaopin.com/jobdetail/MAIN001.htm";
  const main = { company: "深圳主体科技有限公司", title: "AI算法工程师", raw_salary_text: "1.3-2.6万", salary_min: 1.3,
    salary_max: 2.6, salary_unit: "万", source_url: sourceUrl, verified_page_opened: true };
  const recommended = { ...main, company: "深圳推荐技术有限公司", title: "大模型应用开发工程师", raw_salary_text: "1-1.5万", salary_min: 1, salary_max: 1.5 };
  const subject = "深圳招聘薪资，至少1条样本，必须由实际打开岗位页面正文核验。";
  const primary = `# ${main.title}\n\n**-**元\n\n深圳\n\n## 职位描述\n\n负责分析相似职位的数据，开发算法。\n\n## 公司信息\n\n${main.company}`;
  const otherJob = `${recommended.title} (https://www.zhaopin.com/jobdetail/OTHER002.htm) ${recommended.raw_salary_text} ${recommended.company}`;
  const observation = (content: string) => [{ tool_name: "web_fetch", is_error: false, content: { ok: true, url: sourceUrl,
    title: `${main.title}招聘_${main.company}招聘`, description: `深圳 ${main.company} ${main.title} 薪资${main.raw_salary_text}`, content } }];
  const assess = (sample: typeof main, content: string) => assessQuotedResearchSamples(subject, JSON.stringify({ city: "深圳", samples: [sample] }), observation(content));

  for (const heading of ["## 相似职位", "推荐职位", "### 相关推荐", "## 猜你喜欢", "## Similar jobs", "Related jobs", "## Recommended jobs"]) {
    const body = `${primary}\n\n${heading}\n\n${otherJob}`;
    const rejected = assess(recommended, body);
    assert.equal(rejected?.satisfied, false, `${heading}: recommendation facts do not belong to the opened main job URL`);
    assert.match(rejected?.reason || "", /primary source body/iu);
    assert.equal(assess(main, body.replace("**-**元", main.raw_salary_text))?.satisfied, true, "valid main job survives unrelated recommendations");
  }
  assert.equal(assess(main, primary)?.satisfied, false, "meta description contains the salary but the primary body does not");
  assert.equal(assess({ ...main, title: "相似职位推荐算法工程师" }, primary.replace(main.title, "相似职位推荐算法工程师").replace("**-**元", main.raw_salary_text))?.satisfied,
    true, "a genuine job title containing recommendation words is not a section boundary");
});

test("compressed receipts are restored only from this session's successful immutable web actions", () => {
  resetTestRoot();
  const session = createSession({ title: "Research receipt owner" });
  const other = createSession({ title: "Other owner" });
  const projected = receipts.map(row => {
    const action = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: row.tool_call_id,
      toolName: row.tool_name, arguments: { url: row.content.url }, riskLevel: "T0" });
    completeConversationAction({ action, result: row.content });
    return { ...row, action_id: action.action_id, content: { ok: true, compacted: true, content_excerpt: "bounded view" } };
  });
  assert.equal(completionContractForReply({ ...input, session, toolResults: projected }).status, "satisfied");
  assert.equal(completionContractForReply({ ...input, session: other, toolResults: projected }).status, "incomplete");
  assert.equal(restoreWebCompletionEvidence(session, [{ ...projected[0]!, tool_name: "web_search" }])[0]?.content.compacted, true);
});

test("static JSON-LD job facts survive script removal and loading shells are not useful pages", () => {
  const data = { "@graph": [{ "@type": "JobPosting", title: "AI开发工程师", hiringOrganization: { name: "真实公司" },
    jobLocation: { address: { addressLocality: "广州" } }, baseSalary: { currency: "CNY", value: { minValue: 15000, maxValue: 25000, unitText: "MONTH" } } }] };
  const result = extractedHtml(`<html><script type="application/ld+json">${JSON.stringify(data)}</script><script>throw new Error('never execute');</script><body>职位正在加载</body></html>`, "https://jobs.example/detail");
  assert.match(result.content, /真实公司/u);
  assert.match(result.content, /15000/u);
  assert.doesNotMatch(result.content, /never execute/u);
  assert.equal(unavailableWebPage("BOSS直聘", "正在加载中...\n© copyright BOSS直聘"), "challenge");
  assert.equal(unavailableWebPage("验证码验证", "拖动滑块完成拼图\n请完成下方验证后继续操作"), "challenge");
  assert.equal(unavailableWebPage("职位", "正在加载中...\n" + "公开岗位实际说明".repeat(100)), null, "a substantial body is not a loading shell");
});
