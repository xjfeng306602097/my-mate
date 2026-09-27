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

/**
 * Build the reducer input without applying one global character slice. A
 * global slice can keep the first node and silently discard every later node
 * (and can leave invalid JSON). Keep the durable user-facing summary for each
 * node, while omitting execution logs that are already available through the
 * inspection endpoint.
 */
export function aggregationNodeResultsForPrompt<T extends object>(items: readonly T[]): Array<Record<string, unknown>> {
  return items.map((item) => {
    const record = item as Record<string, unknown>;
    const summary = typeof record.summary === "string" ? record.summary : "";
    const output = record.output && typeof record.output === "object" && !Array.isArray(record.output)
      ? Object.fromEntries(Object.entries(record.output as Record<string, unknown>).filter(([key]) => key !== "verification" && key !== "evidence"))
      : record.output ?? null;
    return {
      node_id: record.node_id ?? null,
      name: record.name ?? null,
      kind: record.kind ?? null,
      role: record.role ?? null,
      objective: record.objective ?? null,
      status: record.status ?? null,
      result_status: record.result_status ?? null,
      review_verdict: record.review_verdict ?? null,
      error_code: record.error_code ?? null,
      artifacts: record.artifacts ?? [],
      verification: record.verification && typeof record.verification === "object"
        ? { status: (record.verification as Record<string, unknown>).status ?? null, reviewer_agent_run_id: (record.verification as Record<string, unknown>).reviewer_agent_run_id ?? null }
        : null,
      summary,
      output,
    };
  });
}
