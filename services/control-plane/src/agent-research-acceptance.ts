import { createHash } from "node:crypto";
import { assessQuotedResearchSamples, verifiedSalarySources } from "./web-research-evidence.js";
import { withoutNegatedResearchScopes } from "./conversation-advice-intent.js";

export interface ResearchAcceptanceContract {
  version: 1;
  source_request: string;
  source_digest: string;
  cities: string[];
  minimum_samples: number;
}

const CITIES = ["北京", "上海", "广州", "深圳"];
const COUNTS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

/** Compile explicit requirements only; no default quotas or extra exclusions. */
export function compileResearchAcceptance(request: string): ResearchAcceptanceContract | null {
  const sourceRequest = request;
  request = withoutNegatedResearchScopes(request);
  if (!/薪酬|薪资|工资|\bsalar(?:y|ies)\b/iu.test(request)) return null;
  const count = request.match(/(?:至少|不少于|不低于|≥|>=|at least)\s*([\d一二两三四五六七八九十]+)\s*(?:条|个|(?:verified\s+)?samples?|sources?)/iu)?.[1];
  const tens = count?.match(/^([一二两三四五六七八九]?)十([一二三四五六七八九]?)$/u);
  const minimum = count ? Number(count) || COUNTS[count] || (tens ? (COUNTS[tens[1]!] || 1) * 10 + (COUNTS[tens[2]!] || 0) : 0) : 0;
  if (!minimum || minimum > 1000) return null;
  return { version: 1, source_request: sourceRequest, source_digest: createHash("sha256").update(sourceRequest).digest("hex"),
    cities: CITIES.filter(city => request.includes(city)), minimum_samples: minimum };
}

export function scopedResearchRequest(contract: ResearchAcceptanceContract, objective: string): string {
  const cities = contract.cities.filter(city => objective.includes(city));
  const scope = cities.length ? cities : contract.cities;
  return `${contract.source_request}\nCurrent research scope: ${scope.join("、") || "requested sources"}.\n本节点核验范围：${scope.join("、")}；招聘岗位薪酬样本至少${contract.minimum_samples}条。`;
}

export function assessResearchAcceptance(contract: ResearchAcceptanceContract, objective: string, reply: string,
  receipts: Array<{ tool_name: string; is_error: boolean; content: Record<string, unknown> }>) {
  const selected = contract.cities.filter(city => objective.includes(city));
  const cities = selected.length ? selected : contract.cities.length ? contract.cities : [""];
  const request = scopedResearchRequest(contract, objective);
  const samples = assessQuotedResearchSamples(request, reply, receipts);
  const sources = samples?.evidence ?? verifiedSalarySources(contract.source_request, reply, receipts);
  const criteria = cities.map(city => {
    const keys = sources.filter(source => !city || source.city === city).map(source => source.url);
    return { id: `salary_samples:${city || "all"}`, city, required: contract.minimum_samples,
      verified: new Set(keys).size, evidence_keys: [...new Set(keys)].sort() };
  });
  const satisfied = criteria.every(item => item.verified >= item.required) && (!samples || samples.satisfied);
  return { contract_digest: contract.source_digest, satisfied, criteria,
    issues: [...criteria.filter(item => item.verified < item.required).map(item =>
      `Research acceptance: ${item.city || "sources"} has ${item.verified}/${item.required} verified salary samples matching readable source-body quotations.`),
      ...(samples && !samples.satisfied ? [samples.reason] : [])] };
}
