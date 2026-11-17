import { unavailableWebPage } from "./web-page-status.js";
import { extractedHtml } from "./web-capabilities.js";
import { withoutNegatedResearchScopes } from "./conversation-advice-intent.js";
import { extractResearchScopes, parseQuotaCount } from "./research-scope-extraction.js";
import { researchAcceptanceProfile, type ResearchAcceptanceProfile } from "./research-acceptance-profiles.js";

type Receipt = { tool_name: string; is_error: boolean; content: Record<string, unknown> };
const SALARY_QUOTE_FIELDS = ["raw_salary_text", "original_quote", "quote"] as const;
const normalized = (value: unknown) => String(value ?? "").normalize("NFKC").toLowerCase().replace(/[\s,，]/gu, "");
const urlKey = (value: unknown) => { try { const url = new URL(String(value)); url.hash = ""; return url.toString(); } catch { return ""; } };
const requestScopes = (request: string, scopes?: string[]) => scopes ?? extractResearchScopes(withoutNegatedResearchScopes(request)).scopes;
type SampleOptions = { scopes?: string[]; profile?: ResearchAcceptanceProfile };
const isJobDetailUrl = (value: string) => {
  const url = new URL(value);
  return /\/(?:job[-_]?detail|zpdetail|jobs?\/(?:detail|view)|jobs\/recruit\/detail|intern)\/[^/]+(?:\/ref\/[^/]+)?\/?$|\/job\/(?:\d+|[a-f\d]{24})(?:\.s?html)?\/?$|\/job\d+\.shtml$/iu.test(url.pathname)
    || /\/detail\/job\/?$/iu.test(url.pathname) && url.searchParams.has("id");
};
const salaryRangePattern = /\d+(?:\.\d+)?\s*(?:[kK]|[千万](?:元)?|元)?\s*[-~–—至]\s*\d+(?:\.\d+)?\s*(?:[kK]|[千万](?:元)?|元)?(?:\s*[/／]\s*(?:月|年|天|日))?/u;
const salaryScale = (text: string) => /万/u.test(text) ? 10000 : /[k千]/iu.test(text) ? 1000 : 1;
const consistentRangeScale = (text: string) => new Set((text.match(/k|[千万](?:元)?|元/giu) || []).map(salaryScale)).size <= 1;
const salaryPeriod = (text: string) => /(?:\/年|年薪|year|annual)/iu.test(text) ? "year" : /(?:\/(?:天|日)|日薪|daily|per\s*day)/iu.test(text) ? "day" : /(?:\/月|月薪|month|\d+薪)/iu.test(text) ? "month" : "";
const salaryPayCount = (text: string) => text.match(/(\d+)薪/u)?.[1];
const salaryCurrency = (text: string) => /(?:usd|美元|\$)/iu.test(text) ? "USD" : "CNY";
const numericSalaryPattern = /(?:\d[\d,.]*(?:\s*[-–—~至]\s*\d[\d,.]*)?\s*(?:万元|万|千元|[kK](?=[\s/／·,，。;；]|$)|元|美元)|(?:[$¥￥]|\b(?:CNY|RMB|USD)\s*)\s*\d[\d,.]*)/u;
function salaryAmount(body: string): string | undefined {
  // Job pages also expose corporate money, notably registered capital. Those
  // fields cannot establish that the current role's masked pay is readable.
  body = body.split(/^[\t ]*(?:#{1,6}[\t ]+)?(?:公司介绍|公司信息|公司基本信息|工商信息|company profile|company information|about the company)[\t ]*[:：]?[\t ]*$/imu, 1)[0]!;
  for (const match of body.matchAll(new RegExp(numericSalaryPattern, "gu"))) {
    const label = body.slice(Math.max(0, match.index! - 100), match.index);
    if (!/(?:注册资本|注册资金|实缴资本|融资金额|营业收入|营业额|公司估值|registered\s+capital|annual\s+revenue)\s*(?:[:：为]\s*)?(?:人民币\s*)?$/iu.test(label)) return match[0];
  }
  // A public posting may state "200-400/天" without naming its currency.
  // Preserve that explicit period; the report must still mark missing units.
  for (const match of body.matchAll(new RegExp(salaryRangePattern, "gu"))) {
    if (/[/／](?:月|年|天|日)$/u.test(match[0])) return match[0];
  }
  return undefined;
}

/** Catch model-authored schema drift before spending the research budget. */
export function salarySampleContractIssue(request: string, contract: Record<string, unknown>): string | null {
  request = withoutNegatedResearchScopes(request);
  if (!/薪酬|薪资|工资|\bsalar(?:y|ies)\b/iu.test(request) || !/样本|\bsamples?\b/iu.test(request)) return null;
  const properties = contract.properties as Record<string, unknown> | undefined;
  const samples = properties?.samples as { items?: { properties?: Record<string, unknown> } } | undefined;
  const fields = samples?.items?.properties;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return null;
  if (SALARY_QUOTE_FIELDS.some(field => field in fields) || "page_evidence" in fields) {
    if ("salary_range" in fields || "salary_min" in fields && "salary_max" in fields) return null;
  }
  return "Salary sample output_contract.properties.samples.items.properties must use salary_range (or salary_min and salary_max) and quote (or raw_salary_text, original_quote, page_evidence). Prefer company, position, city, salary_range, salary_unit, quote, source_url, access_date. Unsupported field names cannot be verified; correct the proposal before execution.";
}
function primarySourceBody(receipt: Receipt): string {
  let body = typeof receipt.content.content === "string" ? receipt.content.content
    : typeof receipt.content.text === "string" ? receipt.content.text : "";
  const url = urlKey(receipt.content.url);
  if (receipt.content.format === "html" && url) body = extractedHtml(body, url).content;
  // An opened job detail does not verify other jobs linked in recommendations.
  // Only explicit standalone section headings delimit that region.
  return body.split(/^[\t ]*(?:#{1,6}[\t ]+)?(?:相似职位|推荐职位|相关推荐|猜你喜欢|similar jobs|related jobs|recommended jobs)[\t ]*[:：]?[\t ]*$/imu, 1)[0]!;
}

/** HTTP success is not salary evidence when the opened role hides its pay. */
export function salaryPageEvidenceGap(request: string, page: Record<string, unknown>): string | null {
  request = withoutNegatedResearchScopes(request);
  request = request.replace(/(?:不需要|无需|不要|不用)(?:关注|核验|调研|读取|提供)?(?:薪资|薪酬|工资)|\b(?:without|no need (?:for|to verify))\s+(?:salary|compensation)\b/giu, "");
  if (!/薪酬|薪资|工资|\bsalar(?:y|ies)\b|\bcompensation\b/iu.test(request)
    || !/招聘|岗位|职位|\b(?:recruitment|recruiting|jobs?|positions?)\b/iu.test(request)) return null;
  const url = urlKey(page.url);
  if (!url || !isJobDetailUrl(url)) return null;
  const body = primarySourceBody({ tool_name: "web_fetch", is_error: false, content: page });
  if (salaryAmount(body)) return null;
  if (page.truncated === true && !/\*{2,}\s*[-~–—至]\s*\*{2,}/u.test(body)) return null;
  return "The opened job detail has no numeric salary in its primary body. Metadata and recommended jobs cannot fill this gap. Try an authorized browser once or change to a different source with publicly readable pay.";
}

function dateInText(value: string): string | null {
  const match = value.match(/(\d{4})(?:年|[-/.])(\d{1,2})(?:月|[-/.])(\d{1,2})日?/u);
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? `${match[1]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
    : null;
}

function historicalResearch(request: string, _today: string): boolean {
  const positiveIntent = request.replace(/(?:不要|不需要|无需|不含|排除|避免|不是|并非)[^。；;，,]{0,16}(?:历史|回顾|回溯|往届|往年|past|historical|history)/giu, "");
  if (/(?:当前|目前|截至现在|截至目前|现在的招聘|current|currently|as\s+of\s+now|latest|today)/iu.test(positiveIntent)) return false;
  return /(?:历史(?:招聘|岗位|薪酬|薪资|工资|样本|数据|情况|记录|调研|研究)|(?:招聘|岗位|薪酬|薪资|工资)(?:历史|回顾)|回顾.{0,20}(?:招聘|岗位|薪酬|薪资)|回溯.{0,20}(?:招聘|岗位|薪酬|薪资)|(?:往年|往届)(?:招聘|岗位|薪酬|薪资|数据)|过去的招聘|过往招聘|historical\s+(?:research|recruitment|jobs?|salary)|recruitment\s+history|past recruitment|previous hiring)/iu.test(positiveIntent);
}

function jobIsClosed(body: string): boolean {
  return body.split(/\r?\n/u).some(line => {
    const value = line.replace(/[#*`]/gu, "").trim();
    return /^(?:收藏\s*)?已结束[。.!！]?$/u.test(value)
      || /^(?:(?:招聘|职位|岗位)(?:信息|状态)?\s*[:：]?\s*(?:本职位|该职位|该岗位)?|(?:本职位|该职位|该岗位)\s*(?:招聘)?)(?:已结束|已关闭|已截止|已下线|已过期|暂停招聘|停止招聘|不再接受(?:申请|简历)|停止接收简历)[。.!！]?$/u.test(value)
      || /^(?:(?:job|recruitment|application)(?:\s+status)?\s*[:：]?\s*)?(?:applications?\s+closed|position\s+closed|closed|expired|(?:this\s+)?(?:job|position|role)\s+(?:is\s+)?no longer accepting applications|no longer accepting applications)[.!]?$/iu.test(value);
  });
}

type ResearchAsOf = { date: string; instant: number };

function researchAsOf(request: string, now: Date): ResearchAsOf {
  const requested = request.match(/(?:截至|as\s+of)\s*(\d{4}(?:年|[-/.])\d{1,2}(?:月|[-/.])\d{1,2}日?)/iu)?.[1];
  const date = requested ? dateInText(requested) : null;
  if (!date) return { date: now.toISOString().slice(0, 10), instant: now.getTime() };
  const [year, month, day] = date.split("-").map(Number);
  // A date-only as-of request includes the full named calendar day.
  return { date, instant: Date.UTC(year!, month! - 1, day! + 1) - 1 };
}

function zonedTimestamp(value: string): number | null {
  const match = value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/iu);
  if (!match || !dateInText(match[1]!)) return null;
  if (Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4] || 0) > 59) return null;
  if (match[5] !== "Z" && (Number(match[5]!.slice(1, 3)) > 23 || Number(match[5]!.slice(4, 6)) > 59)) return null;
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? instant : null;
}

function pastApplicationDeadline(body: string, asOf: ResearchAsOf): boolean {
  const labels = /投递时间|投递截止(?:时间|日期)?|报名时间|报名截止(?:时间|日期)?|申请时间|申请截止(?:时间|日期)?|招聘截止(?:时间|日期)?|application\s+deadline|posting\s+deadline|recruitment\s+deadline|closing\s+date|validThrough/giu;
  for (const line of body.split(/\r?\n/u)) {
    for (const match of line.matchAll(labels)) {
      const tail = line.slice(match.index! + match[0].length);
      const timestamps = [...tail.matchAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})/giu)];
      if (timestamps.length) {
        const deadline = zonedTimestamp(timestamps.at(-1)![0]);
        if (deadline === null || deadline < asOf.instant) return true;
        continue;
      }
      const dates = [...tail.matchAll(/\d{4}(?:年|[-/.])\d{1,2}(?:月|[-/.])\d{1,2}日?/gu)]
        .map(date => dateInText(date[0]!)).filter((date): date is string => Boolean(date));
      const deadline = dates.at(-1);
      if (deadline && deadline < asOf.date) return true;
    }
  }
  return false;
}

export function verifiedSalarySources(request: string, reply: string, receipts: Receipt[], now = new Date(), scopes?: string[]): Array<{ url: string; scope: string }> {
  const scopeList = requestScopes(request, scopes);
  const asOf = researchAsOf(request, now);
  const historical = historicalResearch(request, now.toISOString().slice(0, 10));
  const detailRequired = /(?:岗位|职位)[^。；;]{0,30}(?:详情)?页(?:面)?|job[- ]?detail/iu.test(request);
  const report = normalized(reply).replace(/[‐‑‒–—−]/gu, "-");
  const sources = new Map<string, { url: string; scope: string }>();
  for (const receipt of receipts) {
    if (receipt.is_error || receipt.content.ok !== true || !["web_fetch", "browser_snapshot"].includes(receipt.tool_name)
      || receipt.content.evidence_kind === "link_index") continue;
    const url = urlKey(receipt.content.url);
    if (!url || detailRequired && !isJobDetailUrl(url)) continue;
    const body = primarySourceBody({ ...receipt, content: { ...receipt.content, content: receipt.content.content ?? receipt.content.text } });
    const quote = salaryAmount(body);
    if (!quote || !reply.includes(url) || !report.includes(normalized(quote).replace(/[‐‑‒–—−]/gu, "-"))
      || unavailableWebPage(String(receipt.content.title || ""), body)
      || !historical && (jobIsClosed(body) || pastApplicationDeadline(body, asOf))) continue;
    const matched = scopeList.filter(scope => body.includes(scope));
    if (matched.length > 1) continue;
    sources.set(url, { url, scope: matched[0] || "" });
  }
  return [...sources.values()];
}

/** A readable page cannot turn a self-declared missing deliverable into verified research. */
export function reportedResearchGap(reply: string): string | null {
  // A report may put its own hard gaps in JSON. Inspect only that top-level
  // field, not arbitrary quoted source text or code examples.
  const gaps: string[] = [];
  for (const candidate of [...reply.matchAll(/```(?:json)?\s*([\s\S]*?)```/gu)].map(match => match[1]!).concat(reply)) {
    try {
      const report = JSON.parse(candidate);
      if (report && Array.isArray(report.data_gaps)) gaps.push(...report.data_gaps.filter((gap: unknown): gap is string => typeof gap === "string"));
    } catch { /* narrative reports use the prose checks below */ }
  }
  const prose = [reply.replace(/```[\s\S]*?```/gu, "").replace(/^\s*>[^\n]*$/gmu, ""), ...gaps].join("\n").replace(/\*{1,2}/gu, "");
  const unmetAcceptanceRow = prose.split(/\n(?=#{1,6}\s)/u).some(section =>
    /^#{1,6}\s[^\n]*(?:验收|acceptance)/iu.test(section) && section.split("\n").slice(1).some(line =>
      !/(?:可选|optional)/iu.test(line) && /^\s*\|[^|\n]+\|\s*(?:未达成|未通过|未满足|未完成|不通过|失败|not met|not satisfied|failed)(?=[（(\s|：:，,]|$)/iu.test(line)));
  if (/(?:本节点|本任务|本轮调研|本次调研)\s*(?:尚未|未能|无法|未)\s*(?:完成|满足|达到|达成|通过)(?:既定的?|要求的?|全部)?\s*验收(?:标准|要求)/u.test(prose)
    || /(?:无法|未能|尚未|不能)满足[^。\n]{0,160}(?:完整覆盖要求|必需要求|验收标准|验收要求)/u.test(prose)
    || /(?:尚未|未能|无法)\s*(?:完成|达到|达成)\s*验收(?:标准|要求)/u.test(prose)
    || /(?:未能|尚未|无法)达到[^。\n]{0,100}(?:条|个)[^。\n]{0,30}(?:下限|最低要求)/u.test(prose)
    || /(?:交付未达标|验收标准[^。\n]{0,40}未能满足)/u.test(prose)
    || /(?:岗位薪酬矩阵|薪资矩阵|薪酬表|薪资表|\d+\s*个单元格)[^。\n]{0,40}(?:全部|均|所有)[^。\n]{0,15}缺失/u.test(prose)
    || /验收(?:标准|要求)[^。\n]{0,100}(?:未达成|未通过|未满足|未完成)/u.test(prose)
    || unmetAcceptanceRow
    || /\bthis (?:node|task|step|research) (?:has not|did not|could not|cannot|was unable to) (?:meet|satisfy|complete) (?:the )?acceptance (?:criteria|requirements)/iu.test(prose)) {
    return "The research report explicitly says its acceptance criteria are unmet.";
  }
  if (/^(?:No (?:current )?(?:source|web) evidence was (?:obtained|retrieved)|(?:本轮|本次|目前|当前)?(?:未能|没有|未)(?:获得|取得|获取)(?:任何|可核验的|有效的)?(?:来源证据|网页证据|有效样本|有效证据))/imu.test(prose)
    || /\brequired (?:facts|source evidence) remain (?:unavailable|unverified)\b/iu.test(prose)
    || /可核验[^\n。]{0,120}样本数\s*[:：=]\s*0\b/u.test(prose)
    || /(?:取证失败报告|调研失败报告|取证整体失败|候选清单无法交付|research failure report)/iu.test(prose)
      && /(?:候选(?:数量|清单)?|条目|candidate)[^\n]{0,80}(?:[:：]|为)\s*0\s*(?:家|个|条|\b)/iu.test(prose)) {
    return "The research result explicitly reports missing required Web evidence.";
  }
  return null;
}

/** Salary-guide landing pages and search snippets are leads, not salary observations. */
export function missingSalaryEvidence(request: string, receipts: Receipt[], reply?: string, now = new Date(), scopes?: string[]): string | null {
  const scopeList = requestScopes(request, scopes);
  request = withoutNegatedResearchScopes(request);
  if (!/薪酬|薪资|工资|\bsalar(?:y|ies)\b|\bcompensation\b/iu.test(request)) return null;
  const minimum = request.match(/至少\s*(\d+)\s*条/u)?.[1];
  if (minimum && reply) {
    for (const candidate of [...reply.matchAll(/```(?:json)?\s*([\s\S]*?)```/gu)].map(match => match[1]!).concat(reply)) {
      let report: Record<string, unknown>;
      try { report = JSON.parse(candidate); } catch { continue; }
      if (!report || !Array.isArray(report.records)) continue;
      const records = report.records.filter((row): row is Record<string, unknown> => row && typeof row === "object" && !Array.isArray(row));
      const numeric = records.filter(row => [row.monthly_min_cny, row.monthly_max_cny, row.salary_min, row.salary_max]
        .some(value => typeof value === "number" && Number.isFinite(value) && value > 0));
      if (numeric.length < Number(minimum)) return `Salary research contains only ${numeric.length} numeric records; ${minimum} required. Negotiable salaries, metadata-only leads and empty amounts do not satisfy the numeric evidence minimum.`;
      break;
    }
  }
  // Quoted rows already prove company, role, city and pay against a retrieved
  // body. Do not reject that proof merely because a site uses another URL shape.
  const quoted = reply ? assessQuotedResearchSamples(request, reply, receipts, now, { scopes: scopeList }) : null;
  if (quoted) {
    if (!quoted.satisfied) return quoted.reason;
    for (const scope of scopeList.length ? scopeList : [""]) {
      const count = new Set(quoted.evidence.filter(item => !scope || item.scope === scope).map(item => item.url)).size;
      if (count < quoted.required) return `Salary research: ${scope || "sources"} has only ${count} verified source-body samples; ${quoted.required} required for each requested scope.`;
    }
    return null;
  }
  const asOf = researchAsOf(request, now);
  const currentRecruitment = /招聘|岗位|\b(?:recruit(?:ment|ing)?|job|position)\b/iu.test(request) &&
    !historicalResearch(request, now.toISOString().slice(0, 10));
  const requiresJobDetailPages = Boolean(minimum && currentRecruitment &&
    /(?:岗位|职位)[^。；;]{0,30}(?:详情)?页(?:面)?|job[- ]?detail/iu.test(request));
  if (requiresJobDetailPages) {
    const counts = new Map((scopeList.length ? scopeList : [""]).map(scope => [scope, new Set<string>()]));
    const reportedText = normalized(reply).replace(/[‐‑‒–—−]/gu, "-");
    for (const receipt of receipts) {
      if (receipt.is_error || !["web_fetch", "browser_snapshot"].includes(receipt.tool_name) || receipt.content.ok !== true || receipt.content.evidence_kind === "link_index") continue;
      const url = urlKey(receipt.content.url);
      if (!url || !isJobDetailUrl(url)) continue;
      const sourceBody = primarySourceBody(receipt);
      const salaryQuote = salaryAmount(sourceBody);
      if (!salaryQuote || unavailableWebPage(String(receipt.content.title || ""), sourceBody) ||
        jobIsClosed(sourceBody) || pastApplicationDeadline(sourceBody, asOf)) continue;
      if (!reply || !reply.includes(url) || !reportedText.includes(normalized(salaryQuote).replace(/[‐‑‒–—−]/gu, "-"))) continue;
      const sourceScopes = scopeList.filter(scope => sourceBody.includes(scope));
      const scope = scopeList.length ? sourceScopes.length === 1 ? sourceScopes[0]! : null : "";
      if (scope === null) continue;
      counts.get(scope)?.add(url);
    }
    const gaps = [...counts].filter(([, urls]) => urls.size < Number(minimum));
    if (gaps.length) {
      const detail = gaps.map(([scope, urls]) => `${scope ? `${scope} ` : ""}has only ${urls.size} distinct current job-detail page(s) with a numeric salary in the primary body and matching report quote`).join("; ");
      return `Salary research: ${detail}; ${minimum} required for each requested scope.`;
    }
  }
  const found = receipts.some(receipt => {
    if (receipt.is_error || receipt.content.ok === false || !["web_fetch", "browser_navigate", "browser_snapshot"].includes(receipt.tool_name)
      || receipt.content.evidence_kind === "link_index") return false;
    const body = [receipt.content.content, receipt.content.text, receipt.content.body].filter(value => typeof value === "string").join("\n");
    const sourceBody = primarySourceBody(receipt);
    return !unavailableWebPage(String(receipt.content.title || ""), body) &&
      (!currentRecruitment || !jobIsClosed(sourceBody) && !pastApplicationDeadline(sourceBody, asOf)) &&
      /薪酬|薪资|工资|年薪|月薪|岗位|职位|工程师|baseSalary|\bsalar(?:y|ies)\b|\bcompensation\b|\b(?:pay|engineer|job)\b/iu.test(`${receipt.content.title || ""}\n${body}`) &&
      (salaryAmount(body) || /"baseSalary"\s*:/u.test(body) && /"(?:minValue|maxValue|value)"\s*:\s*\d/u.test(body));
  });
  return found ? null : "Salary research has no numeric salary evidence in a readable source; report indexes, download pages and search snippets cannot verify the requested figures.";
}

/** Validate quoted, structured samples against retrieved bodies, never search snippets. */
export function assessQuotedResearchSamples(request: string, reply: string, receipts: Receipt[], now = new Date(), options: SampleOptions = {}): QuotedSamplesResult | null {
  const profile = options.profile;
  if (profile?.verifier === "quote") return assessQuoteSamples(request, reply, receipts, options.scopes ?? requestScopes(request), profile);
  if (!/(?:招聘|岗位|salary|salaries)/iu.test(request) || !/(?:样本|samples?)/iu.test(request)) return null;
  const scopeList = requestScopes(request, options.scopes);
  const scopeField = profile?.scope_field ?? "city";
  const quoteFields = profile?.quote_fields ?? SALARY_QUOTE_FIELDS;
  let report: Record<string, unknown> | undefined;
  for (const candidate of [...reply.matchAll(/```(?:json)?\s*([\s\S]*?)```/gu)].map(match => match[1]!).concat(reply)) {
    try { const value = JSON.parse(candidate); if (value && Array.isArray(value.samples)) { report = value; break; } } catch { /* prose is not a structured result */ }
  }
  // Only apply row-level checks when the result actually supplies this schema.
  // Prose/table reports retain normal Web acceptance; JSON is not a user requirement.
  if (!report) return null;
  const pages = receipts.filter(receipt => !receipt.is_error && ["web_fetch", "browser_snapshot"].includes(receipt.tool_name) && receipt.content.ok === true && receipt.content.evidence_kind !== "link_index" &&
    !unavailableWebPage(String(receipt.content.title || ""), primarySourceBody(receipt)));
  const samples = report.samples as Array<Record<string, unknown>>;
  const seen = new Set<string>();
  const today = now.toISOString().slice(0, 10);
  const asOf = researchAsOf(request, now);
  const allowHistorical = historicalResearch(request, today);
  let temporallyUnqualified = 0;
  let verified = 0;
  const evidenceKeys: Array<{ url: string; scope: string }> = [];
  for (const sample of samples) {
    if (!sample || typeof sample !== "object" || sample.verified_page_opened === false) continue;
    const url = urlKey(sample.source_url);
    const quotations = quoteFields.map(field => sample[field]).filter(value => value !== undefined);
    if (quotations.some(value => typeof value !== "string" || !normalized(value) || normalized(value) !== normalized(quotations[0]))) continue;
    const directQuote = quotations.length > 0;
    const evidence = String(quotations[0] ?? sample.page_evidence ?? "");
    // Plans may name the excerpt quote/original_quote/page_evidence and the role position. Validate
    // the same source facts without forcing one model-authored field spelling.
    const ranges = [...normalized(evidence).matchAll(new RegExp(salaryRangePattern, "gu"))].map(match => match[0]);
    const salaryQuote = ranges.find(range => /[k千万元]|\/(?:月|年|天|日)/iu.test(range)) || ranges[0];
    const quote = normalized(directQuote ? evidence : salaryQuote);
    const page = pages.find(receipt => url && urlKey(receipt.content.url) === url &&
      quote.length >= 3 && normalized(primarySourceBody(receipt)).includes(quote));
    if (!page || !salaryQuote || !consistentRangeScale(salaryQuote)) continue;
    const sourceBody = primarySourceBody(page);
    if (!allowHistorical && (jobIsClosed(sourceBody) || pastApplicationDeadline(sourceBody, asOf))) {
      temporallyUnqualified += 1;
      continue;
    }
    const body = normalized(sourceBody);
    const title = sample.title ?? sample.position;
    const identity = [sample.company, title].every(value => typeof value === "string" && normalized(value).length > 1 && body.includes(normalized(value)));
    const stated = sample[scopeField] ?? report[scopeField];
    const scopeKey = normalized(stated);
    if (report[scopeField] !== undefined && normalized(report[scopeField]) !== scopeKey) continue;
    const scopeRequired = scopeList.length > 0 || !profile || profile.verifier === "salary";
    const unit = normalized(sample.salary_unit);
    const range = typeof sample.salary_range === "string" ? normalized(sample.salary_range) : "";
    const declaredRange = range.match(salaryRangePattern)?.[0];
    if (declaredRange && !consistentRangeScale(declaredRange)) continue;
    const amounts = (text: string, scale: number) => text.match(/\d+(?:\.\d+)?/gu)!.slice(0, 2).map(value => Number(value) * scale);
    const quotedAmounts = amounts(salaryQuote, salaryScale(salaryQuote));
    const rangeAmounts = declaredRange ? amounts(declaredRange, /[k千万元]/iu.test(declaredRange) ? salaryScale(declaredRange) : salaryScale(unit)) : undefined;
    const hasNumericBounds = sample.salary_min !== undefined || sample.salary_max !== undefined;
    let bounds = rangeAmounts;
    if (hasNumericBounds) {
      if (![sample.salary_min, sample.salary_max].every(value => typeof value === "number" && Number.isFinite(value))) continue;
      bounds = [Number(sample.salary_min) * salaryScale(unit), Number(sample.salary_max) * salaryScale(unit)];
    } else if (!unit) continue;
    // Semantic labels need their punctuation: removing a comma from
    // "经验3-5年，薪酬" would invent the annual-pay label "年薪".
    const periods = [salaryPeriod(evidence), salaryPeriod(unit), salaryPeriod(range)].filter(Boolean);
    const periodMismatch = periods.some(period => period !== periods[0]);
    const payCounts = [salaryPayCount(quote), salaryPayCount(unit), salaryPayCount(range)].filter(Boolean);
    const payCountMismatch = payCounts.some(count => count !== payCounts[0]);
    const rangeSyntaxValid = declaredRange && range.startsWith(declaredRange) && /^(?:(?:[*×x·]|共)?\d+薪)?$/u.test(range.slice(declaredRange.length));
    const declaredRangeMatches = sample.salary_range === undefined || rangeSyntaxValid && rangeAmounts?.every((value, index) => value === quotedAmounts[index]) === true;
    const rangeUnitMismatch = !hasNumericBounds && salaryScale(unit) > 1 && !!declaredRange && /[k千万元]/iu.test(declaredRange) && salaryScale(declaredRange) !== salaryScale(unit);
    const currencyMismatch = sample.salary_range !== undefined && salaryCurrency(evidence) !== salaryCurrency(unit);
    const numericMatch = !periodMismatch && !payCountMismatch && !rangeUnitMismatch && !currencyMismatch && declaredRangeMatches && bounds && bounds[0]! >= 0 && bounds[1]! >= bounds[0]! &&
      bounds.every((value, index) => value === quotedAmounts[index]);
    const key = `${url}:${normalized(sample.company)}:${normalized(title)}`;
    if (!identity || scopeRequired && !scopeKey || scopeKey && !body.includes(scopeKey) || sample[scopeField] !== undefined && normalized(sample[scopeField]) !== scopeKey || !numericMatch || seen.has(key)) continue;
    seen.add(key); verified += 1;
    evidenceKeys.push({ url, scope: stated === undefined ? "" : String(stated) });
  }
  const minimum = parseQuotaCount(request.match(/至少\s*([\d一二两三四五六七八九十]+)\s*(?:条|个)/u)?.[1]) || 1;
  return { satisfied: verified >= minimum && verified === samples.length,
    reason: `Research sample evidence: ${verified}/${samples.length} distinct samples match the primary source body quotations, company, role, scope and salary; ${minimum} required.` +
      (temporallyUnqualified ? ` ${temporallyUnqualified} sample(s) are closed or past their application deadline and cannot support current recruitment.` : ""), verified, required: minimum, evidence: evidenceKeys };
}

type QuotedSamplesResult = { satisfied: boolean; reason: string; verified: number; required: number; evidence: Array<{ url: string; scope: string }> };

/** Profile-driven verifier for non-numeric research: each row must quote text found in the opened source body. */
function assessQuoteSamples(request: string, reply: string, receipts: Receipt[], scopes: string[], profile: ResearchAcceptanceProfile): QuotedSamplesResult | null {
  let report: Record<string, unknown> | undefined;
  for (const candidate of [...reply.matchAll(/```(?:json)?\s*([\s\S]*?)```/gu)].map(match => match[1]!).concat(reply)) {
    try { const value = JSON.parse(candidate); if (value && Array.isArray(value.samples)) { report = value; break; } } catch { /* prose is not a structured result */ }
  }
  if (!report) return null;
  const samples = report.samples as Array<Record<string, unknown>>;
  const pages = receipts.filter(receipt => !receipt.is_error && ["web_fetch", "browser_snapshot"].includes(receipt.tool_name) && receipt.content.ok === true
    && receipt.content.evidence_kind !== "link_index" && !unavailableWebPage(String(receipt.content.title || ""), primarySourceBody(receipt)));
  const seen = new Set<string>();
  const evidence: Array<{ url: string; scope: string }> = [];
  for (const sample of samples) {
    if (!sample || typeof sample !== "object" || sample.verified_page_opened === false) continue;
    const url = urlKey(sample.source_url);
    const quotes = profile.quote_fields.map(field => sample[field]).filter(value => value !== undefined);
    if (!url || !quotes.length || quotes.some(value => typeof value !== "string" || normalized(value) !== normalized(quotes[0]))) continue;
    const quote = normalized(quotes[0]);
    const page = pages.find(receipt => urlKey(receipt.content.url) === url && quote.length >= 3 && normalized(primarySourceBody(receipt)).includes(quote));
    if (!page) continue;
    const body = primarySourceBody(page);
    const stated = sample[profile.scope_field] ?? report[profile.scope_field];
    const scopeKey = normalized(stated);
    if (scopes.length && (!scopeKey || !scopes.some(scope => normalized(scope) === scopeKey))) continue;
    if (scopeKey && !normalized(body).includes(scopeKey)) continue;
    if (seen.has(url + quote)) continue;
    seen.add(url + quote);
    evidence.push({ url, scope: stated === undefined ? "" : String(stated) });
  }
  const minimum = parseQuotaCount(request.match(/(?:至少|不少于|不低于|≥|>=|at least)\s*([\d一二两三四五六七八九十]+)/iu)?.[1]) || 1;
  return { satisfied: evidence.length >= minimum && evidence.length === samples.length, verified: evidence.length, required: minimum, evidence,
    reason: `Research sample evidence: ${evidence.length}/${samples.length} distinct ${profile.sample_label} match the primary source body quotations; ${minimum} required.` };
}
