import type { ConversationActionRecord } from "./types.js";
import { isPlainObject } from "./utils.js";
import { isWebSearchLandingPage, unavailableWebPage } from "./web-page-status.js";

export interface ResearchRequirement {
  id: string;
  scope: string;
  metric: string;
  period: string;
  required: boolean;
  unit?: string;
  basis?: string;
  source_label?: string;
}

export interface ResearchFinding extends ResearchRequirement {
  status: "verified" | "not_found" | "source_unavailable" | "pending";
  reason?: string;
  value?: string;
  observed_at?: string;
  observed_basis?: string;
  quote?: string;
  source_url?: string;
  action_id?: string;
}

const idPattern = /^[a-z][a-z0-9_-]{0,79}$/u;

function inlineText(value: unknown, limit: number): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= limit && !/[\r\n\p{Cc}]/u.test(value);
}

function sourceUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function researchRequirements(contract?: Record<string, unknown>): ResearchRequirement[] {
  const raw = contract?.research_requirements;
  if (raw === undefined) return [];
  const ids = new Set<string>();
  if (!Array.isArray(raw) || !raw.length || raw.length > 40) throw new Error("research_requirements must contain 1–40 items per research node.");
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.id !== "string" || !idPattern.test(item.id) || ids.has(item.id)
      || !inlineText(item.scope, 160) || !inlineText(item.metric, 160) || !inlineText(item.period, 80)
      || typeof item.required !== "boolean" || (item.unit !== undefined && !inlineText(item.unit, 40))
      || (item.basis !== undefined && !inlineText(item.basis, 160)) || (item.source_label !== undefined && !inlineText(item.source_label, 160))) {
      throw new Error("Each research requirement needs a unique lowercase id, scope, metric, period, and required boolean. Use short, single-line labels for unit, basis and source_label.");
    }
    ids.add(item.id);
  }
  return (raw as ResearchRequirement[]).map(({ id, scope, metric, period, required, unit, basis, source_label }) => ({ id, scope, metric, period, required,
    ...(unit ? { unit } : {}), ...(basis ? { basis } : {}), ...(source_label ? { source_label } : {}) }));
}

export function researchSourceIndexes(contract?: Record<string, unknown>): string[] {
  const raw = contract?.research_source_indexes;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 8 || raw.some(url => !sourceUrl(url))) throw new Error("research_source_indexes accepts up to eight HTTP(S) publication index URLs without credentials.");
  return [...new Set(raw.map(url => sourceUrl(url)!))];
}

export function validateResearchDefinition(nodes: { node_id: string; kind: string; output_contract?: Record<string, unknown> }[]): void {
  const ids = new Set<string>();
  for (const node of nodes) {
    const requirements = researchRequirements(node.output_contract);
    researchSourceIndexes(node.output_contract);
    if (requirements.length && node.kind !== "agent_task") throw new Error(`Node ${node.node_id} must be an agent_task to collect research findings.`);
    for (const requirement of requirements) {
      if (ids.has(requirement.id)) throw new Error(`Research requirement ${requirement.id} is declared by more than one node.`);
      ids.add(requirement.id);
    }
  }
}

const normalizeText = (text: string) => text.normalize("NFKC").replace(/\s+/gu, " ").trim();
const readTools = new Set(["web_fetch", "browser_snapshot", "browser_navigate"]);
export function isResearchReadTool(tool: string): boolean { return readTools.has(tool); }
export const publicationLinkLabel = /公报|统计|报告|目录|发布|公告|statistic|publication|bulletin|report|data series|archive|index/iu;

function normalizeNumericToken(token: string): string {
  return token.replace("−", "-");
}

function extractNumericTokens(text: string): string[] {
  return [...text.matchAll(/[-+−]?\d+(?:[.,]\d+)*/gu)].map((match) => normalizeNumericToken(match[0]));
}

function containsValue(quote: string, value: string): boolean {
  if (/^[-+]?\d[\d.,]*$/u.test(value)) {
    // Numeric boundaries prevent a substring (12 in 112 or 12.5) becoming evidence.
    // Values must be copied verbatim: 16500 does not match a published 16,500.
    const target = normalizeNumericToken(value);
    return extractNumericTokens(quote).some((token) => token === target);
  }
  if (quote.includes(value)) return true;
  // Grouped/multi-category findings (e.g. 4 age brackets or male/female + sex ratio
  // in one checklist item) summarize multiple exact figures from a single verbatim
  // quote. Verify every numeric figure in the summary appears verbatim in quote so
  // zero hallucinated numbers can pass.
  const stripped = value.replace(
    /[（(][^）)]*(?:女\s*=\s*100|女性为\s*100|普查|口径|公报|常住人口|标准时点)[^）)]*[）)]/gu,
    " ",
  );
  const valueNumbers = extractNumericTokens(stripped);
  if (valueNumbers.length < 2) return false;
  const quoteNumbers = new Set(extractNumericTokens(quote));
  return valueNumbers.every((token) => quoteNumbers.has(token));
}

function matchesQuoteInBody(bodyNorm: string, quote: string): boolean {
  if (bodyNorm.includes(quote)) return true;
  if (!/(?:\.\.\.|…)/u.test(quote)) return false;
  const segments = quote.split(/\s*(?:\.\.\.|…)\s*/u).map((segment) => segment.trim()).filter(Boolean);
  if (segments.length < 2 || segments.length > 6 || segments.some((segment) => segment.length < 8)) return false;
  let cursor = 0;
  for (const segment of segments) {
    const index = bodyNorm.indexOf(segment, cursor);
    if (index < 0) return false;
    cursor = index + segment.length;
  }
  return true;
}

function compactCjkDateSpaces(text: string): string {
  // Chinese PDF text extraction frequently inserts spaces between digits and
  // date characters ("2025 年 11 月 1 日零时"). Collapse only those spaces.
  return text
    .replace(/(?<=\d)\s+(?=[年月日])/gu, "")
    .replace(/(?<=[年月日])\s+(?=[\d零末底全])/gu, "");
}

function sourcePeriod(title: string, source: string, quote: string, observed: string): string | null {
  if (source.includes(observed)) return observed;
  const compactSource = compactCjkDateSpaces(source);
  const compactObserved = compactCjkDateSpaces(observed);
  if (compactSource.includes(compactObserved)) return observed;
  const compactTitle = compactCjkDateSpaces(normalizeText(title));
  const compactQuote = compactCjkDateSpaces(quote);
  // A full-year estimate may put the year in the heading and the period
  // qualifier on the same line as the value. Keep only the published year.
  const year = /^(\d{4})\s*年\s*全年$/u.exec(compactObserved)?.[1];
  if (year && compactQuote.includes("全年")) {
    const years = new Set([...compactTitle.matchAll(/(?:^|[^\d])(\d{4})年/gu)].map((match) => match[1]));
    if (years.size === 1 && years.has(year)) return `${year}年`;
  }
  // Year-end figures (e.g. "2025年末" / "2025年底") frequently state the year in
  // the bulletin title/sentence and "年末"/"年底" adjacent to the figure.
  const yearEnd = /^(\d{4})\s*年\s*(末|底)$/u.exec(compactObserved);
  if (yearEnd) {
    const [, endYear, suffix] = yearEnd;
    if (compactQuote.includes(`年${suffix}`) || compactQuote.includes("年末") || compactQuote.includes("年底")) {
      const titleYears = new Set([...compactTitle.matchAll(/(?:^|[^\d])(\d{4})年/gu)].map((match) => match[1]));
      if (compactQuote.includes(`${endYear}年`) || (titleYears.size === 1 && titleYears.has(endYear))) {
        return `${endYear}年${suffix}`;
      }
    }
  }
  // Equivalent calendar date formats (ISO YYYY-MM-DD <-> Chinese YYYY年M月D日).
  const isoDate = /^(\d{4})-(\d{1,2})-(\d{1,2})$/u.exec(compactObserved);
  if (isoDate) {
    const y = isoDate[1]!, m = Number(isoDate[2]!), d = Number(isoDate[3]!);
    const mm = String(m).padStart(2, "0"), dd = String(d).padStart(2, "0");
    if ([`${y}年${m}月${d}日`, `${y}年${mm}月${dd}日`, `${y}.${m}.${d}`, `${y}.${mm}.${dd}`, `${y}/${m}/${d}`, `${y}/${mm}/${dd}`].some((v) => compactSource.includes(v))) {
      return observed;
    }
  }
  const zhDate = /^(\d{4})年(\d{1,2})月(\d{1,2})日(?:零时)?$/u.exec(compactObserved);
  if (zhDate) {
    const y = zhDate[1]!, m = Number(zhDate[2]!), d = Number(zhDate[3]!);
    const mm = String(m).padStart(2, "0"), dd = String(d).padStart(2, "0");
    if ([`${y}年${m}月${d}日`, `${y}年${mm}月${dd}日`, `${y}-${mm}-${dd}`, `${y}.${m}.${d}`, `${y}/${m}/${d}`].some((v) => compactSource.includes(v))) {
      return observed;
    }
  }
  // China's 7th National Population Census has a fixed statutory reference date (2020-11-01 00:00).
  if (/^(?:2020(?:年(?:11月1日(?:零时)?)?|-11-01))$/u.test(compactObserved) && compactSource.includes("第七次全国人口普查")) {
    return observed;
  }
  return null;
}

function unitMatchesReceipt(unit: string, quote: string, value: string, source: string): boolean {
  if (!unit || quote.includes(unit)) return true;
  // Exact headcount tables (e.g. census tables in 人 / Population) satisfy a
  // checklist that defaulted to 万人 when the submitted value explicitly declares 人.
  if (unit === "万人" && (quote.includes("人") || /population|人口/iu.test(source)) && /(?:人|population)/iu.test(value)) {
    return true;
  }
  return false;
}

export function assessResearchFindings(requirements: ResearchRequirement[], submissions: unknown,
  actions: ConversationActionRecord[], previous: ResearchFinding[] = []): { findings: ResearchFinding[]; issues: string[] } {
  const receipts = new Map(actions.flatMap(action => {
    const result = action.result;
    if (action.status !== "succeeded" || !readTools.has(action.tool_name) || !result || result.ok === false) return [];
    const body = [result.content, result.text, result.snapshot, result.page_text, result.find_excerpt].filter(item => typeof item === "string").join("\n");
    const url = sourceUrl(result.url ?? action.arguments.url);
    const title = typeof result.title === "string" ? result.title : "";
    if (!url || isWebSearchLandingPage(url) || !body.trim() || unavailableWebPage(title, body)) return [];
    return [[action.action_id, { body, url, title }] as const];
  }));
  const outage = actions.filter(action => action.status === "failed" && (readTools.has(action.tool_name) || action.tool_name === "web_search")
    && /^(?:web_|browser_|capability_(?:tool_timeout|circuit_open))/u.test(action.error_code || "")).at(-1);
  const rows = Array.isArray(submissions) ? submissions.filter(isPlainObject) : [];
  const requiredIds = new Set(requirements.map(item => item.id));
  const issues: string[] = [];
  if (rows.some(row => typeof row.id !== "string" || !requiredIds.has(row.id))) issues.push("Submit research findings only for the approved IDs assigned to this node.");
  const findings = requirements.map((requirement): ResearchFinding => {
    const matching = rows.filter(row => row.id === requirement.id);
    const saved = previous.find(row => row.id === requirement.id && row.status === "verified" && receipts.has(row.action_id || ""));
    const row = matching[0];
    if (matching.length > 1) issues.push(`${requirement.id}: submit exactly one finding per ID.`);
    if (!row && saved) return { ...saved, ...requirement };
    const reasonText = typeof row?.reason === "string" ? normalizeText(row.reason) : "";
    const gapReason = reasonText.length > 320 ? `${reasonText.slice(0, 319).trimEnd()}…` : reasonText;
    if (row && (row.status === "not_found" && receipts.size > 0 || row.status === "source_unavailable" && outage) && inlineText(gapReason, 320)) {
      if (saved) return { ...saved, ...requirement };
      if (requirement.required) issues.push(`${requirement.id}: required evidence ${row.status.replace("_", " ")} (${gapReason}).`);
      return { ...requirement, status: row.status as "not_found" | "source_unavailable", reason: gapReason,
        ...(row.status === "source_unavailable" && outage ? { action_id: outage.action_id } : {}) };
    }
    let failureReason: string | null = null;
    if (row?.status === "verified") {
      if (!inlineText(row.value, 320)) {
        failureReason = "value must be a single-line string within 320 characters.";
      } else if (typeof row.action_id !== "string" || !receipts.has(row.action_id)) {
        failureReason = `action_id "${String(row.action_id || "")}" is not a readable source receipt (search snippets, failed fetches, and challenge pages do not count).`;
      } else if (typeof row.quote !== "string" || row.quote.length > 800 || normalizeText(row.quote).length < 8) {
        failureReason = "quote must be 8–800 characters copied verbatim from the cited source receipt.";
      } else if (!inlineText(row.observed_at, 80) || !/\d/u.test(row.observed_at)) {
        failureReason = "observed_at must be a single-line published date/period containing digits.";
      } else {
        const receipt = receipts.get(row.action_id)!;
        const quote = normalizeText(row.quote);
        const rawValue = normalizeText(row.value);
        const unit = requirement.unit ? normalizeText(requirement.unit) : "";
        const number = unit && rawValue.endsWith(unit) ? rawValue.slice(0, -unit.length).trimEnd() : "";
        const value = /^[-+]?\d[\d.,]*$/u.test(number) ? number : rawValue;
        const bodyNorm = normalizeText(receipt.body);
        const source = normalizeText(`${receipt.title} ${receipt.body}`);
        const observed = sourcePeriod(receipt.title, source, quote, normalizeText(row.observed_at));
        const approvedPeriod = normalizeText(requirement.period);
        if (!matchesQuoteInBody(bodyNorm, quote)) {
          failureReason = `quote was not found verbatim in receipt ${row.action_id}. Copy an exact excerpt from that receipt without rewording.`;
        } else if (!containsValue(quote, value)) {
          failureReason = "value did not match the exact numbers/text in quote. Ensure every number in value appears verbatim in quote.";
        } else if (!observed || (approvedPeriod.toLowerCase() !== "latest" && !observed.includes(approvedPeriod))) {
          failureReason = `observed_at "${row.observed_at}" did not match any published date/period in receipt ${row.action_id}. Copy the exact date/year from that source.`;
        } else if (!unitMatchesReceipt(unit, quote, value, source)) {
          failureReason = `quote does not contain the declared unit "${unit}".`;
        } else if (requirement.basis && !source.includes(normalizeText(requirement.basis))) {
          failureReason = `source receipt does not mention the required basis "${requirement.basis}".`;
        } else if (requirement.source_label && !quote.includes(normalizeText(requirement.source_label))) {
          failureReason = `quote does not contain the required source_label "${requirement.source_label}".`;
        } else {
          const reportedBasis = inlineText(row.observed_basis, 160) ? normalizeText(row.observed_basis) : "";
          const observedBasis = reportedBasis && source.includes(reportedBasis) ? reportedBasis : undefined;
          return { ...requirement, ...(observedBasis ? { observed_basis: observedBasis } : {}), status: "verified", value, observed_at: observed, quote, source_url: receipt.url, action_id: row.action_id };
        }
      }
    }
    const reason = failureReason || (row ? "The submitted value, date or gap did not match a source receipt." : "No finding was submitted.");
    issues.push(`${requirement.id}: ${reason} Submit an exact excerpt or an evidence-backed gap.`);
    return saved ? { ...saved, ...requirement } : { ...requirement, status: "pending", reason };
  });
  return { findings, issues };
}

export const RESEARCH_FINDINGS_OUTPUT_GUIDANCE = 'End with one JSON object containing research_findings (an array with one row per requested ID). A verified row has {"id":"…","status":"verified","value":"…","observed_at":"…","quote":"…","action_id":"…"}. Every shown field is a JSON string, including value even when it contains only digits. Copy the value and a contiguous quote including its unit directly from the successfully read source; copy the published observation period or requested document date as observed_at, and the receipt evidence_action_id as action_id. Honor the requested source. A gap has {"id":"…","status":"source_unavailable" or "not_found","reason":"…"}. Use source_unavailable when reading failed and not_found after checking a readable source. Do not guess values or receipt IDs.';

export function researchCollectionPrompt(requirements: ResearchRequirement[], previous: ResearchFinding[]): string {
  if (!requirements.length) return "";
  const verified = previous.filter(row => row.status === "verified").map(row => row.id);
  const remaining = requirements.filter(row => !verified.includes(row.id));
  return `\n\nApproved evidence checklist: ${JSON.stringify(remaining)}. ${verified.length ? `Reuse saved verified IDs (${verified.join(", ")}); submit rows only for the remaining items. ` : ""}Batch independent searches and open known publication links together. On a blocked source, use untried publication candidates on reachable publishers. If using an attributed republication is allowed, cite the page actually read and identify it as a republication. ${RESEARCH_FINDINGS_OUTPUT_GUIDANCE} Include other required output fields alongside research_findings. For a grouped measure, use a contiguous source excerpt with labels and values. When the checklist has no unit, include the adjacent unit verbatim when present. Use observed_basis for an exact published description of the basis. Search results are discovery only.`;
}

/** Produce the handoff from accepted rows, discarding unbound claims in model prose. */
export function researchResultSummary(findings: ResearchFinding[]): string {
  return findings.map(row => {
    const basis = row.basis || row.observed_basis;
    return row.status === "verified"
      ? `${row.scope} / ${row.metric}: ${row.value}${row.unit ? ` ${row.unit}` : ""} (${row.observed_at}${basis ? `, ${basis}` : ""}) — ${row.source_url}`
      : `${row.scope} / ${row.metric}: ${row.status === "source_unavailable" ? "source unavailable" : "not verified"} (${row.period})`;
  }).join("\n");
}

export function isSamePublisherLink(source: URL, target: URL): boolean {
  return source.origin === target.origin || source.protocol === "http:" && target.protocol === "https:" &&
    source.hostname === target.hostname && !source.port && !target.port;
}

export function publicationLinkPriority(label: string): number {
  return publicationLinkLabel.test(label)
    ? /(?:19|20)\d{2}|\b\d{1,2}[./-]\d{1,2}\b/u.test(label) ? 3 : 1
    : 0;
}

export function researchArchiveLookup(target: unknown, actions: ConversationActionRecord[]): string | null {
  const url = sourceUrl(target);
  if (!url) return null;
  const origin = new URL(url);
  // Only exact public links already published in a search or a source page.
  // Query-bearing links may contain tokens and stay with their publisher.
  if (origin.search || origin.hash || origin.pathname === "/" || /(^|\.)archive\.org$/u.test(origin.hostname)) return null;
  const published = actions.some(action => {
    if (action.status !== "succeeded") return false;
    const lists = action.tool_name === "web_search" ? [action.result?.results]
      : readTools.has(action.tool_name) ? [action.result?.publication_links, action.result?.links] : [];
    return lists.some(list => Array.isArray(list) && list.some(entry => isPlainObject(entry) && sourceUrl(entry.url) === url));
  });
  if (!published) return null;
  const lookup = new URL("https://archive.org/wayback/available");
  lookup.searchParams.set("url", url);
  return actions.some(action => action.arguments.url === lookup.href) ? null : lookup.href;
}

export function researchFallbackIndexes(contract: Record<string, unknown>, actions: ConversationActionRecord[], search: Record<string, unknown> = {}, unavailableOrigin: (hostname: string, url: string) => boolean = () => false): string[] {
  const attempted = new Set(actions.filter(action => readTools.has(action.tool_name)).flatMap(action => [sourceUrl(action.arguments.url), sourceUrl(action.result?.url)]));
  const sources = new Map<string, number>();
  for (const url of researchSourceIndexes(contract)) sources.set(url, 100);
  const terms = [...new Set(researchRequirements(contract).flatMap(row => [row.metric, row.scope]).map(term => normalizeText(term).toLowerCase()))];
  const scoreLink = (label: string) => {
    const text = normalizeText(label).toLowerCase();
    return terms.filter(term => text.includes(term)).length * 4 + publicationLinkPriority(text);
  };
  const addCandidate = (url: string, score: number) => { if (score > (sources.get(url) || 0)) sources.set(url, score); };
  for (const action of actions) {
    if (action.status === "succeeded" && action.tool_name === "web_search" && Array.isArray(action.result?.results)) {
      for (const entry of action.result.results) {
        if (!isPlainObject(entry) || typeof entry.title !== "string") continue;
        const url = sourceUrl(entry.url);
        if (url) addCandidate(url, scoreLink(entry.title));
      }
    }
    const url = sourceUrl(action.result?.url ?? action.arguments.url);
    if (action.status !== "succeeded" || !readTools.has(action.tool_name) || !url) continue;
    const links = [action.result?.links, action.result?.publication_links].flatMap(list => Array.isArray(list) ? list : []);
    for (const link of links) {
      if (!isPlainObject(link) || typeof link.text !== "string") continue;
      const candidate = sourceUrl(link.url);
      if (!candidate || !isSamePublisherLink(new URL(url), new URL(candidate))) continue;
      addCandidate(candidate, scoreLink(link.text));
    }
  }
  const domains = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").map(item => item.toLowerCase().replace(/^\*\./u, "")) : [];
  const allowed = domains(search.allowed_domains);
  const blocked = domains(search.blocked_domains);
  return [...sources].filter(([url]) => {
    const host = new URL(url).hostname;
    const matches = (domain: string) => host === domain || host.endsWith(`.${domain}`);
    return !attempted.has(url) && !isWebSearchLandingPage(url) && !unavailableOrigin(host, url) && (!allowed.length || allowed.some(matches)) && !blocked.some(matches);
  }).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([url]) => url);
}

function markdownField(value: string): string {
  return value.replace(/[\\`*_{}[\]<>|]/gu, "\\$&");
}

const tableMarker = "{{research_evidence}}";
const claimPattern = /\{\{research(:([a-z0-9_-]+)|-difference:([a-z0-9_-]+):([a-z0-9_-]+))\}\}/gu;
const decimalPattern = /^[-+]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u;

function decimalDifference(left: string, right: string): string {
  const parts = [left, right].map(value => value.replaceAll(",", "").split("."));
  const scale = Math.max(...parts.map(([, fraction]) => fraction?.length ?? 0));
  const [first, second] = parts.map(([integer, fraction = ""]) => BigInt(integer + fraction.padEnd(scale, "0")));
  const difference = first - second;
  const digits = (difference < 0n ? -difference : difference).toString().padStart(scale + 1, "0");
  const fraction = scale ? digits.slice(-scale).replace(/0+$/u, "") : "";
  return `${difference < 0n ? "-" : ""}${digits.slice(0, digits.length - scale)}${fraction ? "." + fraction : ""}`;
}

function scopeMatchesText(scope: string, textLower: string): boolean {
  const normalized = normalizeText(scope).toLowerCase();
  if (!normalized || normalized.length < 2) return false;
  if (textLower.includes(normalized)) return true;
  const trimmed = normalized.replace(/(?:特别行政区|自治区|市|省|县|地区)$/u, "");
  return trimmed.length >= 2 && trimmed !== normalized && textLower.includes(trimmed);
}

function findScopeAwareMetricMatch(
  literalLower: string,
  findings: ResearchFinding[],
  headingScopes: string[],
): ResearchFinding | undefined {
  const lineScopes = [...new Set(
    findings.filter((row) => scopeMatchesText(row.scope, literalLower)).map((row) => row.scope),
  )];
  const scopedPool = lineScopes.length
    ? findings.filter((row) => lineScopes.includes(row.scope))
    : headingScopes.length
      ? findings.filter((row) => headingScopes.includes(row.scope))
      : findings;
  const pickLongestMetric = (pool: ResearchFinding[]) => pool
    .filter((row) => row.metric.length > 2 && literalLower.includes(normalizeText(row.metric).toLowerCase()))
    .sort((left, right) => right.metric.length - left.metric.length)[0];
  return pickLongestMetric(scopedPool)
    || (!lineScopes.length && headingScopes.length ? pickLongestMetric(findings) : undefined);
}

export function renderResearchReport(markdown: string, findings: ResearchFinding[]): { markdown: string; issue?: string } {
  if (!findings.length) return { markdown };
  const missing = findings.filter(row => row.required && row.status !== "verified");
  if (missing.length) return { markdown, issue: `Required report evidence is unresolved: ${missing.map(row => row.id).join(", ")}.` };
  if (!markdown.includes(tableMarker)) return { markdown, issue: `Place ${tableMarker} on its own line to include the approved evidence and gaps.` };
  const byId = new Map(findings.map(row => [row.id, row]));
  const reasons: string[] = [];
  const valueText = (row: ResearchFinding) => {
    const basis = row.basis || row.observed_basis;
    return `${markdownField(row.value!)}${row.unit ? ` ${markdownField(row.unit)}` : ""} (${markdownField(row.observed_at!)}${basis ? `; ${markdownField(basis)}` : ""})`;
  };
  let numberedTable = false;
  let headingScopes: string[] = [];
  const body = markdown.split("\n").map(line => {
    if (/^\s*#{1,6}\s+/u.test(line)) {
      const headingLower = normalizeText(line).toLowerCase();
      const matchedHeadingScopes = [...new Set(
        findings.filter((row) => scopeMatchesText(row.scope, headingLower)).map((row) => row.scope),
      )];
      headingScopes = matchedHeadingScopes;
    }
    if (!line.trim().startsWith("|")) numberedTable = false;
    if (/^\s*\|\s*(?:序号|编号|项次|no\.?|#)\s*\|/iu.test(line)) numberedTable = true;
    const prose = numberedTable ? line.replace(/^\s*\|\s*\d+\s*\|/u, "|") : line;
    const literal = normalizeText(prose.replace(claimPattern, "")
      .replace(/^\s*(?:#{1,6}\s+)?(?:\d+[.)、]|\d+(?:\.\d+)+[.)、]?)\s+/u, "")
      .replace(/\]\([^)]+\)|https?:\/\/[^\s|]+|\bact_\d{8}T\d{9}Z_\d+_[a-z0-9]+\b|\b(?:tls|dns|connect)_ms\s*=\s*\d+(?:\.\d+)?/giu, "")
      .replace(/\b(?:(?:in|for|since|as of)\s+(?:19|20)\d{2}|(?:19|20)\d{2}(?:\s*年|[-/]\d{1,2}(?:[-/]\d{1,2})?))/giu, "")
      .replace(/\b\d{1,3}[-–—]\d{1,3}\s*(?:\/\s*\d{1,3}[-–—]\d{1,3}\s*)+(?:\/\s*\d{1,3}\+(?!\d|\s*%))*/gu, "")
      .replace(/\b\d{1,3}\s*[-–—]\s*\d{1,3}\s*岁(?!(?:\s*占?比|\s*人口)?\s*(?:为|占|约|[:：])?\s*\d)|\b\d{1,3}\s*岁(?:及以上|以上|以下)(?!(?:\s*占?比|\s*人口)?\s*(?:为|占|约|[:：])?\s*\d)/gu, "")
      .replace(/(?:以)?女(?:性)?\s*(?:=|为)\s*100\b/gu, "")
      .replace(/第\s*\d+\s*(?:页|次|号|批|期|版|章|节|条)|\b(?:p\.|pages?|table|figure|fig\.?|appendix|section)\s+\d+(?:\.\d+)*\b|(?:表|图|附录)\s*\d+(?:\.\d+)*/giu, "")
      .replace(/\b\d+(?:st|nd|rd|th)\s+(?:census|survey|edition|bulletin)\b/giu, "")
      .replace(/\bHTTP(?:\s+[^\d\s|，。；;]{1,8})?\s+[45]\d{2}\b|状态码\s*[45]\d{2}\b|(?:返回|收到|路径|该)\s*[45]\d{2}(?=\s*(?:\p{P}|仅|非|状态码|$))/giu, "")
      .replace(/\b\d+(?:\.\d+)?\s*[%％]\s*(?=(?:人口)?抽样|sampling\b|sample survey\b)/giu, "")
      .replace(/\b\d+(?:\s*\/\s*\d+)?\s*(?:(?:项|个)\s*(?:指标(?:单元)?|核验项|证据条目)(?!数)|(?:座|个)\s*(?:一线)?(?:城市|维度|缺口|口径|来源|公报|条目|份|阶段|步骤|节点)|(?:indicators|evidence rows|verification items|cities|gaps|items)\b)/giu, "")
      .replace(/\b\d+\s*个\s*[“「"](?:\p{Script=Han}{1,12}\s*×\s*)?指标[”」"]单元/gu, "")).toLowerCase();
    if (/\d/u.test(literal)) {
      const metric = findScopeAwareMetricMatch(literal, findings, headingScopes);
      if (metric) reasons.push(`Use a verified value reference instead of typing a number for ${metric.metric} (${metric.id}, ${metric.scope}). Check this line: ${line.trim().slice(0, 200)}`);
    }
    return line.replace(claimPattern, (_marker, _reference, firstId: string | undefined, leftId: string | undefined, second?: string) => {
      const first = firstId ?? leftId!;
      const left = byId.get(first);
      const right = second ? byId.get(second) : undefined;
      if (left?.status !== "verified" || second && right?.status !== "verified") {
        reasons.push(`Use verified finding IDs only (${[first, second].filter(Boolean).join(", ")}).`);
        return "";
      }
      if (/当前|目前|如今|\bcurrently\b|\btoday\b/iu.test(line)) reasons.push(`Use the published date for ${first} in this claim.`);
      if (!right) return valueText(left);
      if (!left.unit || !left.basis || left.metric !== right.metric || left.unit !== right.unit || left.basis !== right.basis || left.observed_at !== right.observed_at
        || !decimalPattern.test(left.value!) || !decimalPattern.test(right.value!)) {
        reasons.push(`Difference ${first} minus ${second} needs the same metric, date, unit and statistical basis, and numeric inputs.`);
        return "";
      }
      return `${decimalDifference(left.value!, right.value!)} ${markdownField(left.unit)} (${valueText(left)} − ${valueText(right)}; ${first} − ${second})`;
    });
  }).join("\n");
  if (reasons.length || /\{\{research[:-]/u.test(body)) return { markdown, issue: reasons[0] || "A research value reference is malformed." };
  if (!body.split("\n").some(line => line.trim() === tableMarker)) return { markdown, issue: `Place ${tableMarker} on its own line.` };
  const chinese = /\p{Script=Han}/u.test(markdown);
  const lines = [chinese ? "| 对象 | 指标 | 要求时点 | 证据 |" : "| Scope | Indicator | Requested period | Evidence |", "| --- | --- | --- | --- |"];
  const gapLabels = { not_found: "未找到证据", source_unavailable: "来源暂不可用", pending: "待核实" };
  for (const row of findings) {
    const archived = row.source_url && /^https?:\/\/web\.archive\.org\/web\/\d+/u.test(row.source_url);
    const sourceLabel = archived ? chinese ? "来源存档" : "Archived source" : chinese ? "来源" : "Source";
    const evidence = row.status === "verified"
      ? `${valueText(row)} · [${sourceLabel}](<${row.source_url}>)`
      : `${chinese ? gapLabels[row.status] : row.status.replace("_", " ")}${row.reason ? ` · ${markdownField(row.reason)}` : ""}`;
    lines.push(`| ${markdownField(row.scope)} | ${markdownField(row.metric)} | ${markdownField(row.period)} | ${evidence} |`);
  }
  return { markdown: body.split("\n").map(line => line.trim() === tableMarker ? lines.join("\n") : line).join("\n") };
}
