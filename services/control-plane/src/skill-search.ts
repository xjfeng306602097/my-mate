import type { SkillPackageStatus } from "./types.js";

const chineseWords = new Intl.Segmenter("zh", { granularity: "word" });
const queryStopWords = new Set("a an and are as at be by can could for from help how i in is it me of on or please that the this to use want with would you 帮我 请 我 这 那 一下 需要 可以 找 给 用 做 的 了 和 与".split(" "));

export function normalizeSkillText(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}

export function skillKeywordScore(text: string, keywords: string[]): number {
  return [...new Set(keywords.map(normalizeSkillText))].reduce((score, keyword) => {
    if (!keyword) return score;
    if (/^[\x00-\x7f]+$/u.test(keyword)) {
      const literal = keyword.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      if (!new RegExp(`(?<![a-z0-9])${literal}(?![a-z0-9])`, "u").test(text)) return score;
    } else if (!text.includes(keyword)) return score;
    return score + Math.min(24, [...keyword].length);
  }, 0);
}

export function skillSearchTerms(text: string): Set<string> {
  return new Set([...chineseWords.segment(text.slice(0, 2048))]
    .filter(({ segment, isWordLike }) => isWordLike && segment.length > 1 && !queryStopWords.has(segment))
    .map(({ segment }) => segment));
}

export function rankSkillSearch(item: SkillPackageStatus, query: string, terms: Set<string>): number {
  const id = normalizeSkillText(item.skill_id);
  const name = normalizeSkillText(item.name);
  if (query === id || query === name) return 1000;
  const vocabulary = skillSearchTerms(normalizeSkillText([id, name, item.description, item.category, ...item.activation_keywords].join(" ")));
  const overlap = [...terms].filter((term) => vocabulary.has(term)).length;
  return skillKeywordScore(query, [id, name, ...item.activation_keywords]) * 10 + overlap;
}
