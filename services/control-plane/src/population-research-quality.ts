function isPopulationStructureResearch(objective: string): boolean {
  return /人口|\b(?:population|demograph\w*)\b/iu.test(objective)
    && /结构|分布|性别|年龄|老龄|户籍|流动|人口普查|人口风险|\b(?:distribution|sex ratio|age structure|ageing|aging|migration|census|hukou)\b/iu.test(objective);
}

export function populationResearchGuidance(objective: string, canResearch: boolean): string {
  if (!isPopulationStructureResearch(objective)) return "";
  const comparison = "Keep the geography, reference date, and population definition with each comparison. Use a published breakdown of residents by registration status for non-local residents. Subtract only when the subtracted group is explicitly a subset of the same resident count. Keep unknown cells visible. Compare trends or service gaps only where the relevant periods, measures, and service supply data support the comparison.";
  const discovery = "When asked for newer age or sex data, check the official census and population-survey bulletin index (including the 1% sample survey), statistical yearbook, or dedicated gender or ageing report early in the research. A general annual economic bulletin is not a substitute. If search is unavailable, follow links from a known official index using authorized tools. Describe the specific sources checked when a value remains unverified; avoid claiming that newer data does not exist.";
  return `\n\nPopulation evidence and comparisons:\n${comparison}${canResearch ? `\n${discovery}` : ""}`;
}

export function populationDenominatorIssue(objective: string, text: string): string | null {
  if (!isPopulationStructureResearch(objective)) return null;
  // Match the numeric proxy reproduced by the population E2E. A bare
  // difference between totals, a warning, or a valid resident subset is allowed.
  for (const statement of text.normalize("NFKC").split(/[\r\n。！？；;]/u)) {
    const subtraction = /常住(?:总)?(?:人口|数)?\s*(?:[-−–—]|减(?:去)?)\s*(?:本地)?户籍(?!常住)(?:总)?(?:人口|数)?|resident\s+(?:total\s+)?population\s*(?:[-−–—]|minus)\s*(?:total\s+)?(?:registered|hukou)\s+population/iu;
    if (!subtraction.test(statement) || !/外来(?:常住)?(?:人口|规模|常住近似)|\b(?:non[- ]local|migrant)\s+(?:residents|population)\b/iu.test(statement)
      || !/\d/u.test(statement) || /不要|不能|不可|不得|不应|不宜|不等于|并非|\b(?:does not|must not|cannot|not a proxy)\b/iu.test(statement)) continue;
    return "常住总人口减户籍总人口不能估算外来常住人口。请使用同一时点、按户籍地分组的常住人口数据，或标明该指标未核实。";
  }
  return null;
}
