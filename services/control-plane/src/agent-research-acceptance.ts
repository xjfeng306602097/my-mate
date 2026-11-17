import { createHash } from "node:crypto";
import { assessQuotedResearchSamples, verifiedSalarySources } from "./web-research-evidence.js";
import { withoutNegatedResearchScopes } from "./conversation-advice-intent.js";
import { formatProfileMessage, matchResearchAcceptanceProfile, researchAcceptanceProfile } from "./research-acceptance-profiles.js";
import { declaredScopesFromRequest, extractResearchScopes, parseQuotaCount } from "./research-scope-extraction.js";

export interface ResearchAcceptanceContract {
  version: 2;
  source_request: string;
  source_digest: string;
  profile: string;
  scope_dimension: string | null;
  scopes: string[];
  minimum_samples: number;
}

/** Persisted v1 records ({ cities }) were always the salary profile over the city dimension. */
export function normalizeResearchAcceptance(raw: unknown): ResearchAcceptanceContract | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (value.version === 2) return value as unknown as ResearchAcceptanceContract;
  return { version: 2, source_request: String(value.source_request ?? ""), source_digest: String(value.source_digest ?? ""),
    profile: "salary", scope_dimension: "city", scopes: Array.isArray(value.cities) ? value.cities.map(String) : [],
    minimum_samples: Number(value.minimum_samples) || 0 };
}

/** Compile explicit requirements only; no default quotas or extra exclusions. */
export function compileResearchAcceptance(request: string, declared?: { scopes?: unknown; scope_dimension?: unknown } | null): ResearchAcceptanceContract | null {
  const sourceRequest = request;
  request = withoutNegatedResearchScopes(request);
  const profile = matchResearchAcceptanceProfile(request);
  if (!profile) return null;
  const count = request.match(/(?:至少|不少于|不低于|≥|>=|at least)\s*([\d一二两三四五六七八九十]+)\s*(?:条|个|(?:verified\s+)?samples?|sources?)/iu)?.[1];
  const minimum = parseQuotaCount(count);
  if (!minimum || minimum > 1000) return null;
  const parsed = extractResearchScopes(request);
  // Planner-declared scopes must appear verbatim in the ORIGINAL request; the contract is the union with the parsed enumeration.
  const scopes = [...new Set([...parsed.scopes, ...declaredScopesFromRequest(sourceRequest, declared?.scopes)])];
  const declaredDimension = typeof declared?.scope_dimension === "string" && /^[\w .-]{1,40}$/u.test(declared.scope_dimension.trim()) ? declared.scope_dimension.trim() : null;
  const scope_dimension = parsed.scope_dimension ?? declaredDimension;
  return { version: 2, source_request: sourceRequest, source_digest: createHash("sha256").update(sourceRequest).digest("hex"),
    profile: profile.id, scope_dimension: scopes.length ? scope_dimension ?? profile.default_scope_dimension : null, scopes, minimum_samples: minimum };
}

const selectedScopes = (contract: ResearchAcceptanceContract, objective: string) => {
  const picked = contract.scopes.filter(scope => objective.includes(scope));
  return picked.length ? picked : contract.scopes;
};

export function scopedResearchRequest(contract: ResearchAcceptanceContract, objective: string): string {
  contract = normalizeResearchAcceptance(contract)!;
  const scope = selectedScopes(contract, objective);
  return `${contract.source_request}\nCurrent research scope: ${scope.join("、") || "requested sources"}.\n本节点核验范围：${scope.join("、") || "所有请求来源"}；${researchAcceptanceProfile(contract.profile).sample_label}至少${contract.minimum_samples}条。`;
}

export function assessResearchAcceptance(contract: ResearchAcceptanceContract, objective: string, reply: string,
  receipts: Array<{ tool_name: string; is_error: boolean; content: Record<string, unknown> }>) {
  contract = normalizeResearchAcceptance(contract)!;
  const profile = researchAcceptanceProfile(contract.profile);
  const chosen = selectedScopes(contract, objective);
  const scopes = chosen.length ? chosen : [""];
  const request = scopedResearchRequest(contract, objective);
  const samples = assessQuotedResearchSamples(request, reply, receipts, new Date(), { scopes: contract.scopes, profile });
  const sources = samples?.evidence ?? verifiedSalarySources(contract.source_request, reply, receipts, new Date(), contract.scopes);
  const criteria = scopes.map(scope => {
    const keys = sources.filter(source => !scope || source.scope === scope).map(source => source.url);
    return { id: `samples:${scope || "all"}`, scope, required: contract.minimum_samples,
      verified: new Set(keys).size, evidence_keys: [...new Set(keys)].sort() };
  });
  const satisfied = criteria.every(item => item.verified >= item.required) && (!samples || samples.satisfied);
  return { contract_digest: contract.source_digest, satisfied, criteria,
    issues: [...criteria.filter(item => item.verified < item.required).map(item =>
      formatProfileMessage(profile.scope_gap_message, { scope: item.scope || "sources", verified: item.verified, required: item.required })),
      ...(samples && !samples.satisfied ? [samples.reason] : [])] };
}

/** Cross-node merge message for scopes still short of the quota after all results are combined. */
export function aggregateResearchGapMessage(contract: ResearchAcceptanceContract, scope: string, verified: number): string {
  return formatProfileMessage(researchAcceptanceProfile(contract.profile).aggregate_gap_message,
    { scope: scope || "sources", verified, required: contract.minimum_samples });
}
