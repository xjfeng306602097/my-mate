import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type v8 from "node:v8";
import { assessResearchFindings, renderResearchReport, type ResearchRequirement } from "../src/research-findings.js";
import { researchFormatOnlyCompletionIssue, type NodeCompletionAssessment } from "../src/agent-dag-completion.js";
import { RuntimeMemoryMonitor } from "../src/runtime-memory-monitor.js";
import { automaticSearchProviderOrder, hasUsableSearchResults, searchWeb, setWebRequestForTests, type WebSearchResult } from "../src/web-capabilities.js";
import { WebNetworkError } from "../src/web-network.js";
import type { ConversationActionRecord } from "../src/types.js";

// Regression coverage for live session sess_20261201T142354069Z_000_pwds19:
// Guangzhou, Shanghai and Shenzhen workers read real census bulletins and cited
// verbatim quotes, yet all nine findings were rejected and the opaque reason sent
// two workers back to re-crawl the Web (≈0.8M wasted tokens).

function receipt(actionId: string, url: string, title: string, content: string): ConversationActionRecord {
  return {
    action_id: actionId,
    tool_name: "web_fetch",
    status: "succeeded",
    arguments: { url },
    result: { ok: true, url, title, content },
  } as unknown as ConversationActionRecord;
}

const requirement = (id: string, metric: string, unit?: string): ResearchRequirement => ({
  id, scope: "上海", metric, period: "latest", required: true, ...(unit ? { unit } : {}),
});

const censusBody = "上海市第七次全国人口普查主要数据公报。普查标准时点为2020年11月1日零时。"
  + "全市常住人口中，0-14岁人口为2436296人，占9.8%；15-59岁人口为16619137人，占66.8%；60岁及以上人口为5815462人，占23.4%，其中65岁及以上人口为4049012人，占16.3%。"
  + "全市常住人口中，男性人口为12875211人，占51.8%；女性人口为11995684人，占48.2%。常住人口性别比（以女性为100，男性对女性的比例）由2010年第六次全国人口普查的106.19上升为107.33。";
const censusAgeQuote = "全市常住人口中，0-14岁人口为2436296人，占9.8%；15-59岁人口为16619137人，占66.8%；60岁及以上人口为5815462人，占23.4%，其中65岁及以上人口为4049012人，占16.3%。";
const censusGenderQuote = "全市常住人口中，男性人口为12875211人，占51.8%；女性人口为11995684人，占48.2%。常住人口性别比（以女性为100，男性对女性的比例）由2010年第六次全国人口普查的106.19上升为107.33。";

test("grouped multi-category findings verify when every summarized number appears verbatim in the quote", () => {
  const source = receipt("act-census", "https://zh.wikisource.org/census", "上海市第七次全国人口普查主要数据公报", censusBody);
  const result = assessResearchFindings(
    [requirement("sh_age", "年龄结构占比", "%"), requirement("sh_gender", "性别构成", "%")],
    [
      { id: "sh_age", status: "verified", value: "0-14岁9.8%；15-59岁66.8%；60岁及以上23.4%；65岁及以上16.3%", observed_at: "2020年11月1日零时", quote: censusAgeQuote, action_id: "act-census" },
      { id: "sh_gender", status: "verified", value: "男51.8%；女48.2%；总人口性别比107.33（女=100）", observed_at: "2020年11月1日零时", quote: censusGenderQuote, action_id: "act-census" },
    ],
    [source],
  );
  assert.deepEqual(result.findings.map((row) => row.status), ["verified", "verified"]);
  assert.deepEqual(result.issues, []);
});

test("a grouped value with a number absent from the quote is rejected with a precise, actionable reason", () => {
  const source = receipt("act-census", "https://zh.wikisource.org/census", "上海市第七次全国人口普查主要数据公报", censusBody);
  const result = assessResearchFindings([requirement("sh_age", "年龄结构占比", "%")], [
    { id: "sh_age", status: "verified", value: "0-14岁9.8%；15-59岁66.8%；60岁及以上23.4%；65岁及以上17.9%", observed_at: "2020年11月1日零时", quote: censusAgeQuote, action_id: "act-census" },
  ], [source]);
  assert.equal(result.findings[0]!.status, "pending");
  assert.match(result.issues[0]!, /every number in value appears verbatim in quote/u);
});

test("year-end, ISO and census reference dates match equivalent published periods", () => {
  const bulletin = receipt("act-bulletin", "https://www.thepaper.cn/bulletin", "2025年上海市国民经济和社会发展统计公报",
    "2025年，上海经济平稳运行。年末全市常住人口2485.41万人，比上年末增加5.15万人。");
  const yearEnd = assessResearchFindings([requirement("sh_population", "常住人口总量", "万人")], [
    { id: "sh_population", status: "verified", value: "2485.41万人", observed_at: "2025年末", quote: "年末全市常住人口2485.41万人", action_id: "act-bulletin" },
  ], [bulletin]);
  assert.equal(yearEnd.findings[0]!.status, "verified", yearEnd.issues.join(" "));
  assert.equal(yearEnd.findings[0]!.observed_at, "2025年末");

  const wrongYear = assessResearchFindings([requirement("sh_population", "常住人口总量", "万人")], [
    { id: "sh_population", status: "verified", value: "2485.41万人", observed_at: "2024年末", quote: "年末全市常住人口2485.41万人", action_id: "act-bulletin" },
  ], [bulletin]);
  assert.equal(wrongYear.findings[0]!.status, "pending");
  assert.match(wrongYear.issues[0]!, /observed_at "2024年末" did not match/u);

  const census = receipt("act-census", "https://tjj.gz.gov.cn/census", "广州市第七次全国人口普查公报（第五号）", `普查标准时点为2020年11月1日零时。${censusAgeQuote}`);
  const iso = assessResearchFindings([requirement("gz_age", "年龄结构占比", "%")], [
    { id: "gz_age", status: "verified", value: "0-14岁9.8%；15-59岁66.8%；60岁及以上23.4%；65岁及以上16.3%", observed_at: "2020-11-01", quote: censusAgeQuote, action_id: "act-census" },
  ], [census]);
  assert.equal(iso.findings[0]!.status, "verified", iso.issues.join(" "));

  // PDF text extraction often inserts spaces around 年/月/日 ("2025 年 11 月 1 日零时").
  const pdfReceipt = receipt("act-sh-pdf", "https://tjj.sh.gov.cn/tjgb/sample.pdf", "上海市 2025 年全国 1%人口抽样调查主要数据公报",
    "调查的标准时点为 2025 年 11 月 1 日零时。全市常住人口为 2484 万人，其中男性人口为 1282 万人，占 51.61%；女性人口为 1202 万人，占 48.39%。");
  const pdfSpacedDate = assessResearchFindings([requirement("sh_pop_total", "常住人口总量", "万人")], [
    { id: "sh_pop_total", status: "verified", value: "2484万人", observed_at: "2025年11月1日零时", quote: "全市常住人口为 2484 万人", action_id: "act-sh-pdf" },
  ], [pdfReceipt]);
  assert.equal(pdfSpacedDate.findings[0]!.status, "verified", pdfSpacedDate.issues.join(" "));
});

test("researchFormatOnlyCompletionIssue allows auto-repair only for pure research_findings format mismatches", () => {
  const formatIssue = 'sh_pop_total: observed_at "2025年11月1日零时" did not match any published date/period in receipt act-1. Copy the exact date/year from that source. Submit an exact excerpt or an evidence-backed gap.';
  const base: NodeCompletionAssessment = {
    satisfied: false, blocked: false, failed: false,
    issues: [formatIssue], quality_issues: [], expected_artifacts: [], missing_artifacts: [],
    research: { findings: [], issues: [formatIssue] },
  };
  assert.equal(researchFormatOnlyCompletionIssue(base), true);
  assert.equal(researchFormatOnlyCompletionIssue({ ...base, blocked: true }), false);
  assert.equal(researchFormatOnlyCompletionIssue({ ...base, missing_artifacts: ["report.pdf"] }), false);
  assert.equal(researchFormatOnlyCompletionIssue({ ...base, issues: [formatIssue, "Provider interrupted."] }), false);
  assert.equal(researchFormatOnlyCompletionIssue({
    ...base,
    issues: ["bj_pop: No finding was submitted."],
    research: { findings: [], issues: ["bj_pop: No finding was submitted."] },
  }), false);
});

test("table values must be copied verbatim, including grouping commas", () => {
  const table = receipt("act-table", "https://www.citypopulation.de/guangzhou", "Guangzhou (Prefecture-level City) - Population",
    "| Guǎngzhōu Shì | Prefecture-level City | 广州市 | 10,270,000 | 12,701,948 | 18,676,605 |");
  const result = assessResearchFindings([{ id: "gz_population", scope: "广州", metric: "常住人口", period: "latest", required: true }], [
    { id: "gz_population", status: "verified", value: "18676605", observed_at: "2020", quote: "广州市2020年常住人口18676605人", action_id: "act-table" },
  ], [table]);
  // The quote must still be verbatim; a reworded table row is rejected with an exact reason.
  assert.equal(result.findings[0]!.status, "pending");
  assert.match(result.issues[0]!, /quote was not found verbatim/u);
  const verbatim = assessResearchFindings([{ id: "gz_population", scope: "广州", metric: "常住人口", period: "latest", required: true }], [
    { id: "gz_population", status: "verified", value: "18,676,605", observed_at: "2020", quote: "| 广州市 | 10,270,000 | 12,701,948 | 18,676,605 |", action_id: "act-table" },
  ], [receipt("act-table", "https://www.citypopulation.de/guangzhou", "Guangzhou Population 2020",
    "| Guǎngzhōu Shì | Prefecture-level City | 广州市 | 10,270,000 | 12,701,948 | 18,676,605 |")]);
  assert.equal(verbatim.findings[0]!.status, "verified", verbatim.issues.join(" "));
  const unformatted = assessResearchFindings([{ id: "gz_population", scope: "广州", metric: "常住人口", period: "latest", required: true }], [
    { id: "gz_population", status: "verified", value: "18676605", observed_at: "2020", quote: "| 广州市 | 10,270,000 | 12,701,948 | 18,676,605 |", action_id: "act-table" },
  ], [receipt("act-table", "https://www.citypopulation.de/guangzhou", "Guangzhou Population 2020",
    "| Guǎngzhōu Shì | Prefecture-level City | 广州市 | 10,270,000 | 12,701,948 | 18,676,605 |")]);
  assert.equal(unformatted.findings[0]!.status, "pending");
  assert.match(unformatted.issues[0]!, /value did not match/u);
});

test("elided quotes stitch only ordered verbatim segments and unknown receipts name the bad action_id", () => {
  const body = "全市常住人口中，男性人口为12875211人，占51.8%。其他说明文字若干。女性人口为11995684人，占48.2%。";
  const source = receipt("act-split", "https://publisher.example/census", "2020年人口普查公报", body);
  const req = requirement("sh_gender", "性别构成", "%");
  const ordered = assessResearchFindings([req], [{ id: "sh_gender", status: "verified", value: "男51.8%；女48.2%", observed_at: "2020年",
    quote: "男性人口为12875211人，占51.8% … 女性人口为11995684人，占48.2%", action_id: "act-split" }], [source]);
  assert.equal(ordered.findings[0]!.status, "verified", ordered.issues.join(" "));
  const reversed = assessResearchFindings([req], [{ id: "sh_gender", status: "verified", value: "男51.8%；女48.2%", observed_at: "2020年",
    quote: "女性人口为11995684人，占48.2% … 男性人口为12875211人，占51.8%", action_id: "act-split" }], [source]);
  assert.equal(reversed.findings[0]!.status, "pending");
  const unknown = assessResearchFindings([req], [{ id: "sh_gender", status: "verified", value: "男51.8%", observed_at: "2020年",
    quote: "男性人口为12875211人，占51.8%", action_id: "act-search-snippet" }], [source]);
  assert.match(unknown.issues[0]!, /action_id "act-search-snippet" is not a readable source receipt/u);
});

test("growth-only memory warnings never write synchronous heap snapshots; ratio warnings respect a cooldown", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-memory-regression-"));
  const MB = 1024 * 1024;
  let timestamp = Date.parse("2026-12-01T14:00:00.000Z");
  let heapUsed = 300 * MB;
  const snapshots: string[] = [];
  const monitor = new RuntimeMemoryMonitor({
    diagnosticsDir: root,
    now: () => new Date(timestamp),
    memoryUsage: () => ({ rss: heapUsed + 20, heapTotal: heapUsed + 10, heapUsed, external: 0, arrayBuffers: 0 }),
    heapStatistics: () => ({ heap_size_limit: 1_000 * MB } as ReturnType<typeof v8.getHeapStatistics>),
    writeHeapSnapshot: (target) => { snapshots.push(String(target)); return String(target); },
    warningHeapRatio: 0.7, criticalHeapRatio: 0.85, recoveryHeapRatio: 0.6,
    growthWindowMs: 60_000, growthWarningBytesPerMinute: 50 * MB, snapshotCooldownMs: 30 * 60_000,
    logger: { warn: () => {}, error: () => {} },
  });
  try {
    monitor.sample();
    // GC sawtooth at 30–45% of the heap limit: growth warnings flap repeatedly.
    for (let i = 0; i < 6; i += 1) {
      timestamp += 60_000; heapUsed = 450 * MB; assert.equal(monitor.sample().reasons.includes("heap_growth_warning"), true);
      timestamp += 60_000; heapUsed = 300 * MB; monitor.sample();
    }
    assert.equal(snapshots.length, 0);
    timestamp += 60_000; heapUsed = 720 * MB;
    assert.equal(monitor.sample().reasons.includes("heap_warning"), true);
    assert.equal(snapshots.length, 1);
    timestamp += 60_000; heapUsed = 300 * MB; monitor.sample();
    timestamp += 60_000; heapUsed = 300 * MB; monitor.sample();
    timestamp += 60_000; heapUsed = 730 * MB; monitor.sample();
    assert.equal(snapshots.length, 1, "a second ratio warning inside the cooldown must not snapshot again");
  } finally {
    monitor.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("long multi-entity queries accept a title naming three query terms", () => {
  const query = "广州市统计局 2024年 常住人口 各区 越秀 海珠 荔湾 天河 白云 黄埔 番禺";
  const page = (title: string): WebSearchResult => ({ title, url: "https://tjj.gz.gov.cn/report", description: "", position: 1 });
  assert.equal(hasUsableSearchResults(query, [page("广州市统计局：2024年各区常住人口数据")]), true);
  assert.equal(hasUsableSearchResults(query, [page("广州旅游攻略")]), false);
});

test("an engine that keeps timing out backs off longer than one minute", async () => {
  const saved = ["MY_MATE_WEB_SEARCH_PROVIDER", "BRAVE_SEARCH_API_KEY", "TAVILY_API_KEY"].map((key) => [key, process.env[key]] as const);
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "auto";
  delete process.env.BRAVE_SEARCH_API_KEY;
  delete process.env.TAVILY_API_KEY;
  const realNow = Date.now;
  let now = 1_800_000_000_000;
  Date.now = () => now;
  const unrelated = { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from("<html><body></body></html>") };
  try {
    setWebRequestForTests(async (input) => {
      const url = String(input.url);
      if (url.includes("so.com")) throw new WebNetworkError("web_request_timeout", "Fixture timeout");
      return { url, ...unrelated };
    });
    const query = "上海 常住人口 公报";
    await searchWeb(query, 3);
    now += 61_000;
    const second = await searchWeb(query, 3);
    assert.equal((second.attempts as Array<{ provider: string; code?: string; skipped?: boolean }>)
      .find((attempt) => attempt.provider === "so360")?.skipped, undefined, "the first 60 s cooldown expired");
    now += 61_000;
    const third = await searchWeb(query, 3);
    assert.equal((third.attempts as Array<{ provider: string; skipped?: boolean }>)
      .find((attempt) => attempt.provider === "so360")?.skipped, true, "a repeated timeout extends the cooldown beyond 60 s");
    assert.equal(automaticSearchProviderOrder(query, now).includes("so360"), true);
  } finally {
    Date.now = realNow;
    setWebRequestForTests(null);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("renderResearchReport accepts methodology definitions and HTTP diagnostic rows while still blocking fabricated figures", () => {
  const rows = [
    { id: "gz_pop_total", scope: "广州", metric: "常住人口总量", period: "latest", required: false, status: "source_unavailable" as const },
    { id: "gz_age_structure", scope: "广州", metric: "年龄结构", period: "latest", required: false, status: "source_unavailable" as const },
    { id: "gz_sex_structure", scope: "广州", metric: "性别结构", period: "latest", required: false, status: "source_unavailable" as const },
  ];
  const validDraft = [
    "### 1.1 调研范围与指标",
    "每城四项指标，共 16 个指标单元：常住人口总量；各区常住人口分布；年龄结构（0–14 岁、15–59 岁或 15–64 岁、60 岁及以上、65 岁及以上占比）；性别结构（男女人口数、占比、总人口性别比，女性=100）。",
    "",
    "| 编号 | 城市 | 指标 | 失败原因 |",
    "| --- | --- | --- | --- |",
    "| 1 | 广州 | 常住人口总量 | `tjj.gz.gov.cn` HTTPS 连接被断开、HTTP 栏目页 403；状态码 502 超时 |",
    "",
    "{{research_evidence}}",
  ].join("\n");
  assert.equal(renderResearchReport(validDraft, rows).issue, undefined);
  assert.match(renderResearchReport(`${validDraft}\n\n广州常住人口总量约 1897.80 万人。`, rows).issue || "", /gz_pop_total/u);
  assert.match(renderResearchReport(`${validDraft}\n\n广州年龄结构：0–14 岁占比 13.8%。`, rows).issue || "", /gz_age_structure/u);
  assert.match(renderResearchReport(`${validDraft}\n\n广州性别结构：总人口性别比 108.6（女性=100）。`, rows).issue || "", /gz_sex_structure/u);
});
