import assert from "node:assert/strict";
import test from "node:test";
import { assessQuotedResearchSamples, salaryPageEvidenceGap } from "../src/web-research-evidence.js";
import { extractedHtml } from "../src/web-capabilities.js";

// Same field names and salary forms as the browser four-city proposal.
const samples = [
  { company: "上海华为技术有限公司", position: "AI/机器学习高级工程师", city: "上海", salary_range: "20-40K",
    salary_unit: "K/月（14薪）", original_quote: "20-40K * 14薪", source_url: "https://www.nowcoder.com/jobs/detail/288251" },
  { company: "上海华为技术有限公司", position: "大模型算法工程师", city: "上海", salary_range: "20-30K",
    salary_unit: "K/月（14薪）", original_quote: "20-30K * 14薪", source_url: "https://www.nowcoder.com/jobs/detail/358664" },
];
const receipts = samples.map(sample => ({ tool_name: "web_fetch", is_error: false, content: {
  ok: true, url: sample.source_url, content: `# ${sample.position}\n${sample.original_quote}\n上海\n${sample.company}\n正在招聘`,
} }));
const request = "核验上海招聘岗位薪资，至少2条样本，保留原始引文。";
const assess = (rows: Array<Record<string, unknown>> = samples, pages = receipts) =>
  assessQuotedResearchSamples(request, JSON.stringify({ city: "上海", samples: rows }), pages);

test("corporate capital cannot fill masked pay, including inline fields beside actual salary", () => {
  const page = { url: samples[0]!.source_url, content: "上海算法工程师；注册资本为 5158万元人民币；薪资 **-**元。" };
  assert.ok(salaryPageEvidenceGap(request, page));
  assert.equal(salaryPageEvidenceGap(request, { ...page, content: page.content.replace("**-**元", "20-40K/月") }), null);
});

test("proposal salary_range and original_quote fields verify against the opened source bodies", () => {
  assert.equal(assess()?.verified, 2);
  assert.equal(assess()?.satisfied, true);
  const converted = samples.map(sample => ({ ...sample, salary_range: sample.salary_range.replace("20-40K", "20000-40000").replace("20-30K", "20000-30000"), salary_unit: "CNY/月" }));
  assert.equal(assess(converted)?.satisfied, true, "explicit range scale may be expressed in base currency");
});

test("the live four-city proposal's quote field verifies exact primary-body evidence", () => {
  const rows = samples.map(({ original_quote, ...sample }) => ({ ...sample, quote: original_quote, access_date: "2026-11-15" }));
  assert.equal(assess(rows)?.verified, 2);
  assert.equal(assess(rows)?.satisfied, true);
  assert.equal(assess(rows.map(row => ({ ...row, quote: `${row.quote}；未出现在正文中的描述` })))?.verified, 0);
  assert.equal(assess(rows, receipts.map(receipt => ({ ...receipt, content: { ...receipt.content,
    content: "当前岗位薪资 **-**元；登录查看完整内容。", description: receipt.content.content } })))?.verified, 0);
});

test("conflicting quote aliases cannot hide a fabricated salary quotation", () => {
  for (const alias of ["raw_salary_text", "original_quote", "quote"]) {
    const rows = samples.map(sample => ({ ...sample, quote: sample.original_quote, [alias]: "30-60K * 14薪" }));
    assert.equal(assess(rows)?.verified, 0, alias);
  }
});

test("browser snapshots and HTTP reads apply the same primary-body salary contract", () => {
  const pages = receipts.map(receipt => ({ tool_name: "browser_snapshot", is_error: false,
    content: { ok: true, url: receipt.content.url, text: receipt.content.content } }));
  assert.equal(assessQuotedResearchSamples(request, JSON.stringify({ city: "上海", samples }), pages)?.verified, 2);
  const recommendations = pages.map(page => ({ ...page, content: { ...page.content,
    text: `# 当前岗位\n薪资 **-**元\n\n## 相似职位\n${page.content.text}` } }));
  assert.equal(assessQuotedResearchSamples(request, JSON.stringify({ city: "上海", samples }), recommendations)?.verified, 0);
});

test("raw HTML metadata cannot qualify salary evidence missing from the current role's body", () => {
  const pages = receipts.map((receipt, index) => ({ ...receipt, content: { ...receipt.content, format: "html",
    content: `<html><head><meta name="description" content="${samples[index]!.original_quote}"></head><body><main><h1>${samples[index]!.position}</h1><p>${samples[index]!.company} 上海</p><p>**-**元</p></main></body></html>` } }));
  assert.equal(assess(samples, pages)?.verified, 0);
  assert.equal(assess(samples, pages.map((page, index) => ({ ...page, content: { ...page.content,
    content: page.content.content.replace("**-**元", samples[index]!.original_quote) } })))?.verified, 2);
});

test("live proposal rows verify without a top-level city and preserve article identity, comma amounts and daily units", () => {
  const rows = [
    { company: "摩尔线程", position: "大模型基础设施/算法工程师", city: "上海", salary_range: "40,000-70,000元/月，共16薪", salary_unit: "月薪/16薪",
      original_quote: "薪资范围：40,000–70,000元/月，共16薪", source_url: "https://datahub.ac.cn/ai-jobs/jobs/job_b4fcef5b7073.html" },
    { company: "商汤科技", position: "算法实习生", city: "上海", salary_range: "400-800元/天", salary_unit: "日薪",
      original_quote: "日薪400-800元，薪资具有竞争力", source_url: "https://datahub.ac.cn/ai-jobs/jobs/job_93840b7f6c19.html" },
  ];
  const pages = rows.map(row => ({ tool_name: "web_fetch", is_error: false, content: { ok: true, url: row.source_url,
    ...extractedHtml(`<html><body><header>Site navigation</header><main><header><h1>${row.position}</h1><p>${row.company}</p></header><p>地点：上海</p><section><h2>福利待遇</h2><p>${row.original_quote}</p></section></main></body></html>`, row.source_url) } }));
  const result = assessQuotedResearchSamples(request, JSON.stringify({ samples: rows }), pages)!;
  assert.equal(result.verified, 2, result.reason);
  assert.deepEqual(result.evidence.map(item => item.scope), ["上海", "上海"]);
  assert.doesNotMatch(pages[0]!.content.content, /Site navigation/);
  assert.equal(assessQuotedResearchSamples(request, JSON.stringify({ samples: rows.map(row => ({ ...row, city: "北京" })) }), pages)?.verified, 0);
  assert.equal(assessQuotedResearchSamples(request, JSON.stringify({ samples: rows.map(row => ({ ...row, salary_unit: "年薪" })) }), pages)?.verified, 0);
  assert.equal(assessQuotedResearchSamples(request, JSON.stringify({ samples: rows.map(row => ({ ...row,
    original_quote: `${row.original_quote}；工作地点上海浦东` })) }), pages)?.verified, 0, "invented composite quotations still fail");
});

test("a salary_range can retain the source's pay-count suffix as in the Guangzhou live report", () => {
  const rows = samples.map(sample => ({ ...sample, salary_range: "20-25K * 13薪", original_quote: "20-25K * 13薪", salary_unit: "K/月（13薪）" }));
  const pages = receipts.map((receipt, index) => ({ ...receipt, content: { ...receipt.content,
    content: receipt.content.content.replace(samples[index]!.original_quote, rows[index]!.original_quote) } }));
  assert.equal(assess(rows, pages)?.satisfied, true);
  assert.equal(assess(rows.map(sample => ({ ...sample, salary_range: "20-25K * 14薪" })), pages)?.satisfied, false);
});

test("new sample schema keeps exact quotes, numeric bounds and units consistent", () => {
  const invalid: Array<Record<string, unknown>> = [
    { original_quote: "20-40K * 16薪" },
    { salary_range: "20-50K" },
    { salary_range: "面议" },
    { salary_range: "参考20-40K" },
    { salary_range: "20-40万" },
    { salary_unit: "万/月" },
    { salary_unit: "K/年" },
    { salary_unit: "USD/月" },
    { salary_unit: "K/月（16薪）" },
    { salary_unit: "" },
    { salary_unit: undefined },
    { salary_range: "20-40K * 16薪" },
    { salary_range: "20-40K 加奖金16薪" },
    { raw_salary_text: "20-40K * 16薪" },
    { salary_min: 20 },
    { salary_min: 20, salary_max: 50 },
    { salary_min: "20", salary_max: "40" },
  ];
  for (const change of invalid) assert.equal(assess([{ ...samples[0], ...change }, samples[1]!])?.satisfied, false, JSON.stringify(change));
  assert.equal(assess(samples.map((sample, index) => ({ ...sample, salary_min: 20, salary_max: index ? 30 : 40 })))?.satisfied, true,
    "numeric bounds remain supported when supplied alongside the proposal schema");
});

test("explicit monthly and annual salary periods cannot contradict quoted or declared ranges", () => {
  for (const [period, wrong] of [["月", "年"], ["年", "月"]]) {
    const rows = samples.map(sample => ({ ...sample, original_quote: `${sample.salary_range}/${period}`, salary_range: `${sample.salary_range}/${period}`, salary_unit: `K/${period}` }));
    const pages = receipts.map((receipt, index) => ({ ...receipt, content: { ...receipt.content,
      content: receipt.content.content.replace(samples[index]!.original_quote, rows[index]!.original_quote) } }));
    assert.equal(assess(rows, pages)?.satisfied, true);
    assert.equal(assess(rows.map(sample => ({ ...sample, salary_unit: `K/${wrong}` })), pages)?.satisfied, false);
    assert.equal(assess(rows.map(sample => ({ ...sample, salary_range: sample.salary_range.replace(`/${period}`, `/${wrong}`) })), pages)?.satisfied, false);
  }
});

test("English per-day quotations cannot verify annual salary declarations after whitespace normalization", () => {
  const rows = samples.map(sample => ({ ...sample, original_quote: "Salary 400-800 CNY per day", salary_range: "400-800", salary_unit: "CNY/天" }));
  const pages = receipts.map((receipt, index) => ({ ...receipt, content: { ...receipt.content,
    content: receipt.content.content.replace(samples[index]!.original_quote, rows[index]!.original_quote) } }));
  assert.equal(assess(rows, pages)?.satisfied, true);
  assert.equal(assess(rows.map(row => ({ ...row, salary_unit: "CNY/年" })), pages)?.verified, 0);
});

test("proposal schema still rejects missing identities, wrong cities, snippets and duplicate jobs", () => {
  for (const change of [{ company: "编造公司" }, { position: "编造岗位" }, { city: "北京" }, { verified_page_opened: false }]) {
    assert.equal(assess([{ ...samples[0], ...change }, samples[1]!])?.satisfied, false, JSON.stringify(change));
  }
  assert.equal(assess([samples[0]!, samples[0]!])?.satisfied, false);
  assert.equal(assess(samples, receipts.map(receipt => ({ ...receipt, tool_name: "web_search" })))?.satisfied, false);
  assert.equal(assess(samples, receipts.map(receipt => ({ ...receipt, content: { ...receipt.content,
    title: receipt.content.content, content: "岗位正文不公开薪资。" } })))?.satisfied, false);
});

test("proposal salary quotes in recommendations cannot verify the opened main job", () => {
  const pages = receipts.map(receipt => ({ ...receipt, content: { ...receipt.content,
    content: `# 其他岗位\n薪资面议\n上海其他公司\n\n## 相似职位\n${receipt.content.content}` } }));
  assert.equal(assess(samples, pages)?.verified, 0);
});

test("ended recruitment cannot become a current salary sample through model qualification or today's access date", () => {
  for (const status of ["收藏 已结束", "招聘状态：已关闭", "本职位已下线", "Applications closed", "This job is no longer accepting applications."]) {
    const pages = receipts.map(receipt => ({ ...receipt, content: { ...receipt.content,
      content: receipt.content.content.replace("正在招聘", status) } }));
    const report = JSON.stringify({ city: "上海", qualified: true, samples: samples.map(sample => ({ ...sample, access_date: "2026-11-14", current: true })) });
    const result = assessQuotedResearchSamples("截至2026-11-14，调研当前上海公开招聘薪资，至少2条样本。", report, pages);
    assert.equal(result?.verified, 0, status);
    assert.match(result?.reason || "", /closed|ended|deadline/iu);
  }
});

test("historical recruitment remains usable only for an explicitly historical research request", () => {
  const pages = receipts.map(receipt => ({ ...receipt, content: { ...receipt.content,
    content: receipt.content.content.replace("正在招聘", "2024届\n收藏 已结束") } }));
  const report = JSON.stringify({ city: "上海", samples });
  assert.equal(assessQuotedResearchSamples("回顾2024/2025届历史招聘薪资，核验上海至少2条历史岗位样本。", report, pages)?.verified, 2);
  assert.equal(assessQuotedResearchSamples("核验上海当前招聘岗位薪资，至少2条样本，不要历史招聘启事。", report, pages)?.verified, 0);
  assert.equal(assessQuotedResearchSamples("核验上海当前招聘薪资，并对照历史招聘情况，至少2条样本。", report, pages)?.verified, 0,
    "a historical comparison mention must not reclassify current sample requirements");
  assert.equal(assessQuotedResearchSamples("搜索面向往届毕业生的上海公开招聘薪资，至少2条样本。", report, pages)?.verified, 0,
    "recruiting former graduates is not a request for historical recruitment data");
});

test("only source application deadlines expire samples, not historical years or an old publication date", () => {
  const subject = "截至2026-11-14，核验上海公开招聘岗位薪资，至少2条样本。";
  const report = JSON.stringify({ city: "上海", samples });
  const pagesWith = (detail: string) => receipts.map(receipt => ({ ...receipt, content: { ...receipt.content,
    content: `${receipt.content.content}\n${detail}` } }));
  for (const detail of ["投递时间：2024年9月27日-2026年10月27日（即将截止）", "申请截止日期：2026-11-13", '"validThrough": "2026-11-13T23:59:59+08:00"']) {
    assert.equal(assessQuotedResearchSamples(subject, report, pagesWith(detail))?.verified, 0, detail);
  }
  for (const detail of ["投递时间：2025年8月16日-2028年11月12日", "申请截止日期：2026-11-14", "发布时间：2024年9月27日", "公司成立于2024年；2025年业务增长。", "项目经验包括2024届实习项目，历史项目已结束。", "2025届\n招聘持续开放"]) {
    assert.equal(assessQuotedResearchSamples(subject, report, pagesWith(detail))?.verified, 2, detail);
  }
});

test("closed recommended roles do not close an independently verified active main job", () => {
  const pages = receipts.map(receipt => ({ ...receipt, content: { ...receipt.content,
    content: `${receipt.content.content}\n\n## 相似职位\n其他岗位\n已结束\n申请截止日期：2000-01-01` } }));
  assert.equal(assess(samples, pages)?.verified, 2, "two independent roles from the same employer remain valid");
});
