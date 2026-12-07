import type { UsageSummary } from "@my-mate/shared-types/runtime-protocol";
import type { EstimatedMoneyAmount } from "@my-mate/shared-types/runtime-protocol";
import { loadPricingCatalog, type PricingCatalog, type PricingCatalogEntry } from "./catalog.js";
import { sumTokenRates } from "./decimal.js";

function findCatalogEntry(
  catalog: PricingCatalog,
  provider: string | null | undefined,
  model: string | null | undefined,
): PricingCatalogEntry | null {
  if (!provider || !model) return null;
  // 1. Exact case-sensitive (provider, model) match takes strict priority.
  const exact = catalog.entries.find((entry) => !entry.model_prefix && entry.provider === provider && entry.model === model);
  if (exact) return exact;

  // 2. Exact provider with wildcard model (e.g. local ollama/lmstudio = $0).
  const providerWildcard = catalog.entries.find((entry) => !entry.model_prefix && entry.provider === provider && entry.model === "*");
  if (providerWildcard) return providerWildcard;

  // 3. Exact model on wildcard provider "*" (handles custom connection IDs such
  // as `provider_deepseek`, `openai-compatible`, or gateway aliases while
  // keeping custom fixtures without "*" entries strictly exact-provider).
  const normalizedModel = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  const exactModelAnyProvider = catalog.entries.find((entry) =>
    !entry.model_prefix && entry.provider === "*" && (entry.model === model || entry.model === normalizedModel),
  );
  if (exactModelAnyProvider) return exactModelAnyProvider;

  // 4. Explicit prefix entries (longest prefix wins; exact provider beats "*").
  const matchesPrefix = (entry: PricingCatalogEntry, candidateModel: string): boolean => {
    if (!entry.model_prefix) return false;
    if (candidateModel === entry.model) return true;
    return candidateModel.startsWith(`${entry.model}-`)
      || candidateModel.startsWith(`${entry.model}.`)
      || candidateModel.startsWith(`${entry.model}:`);
  };
  const prefixCandidates = catalog.entries.filter((entry) =>
    (entry.provider === provider || entry.provider === "*")
    && (matchesPrefix(entry, model) || matchesPrefix(entry, normalizedModel)),
  );
  if (!prefixCandidates.length) return null;
  prefixCandidates.sort((left, right) => {
    const leftProviderRank = left.provider === provider ? 1 : 0;
    const rightProviderRank = right.provider === provider ? 1 : 0;
    return rightProviderRank - leftProviderRank || right.model.length - left.model.length;
  });
  return prefixCandidates[0] || null;
}

export function estimateUsageCost(
  usage: UsageSummary,
  provider: string | null | undefined,
  model: string | null | undefined,
  catalog: PricingCatalog = loadPricingCatalog(),
): EstimatedMoneyAmount | null {
  const entry = findCatalogEntry(catalog, provider, model);
  if (!entry || usage.input_tokens === null || usage.output_tokens === null) return null;
  const cacheReadRate = entry.cache_read_per_million_tokens;
  const cacheWriteRate = entry.cache_write_per_million_tokens;
  // Cache-write pricing is a surcharge (> 1x input), so missing cache-write
  // telemetry must fail closed to avoid understating cost. Cache-read pricing
  // is a discount (< 1x input): when a provider omits cache_read_tokens (null),
  // conservatively bill all input tokens at the uncached input rate.
  if (cacheWriteRate && usage.cache_write_tokens === null) return null;
  const cacheRead = cacheReadRate && typeof usage.cache_read_tokens === "number" && usage.cache_read_tokens > 0
    ? usage.cache_read_tokens
    : 0;
  const cacheWrite = cacheWriteRate ? usage.cache_write_tokens || 0 : 0;
  const uncachedInput = usage.input_tokens - cacheRead - cacheWrite;
  if (uncachedInput < 0) return null;
  const rates = [
    { tokens: uncachedInput, ratePerMillion: entry.input_per_million_tokens },
    { tokens: usage.output_tokens, ratePerMillion: entry.output_per_million_tokens },
  ];
  if (cacheReadRate && cacheRead > 0) rates.push({ tokens: cacheRead, ratePerMillion: cacheReadRate });
  if (cacheWriteRate) rates.push({ tokens: cacheWrite, ratePerMillion: cacheWriteRate });
  return {
    currency: entry.currency,
    amount_decimal: sumTokenRates(rates),
    catalog_id: catalog.catalog_id,
    catalog_version: catalog.catalog_version,
  };
}

export function enrichUsageWithEstimatedCost(
  usage: UsageSummary | null | undefined,
  provider: string | null | undefined,
  model: string | null | undefined,
  catalog?: PricingCatalog,
): UsageSummary | null {
  if (!usage) return null;
  if (usage.estimated_cost) return usage;
  return {
    ...usage,
    provider_reported_cost: usage.provider_reported_cost,
    estimated_cost: estimateUsageCost(usage, provider, model, catalog),
  };
}
