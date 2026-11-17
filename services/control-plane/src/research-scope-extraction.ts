/** Generic scope enumeration and count parsing for research acceptance; no fixed scope vocabulary. */

const DIGITS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** Arabic numerals and Chinese 一..九十九 (also 十, 十一, 二十五). Returns 0 when unparseable. */
export function parseQuotaCount(text: string | undefined): number {
  if (!text) return 0;
  if (/^\d+$/u.test(text)) return Number(text);
  if (text === "十") return 10;
  const tens = text.match(/^([一二两三四五六七八九]?)十([一二三四五六七八九]?)$/u);
  if (tens) return (DIGITS[tens[1]!] || 1) * 10 + (DIGITS[tens[2]!] || 0);
  return DIGITS[text] || 0;
}

const DIMENSIONS: Array<[RegExp, string]> = [
  [/城市|城|\bcit(?:y|ies)\b/iu, "city"], [/地区|区域|\bregions?\b/iu, "region"], [/公司|企业|\bcompan(?:y|ies)\b/iu, "company"],
  [/国家|\bcountr(?:y|ies)\b/iu, "country"], [/省份|省/u, "province"], [/品牌|\bbrands?\b/iu, "brand"],
  [/平台|\bplatforms?\b/iu, "platform"], [/行业|\bindustr(?:y|ies)\b/iu, "industry"],
];

function inferDimension(request: string): string | null {
  const hint = request.match(/每(?:个|家)?([一-龥]{1,3})(?=至少|不少于|不低于|\d)|各(?:个)?([一-龥]{1,3})|\b(?:each|per|every)\s+([a-z]+)|(?:[\d一二两三四五六七八九十]+)(?:个|家)([一-龥]{1,3})/iu);
  const word = hint?.slice(1).find(Boolean);
  if (!word) return null;
  return DIMENSIONS.find(([pattern]) => pattern.test(word))?.[1] ?? null;
}

const BAD_ITEM = /至少|不少于|每|各|薪|样本|岗位|调研|研究|招聘|来源|价格|报价|数据|当前|最新|条$/u;
const CJK_ITEM = String.raw`[一-皃皅-龥A-Za-z·]{2,8}`;
const CJK_SEP = "(?:[、，,／/]|和|及|与|以及)";
const CJK_LIST = new RegExp(String.raw`(?:^|[\s，,。：:（(])([一-皃皅-龥A-Za-z·]{2,16}(?:` + CJK_SEP + CJK_ITEM + String.raw`)+)(?=的|等|当前|当下|最新|公开|招聘|岗位|职位|各|每|[，,。；;\s]|$)`, "gu");
const VERB_PREFIX = /^[一-龥]*?(?:调研|研究|对比|比较|分析|查询|收集|覆盖|针对)/u;
const TOPIC = /公开|当前|当下|最新|招聘|岗位|职位|薪|工资|价格|报价|样本/u;
const SPLIT = /[、，,／/]|以及|和|及|与/u;

function cjkScopes(request: string): string[] {
  for (const match of request.matchAll(CJK_LIST)) {
    const items = match[1]!.split(SPLIT).map((item, index) => (index ? item : item.replace(VERB_PREFIX, "")).split(TOPIC)[0]!.trim()).filter(Boolean);
    if (items.length >= 2 && items.every(item => !BAD_ITEM.test(item))) return items;
  }
  // "北京上海广州深圳": an unseparated run of 2-char names is only split when a per-scope quota marker exists.
  const run = request.match(/(?:调研|研究|对比|比较|分析|查询|收集|覆盖)([一-龥]{4,16})/u)?.[1]?.split(/当前|当下|最新|公开|招聘|岗位|职位|薪|工资|价格|报价|的|等/u)[0];
  if (run && run.length % 2 === 0 && /每(?:个)?[一-龥]{1,3}至少|各[一-龥]{1,3}|每城|\beach\b/iu.test(request)) {
    const parts = run.match(/../gu)!;
    if (parts.every(part => !BAD_ITEM.test(part)) && new Set(parts).size === parts.length) return parts;
  }
  // A single scope is only reliable when the request marks a per-scope quota ("每城至少N条", "each city").
  if (run && run.length >= 2 && run.length <= 4 && !BAD_ITEM.test(run) && /每(?:个)?[一-龥]{1,3}至少|每城|each/iu.test(request)) return [run];
  return [];
}

const LATIN = "[A-Z][\\p{L}.'-]*(?:\\s+[A-Z][\\p{L}.'-]*){0,2}";
const LATIN_LIST = new RegExp(`\\b(?:in|across|for|between|among|at|from)\\s+(${LATIN}(?:(?:\\s*,\\s*(?:(?:and|or)\\s+)?|\\s+(?:and|or)\\s+)${LATIN})+)`, "gu");

function latinScopes(request: string): string[] {
  for (const match of request.matchAll(LATIN_LIST)) {
    const items = match[1]!.split(/\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+/u).map(item => item.trim()).filter(Boolean);
    if (items.length >= 2) return items;
  }
  return [];
}

/** Keep only planner-declared scopes that appear verbatim in the original request; they can add precision, never invent. */
export function declaredScopesFromRequest(source: string, declared: unknown): string[] {
  if (!Array.isArray(declared)) return [];
  return [...new Set(declared.filter((item): item is string => typeof item === "string").map(item => item.trim())
    .filter(item => item.length >= 1 && item.length <= 80 && source.includes(item)))];
}

/** Enumerate explicit scopes from the original request. Never invents scopes: returns [] when no reliable list exists. */
export function extractResearchScopes(request: string): { scope_dimension: string | null; scopes: string[] } {
  const cjk = cjkScopes(request);
  let scopes = [...new Set(cjk.length ? cjk : latinScopes(request))];
  // One scope is accepted without a quota marker only when it carries its own dimension marker ("在杭州市", "深圳地区").
  const marked = scopes.length ? null : request.match(/(?:调研|研究|对比|比较|分析|查询|收集|覆盖|针对|在)([一-龥]{2,4}?)(?:市|地区|城市)(?!场|值|占|级)/u)?.[1];
  if (marked && !BAD_ITEM.test(marked)) return { scope_dimension: "city", scopes: [marked] };
  return { scope_dimension: scopes.length ? inferDimension(request) : null, scopes };
}
