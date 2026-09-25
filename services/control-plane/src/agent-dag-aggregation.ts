/**
 * Detect only explicit claims that the accepted Reviewer record is absent.
 * Keep this vocabulary narrow so unrelated negative facts in a summary do not
 * get associated with a later reviewer-positive statement.
 */
export function summaryContradictsAcceptedReviewer(summaryText: string): boolean {
  const text = String(summaryText || "").replace(/\s+/gu, " ").trim();
  if (!text) return false;

  return [
    /\bno\s+(?:independent\s+)?reviewer\b/iu,
    /\bwithout\s+(?:an?\s+)?(?:independent\s+)?reviewer\b/iu,
    /\b(?:an?\s+)?(?:independent\s+)?reviewer\s+(?:is|was)\s+(?:missing|absent|not\s+(?:present|recorded|available))\b/iu,
    /\breview(?:er)?[_ ]verdict\s*:\s*(?:null|none|missing)\b/iu,
    /(?:没有|不存在|未记录|缺少)(?:\s*记录)?\s*(?:独立的?\s*)?(?:reviewer|审查员|审核员|审阅者|评审员)/iu,
    /(?:reviewer|审查员|审核员|审阅者|评审员)\s*(?:缺失|不存在|未记录|没有)/iu,
    /(?:review(?:er)?[_ ]verdict)\s*[:：]\s*(?:null|none|missing|未记录)/iu,
  ].some((pattern) => pattern.test(text));
}
