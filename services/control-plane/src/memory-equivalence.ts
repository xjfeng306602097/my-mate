import { memoryContentKey } from "./memory-content-policy.js";
import type { MemoryKind, MemoryRecord } from "./types.js";

const COUNTS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

/** A closed set of style facets, not fuzzy similarity between arbitrary facts. */
function stylePreferenceKey(content: string): string | null {
  let rest = content.toLowerCase().normalize("NFKC");
  if (/不|别|仅|只在|除|如果|当.{0,12}时|项目|\b(?:not|never|except|only when|unless|project)\b/u.test(rest)) return null;
  const facets = new Map<string, string>();
  let conflict = false;
  const put = (key: string, value: string) => { if (facets.has(key) && facets.get(key) !== value) conflict = true; facets.set(key, value); };
  rest = rest.replace(/简体中文|中文|汉语|\bchinese\b/gu, () => { put("language", "zh"); return " "; })
    .replace(/英文|英语|\benglish\b/gu, () => { put("language", "en"); return " "; })
    .replace(/(?:开头|开篇|首先|先)\s*(?:先)?(?:说|给|写|提供)?(?:一句|一个)?结论|\b(?:conclusion|answer|bottom line)\s+first\b/gu, () => { put("ordering", "conclusion-first"); return " "; })
    .replace(/(?:再|然后|接着)?(?:给|提供|安排|分成|列出|写)?\s*([一二两三四五六七八九十]|\d+)\s*(?:个|条|点)?\s*(?:可执行|操作|执行|可操作|可以操作的)?(?:步骤|说明|要点)|\b(one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:actionable\s+|practical\s+)?steps?\b/gu, (_match, chinese: string, english: string) => {
      const raw = chinese || english, count = COUNTS[raw] ?? Number(raw);
      if (!Number.isInteger(count) || count < 1 || count > 20) conflict = true;
      put("steps", String(count)); return " ";
    });
  const technical = /技术|\btechnical\b/u.test(rest);
  rest = rest.replace(/我(?:更)?(?:偏好|喜欢|习惯)|我的(?:答复|回答)?习惯(?:是)?|用户(?:偏好|喜欢)|所有|技术|答复|回答|解释|讨论|默认|使用|采用|用|请|的|是|都|要|并且|而且|并|总是|始终|平时|就好|开头|再|然后|接着/gu, " ")
    .replace(/\b(?:i|user|prefer|prefers|like|likes|always|default|use|using|technical|responses?|answers?|explanations?|in|and|then|please|by)\b/gu, " ")
    .replace(/[\s\p{P}\p{S}]+/gu, "");
  // Unparsed qualifiers or extra facts prevent an automatic merge.
  if (conflict || rest || !facets.size) return null;
  return JSON.stringify([technical ? "technical" : "general", [...facets].sort(([a], [b]) => a.localeCompare(b))]);
}

export function memoryEquivalenceKey(content: string, kind: MemoryKind): string {
  const semantic = kind === "preference" ? stylePreferenceKey(content) : null;
  return semantic ? `style:${semantic}` : `text:${memoryContentKey(content)}`;
}

export function equivalentMemoryContent(left: string, right: string, kind: MemoryKind): boolean {
  return memoryEquivalenceKey(left, kind) === memoryEquivalenceKey(right, kind);
}

export function memoryDuplicateKey(record: MemoryRecord, scopeId = record.scope_id): string {
  return JSON.stringify([record.scope_kind, scopeId, record.kind, record.sensitivity,
    memoryEquivalenceKey(record.content, record.kind), [...record.tags].sort(), record.valid_from, record.valid_until, record.expires_at]);
}
