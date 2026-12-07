import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../../config.js";

export interface PricingCatalogEntry {
  provider: string;
  model: string;
  currency: string;
  input_per_million_tokens: string;
  output_per_million_tokens: string;
  cache_read_per_million_tokens?: string | null;
  cache_write_per_million_tokens?: string | null;
  /** When true, `model` matches any model ID starting with `entry.model` (e.g. dated snapshots). */
  model_prefix?: boolean;
}

export interface PricingCatalog {
  catalog_id: string;
  catalog_version: string;
  entries: PricingCatalogEntry[];
}

/**
 * Built-in USD per-million-token reference pricing for widely used cloud and
 * local models. Exact `(provider, model)` matches always take precedence;
 * `provider: "*"` entries allow custom-named OpenAI-compatible connections
 * (e.g. `provider_deepseek`, `provider_quya`, gateways) to resolve pricing by
 * exact model ID without weakening fail-closed behavior for unknown models.
 */
export const BUILTIN_PRICING_ENTRIES: PricingCatalogEntry[] = [
  // DeepSeek family (includes KV prompt cache hit discount)
  { provider: "*", model: "deepseek-chat", currency: "USD", input_per_million_tokens: "0.27", output_per_million_tokens: "1.10", cache_read_per_million_tokens: "0.07" },
  { provider: "*", model: "deepseek-reasoner", currency: "USD", input_per_million_tokens: "0.55", output_per_million_tokens: "2.19", cache_read_per_million_tokens: "0.14" },
  { provider: "*", model: "deepseek-flash", currency: "USD", input_per_million_tokens: "0.14", output_per_million_tokens: "0.28", cache_read_per_million_tokens: "0.014" },
  { provider: "*", model: "deepseek-v4-pro", currency: "USD", input_per_million_tokens: "0.55", output_per_million_tokens: "2.19", cache_read_per_million_tokens: "0.14" },
  { provider: "*", model: "deepseek-v3", currency: "USD", input_per_million_tokens: "0.27", output_per_million_tokens: "1.10", cache_read_per_million_tokens: "0.07", model_prefix: true },
  { provider: "*", model: "deepseek-r1", currency: "USD", input_per_million_tokens: "0.55", output_per_million_tokens: "2.19", cache_read_per_million_tokens: "0.14", model_prefix: true },
  { provider: "*", model: "deepseek-v4", currency: "USD", input_per_million_tokens: "0.55", output_per_million_tokens: "2.19", cache_read_per_million_tokens: "0.14", model_prefix: true },

  // OpenAI / GPT family
  { provider: "*", model: "gpt-6.1-sol", currency: "USD", input_per_million_tokens: "2.50", output_per_million_tokens: "10.00", cache_read_per_million_tokens: "0.25" },
  { provider: "*", model: "gpt-5.4", currency: "USD", input_per_million_tokens: "2.50", output_per_million_tokens: "10.00", cache_read_per_million_tokens: "0.25", model_prefix: true },
  { provider: "*", model: "gpt-5-mini", currency: "USD", input_per_million_tokens: "0.25", output_per_million_tokens: "2.00", cache_read_per_million_tokens: "0.025", model_prefix: true },
  { provider: "*", model: "gpt-5-nano", currency: "USD", input_per_million_tokens: "0.05", output_per_million_tokens: "0.40", cache_read_per_million_tokens: "0.005", model_prefix: true },
  { provider: "*", model: "gpt-5", currency: "USD", input_per_million_tokens: "1.25", output_per_million_tokens: "10.00", cache_read_per_million_tokens: "0.125", model_prefix: true },
  { provider: "*", model: "gpt-4.1-nano", currency: "USD", input_per_million_tokens: "0.10", output_per_million_tokens: "0.40", cache_read_per_million_tokens: "0.025", model_prefix: true },
  { provider: "*", model: "gpt-4.1-mini", currency: "USD", input_per_million_tokens: "0.40", output_per_million_tokens: "1.60", cache_read_per_million_tokens: "0.10", model_prefix: true },
  { provider: "*", model: "gpt-4.1", currency: "USD", input_per_million_tokens: "2.00", output_per_million_tokens: "8.00", cache_read_per_million_tokens: "0.50", model_prefix: true },
  { provider: "*", model: "gpt-4o-mini", currency: "USD", input_per_million_tokens: "0.15", output_per_million_tokens: "0.60", cache_read_per_million_tokens: "0.075", model_prefix: true },
  { provider: "*", model: "gpt-4o", currency: "USD", input_per_million_tokens: "2.50", output_per_million_tokens: "10.00", cache_read_per_million_tokens: "1.25", model_prefix: true },
  { provider: "*", model: "o4-mini", currency: "USD", input_per_million_tokens: "1.10", output_per_million_tokens: "4.40", cache_read_per_million_tokens: "0.275", model_prefix: true },
  { provider: "*", model: "o3-mini", currency: "USD", input_per_million_tokens: "1.10", output_per_million_tokens: "4.40", cache_read_per_million_tokens: "0.275", model_prefix: true },
  { provider: "*", model: "o3", currency: "USD", input_per_million_tokens: "2.00", output_per_million_tokens: "8.00", cache_read_per_million_tokens: "0.50", model_prefix: true },

  // Anthropic / Claude family
  { provider: "*", model: "claude-opus-4-6", currency: "USD", input_per_million_tokens: "15.00", output_per_million_tokens: "75.00", cache_read_per_million_tokens: "1.50", model_prefix: true },
  { provider: "*", model: "claude-opus-4", currency: "USD", input_per_million_tokens: "15.00", output_per_million_tokens: "75.00", cache_read_per_million_tokens: "1.50", model_prefix: true },
  { provider: "*", model: "claude-sonnet-4-6", currency: "USD", input_per_million_tokens: "3.00", output_per_million_tokens: "15.00", cache_read_per_million_tokens: "0.30", model_prefix: true },
  { provider: "*", model: "claude-sonnet-4", currency: "USD", input_per_million_tokens: "3.00", output_per_million_tokens: "15.00", cache_read_per_million_tokens: "0.30", model_prefix: true },
  { provider: "*", model: "claude-3-7-sonnet", currency: "USD", input_per_million_tokens: "3.00", output_per_million_tokens: "15.00", cache_read_per_million_tokens: "0.30", model_prefix: true },
  { provider: "*", model: "claude-3-5-sonnet", currency: "USD", input_per_million_tokens: "3.00", output_per_million_tokens: "15.00", cache_read_per_million_tokens: "0.30", model_prefix: true },
  { provider: "*", model: "claude-3-5-haiku", currency: "USD", input_per_million_tokens: "0.80", output_per_million_tokens: "4.00", cache_read_per_million_tokens: "0.08", model_prefix: true },

  // Google / Gemini family
  { provider: "*", model: "gemini-2.5-pro", currency: "USD", input_per_million_tokens: "1.25", output_per_million_tokens: "10.00", cache_read_per_million_tokens: "0.3125", model_prefix: true },
  { provider: "*", model: "gemini-2.5-flash", currency: "USD", input_per_million_tokens: "0.15", output_per_million_tokens: "0.60", cache_read_per_million_tokens: "0.0375", model_prefix: true },
  { provider: "*", model: "gemini-2.0-flash", currency: "USD", input_per_million_tokens: "0.10", output_per_million_tokens: "0.40", cache_read_per_million_tokens: "0.025", model_prefix: true },

  // Qwen / Zhipu GLM / Kimi / MiniMax / Doubao
  { provider: "*", model: "qwen3-max", currency: "USD", input_per_million_tokens: "1.60", output_per_million_tokens: "6.40", model_prefix: true },
  { provider: "*", model: "qwen3-coder-plus", currency: "USD", input_per_million_tokens: "1.00", output_per_million_tokens: "5.00", model_prefix: true },
  { provider: "*", model: "qwen-max", currency: "USD", input_per_million_tokens: "1.60", output_per_million_tokens: "6.40", model_prefix: true },
  { provider: "*", model: "qwen-plus", currency: "USD", input_per_million_tokens: "0.40", output_per_million_tokens: "1.20", model_prefix: true },
  { provider: "*", model: "qwen-turbo", currency: "USD", input_per_million_tokens: "0.05", output_per_million_tokens: "0.20", model_prefix: true },
  { provider: "*", model: "glm-4.5", currency: "USD", input_per_million_tokens: "0.60", output_per_million_tokens: "2.20", model_prefix: true },
  { provider: "*", model: "glm-4-plus", currency: "USD", input_per_million_tokens: "0.70", output_per_million_tokens: "0.70", model_prefix: true },
  { provider: "*", model: "glm-4-flash", currency: "USD", input_per_million_tokens: "0.02", output_per_million_tokens: "0.02", model_prefix: true },
  { provider: "*", model: "kimi-k2", currency: "USD", input_per_million_tokens: "0.60", output_per_million_tokens: "2.50", model_prefix: true },
  { provider: "*", model: "moonshot-v1", currency: "USD", input_per_million_tokens: "0.80", output_per_million_tokens: "0.80", model_prefix: true },
  { provider: "*", model: "minimax-m1", currency: "USD", input_per_million_tokens: "0.40", output_per_million_tokens: "2.20", model_prefix: true },
  { provider: "*", model: "doubao-1-5-pro", currency: "USD", input_per_million_tokens: "0.11", output_per_million_tokens: "0.28", model_prefix: true },

  // Local keyless runtimes ($0.00, complete accounting)
  { provider: "ollama", model: "*", currency: "USD", input_per_million_tokens: "0", output_per_million_tokens: "0" },
  { provider: "lmstudio", model: "*", currency: "USD", input_per_million_tokens: "0", output_per_million_tokens: "0" },
  { provider: "lm-studio", model: "*", currency: "USD", input_per_million_tokens: "0", output_per_million_tokens: "0" },
  { provider: "local", model: "*", currency: "USD", input_per_million_tokens: "0", output_per_million_tokens: "0" },
];

export const DEFAULT_PRICING_CATALOG: PricingCatalog = {
  catalog_id: "my-mate-provider-pricing",
  catalog_version: "2026-12-01-builtin-v1",
  entries: BUILTIN_PRICING_ENTRIES,
};

function isDecimal(value: unknown): value is string {
  return typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value);
}

function validateEntry(entry: unknown, index: number): PricingCatalogEntry {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`Pricing catalog entry ${index} must be an object.`);
  }
  const item = entry as Record<string, unknown>;
  for (const key of ["provider", "model", "currency"] as const) {
    if (typeof item[key] !== "string" || !item[key]) {
      throw new Error(`Pricing catalog entry ${index} requires ${key}.`);
    }
  }
  for (const key of ["input_per_million_tokens", "output_per_million_tokens"] as const) {
    if (!isDecimal(item[key])) {
      throw new Error(`Pricing catalog entry ${index} has invalid ${key}.`);
    }
  }
  for (const key of ["cache_read_per_million_tokens", "cache_write_per_million_tokens"] as const) {
    if (item[key] !== undefined && item[key] !== null && !isDecimal(item[key])) {
      throw new Error(`Pricing catalog entry ${index} has invalid ${key}.`);
    }
  }
  if (item.model_prefix !== undefined && typeof item.model_prefix !== "boolean") {
    throw new Error(`Pricing catalog entry ${index} has invalid model_prefix.`);
  }
  return item as unknown as PricingCatalogEntry;
}

export function validatePricingCatalog(value: unknown): PricingCatalog {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Pricing catalog must be a JSON object.");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.catalog_id !== "string" || !record.catalog_id) {
    throw new Error("Pricing catalog requires catalog_id.");
  }
  if (typeof record.catalog_version !== "string" || !record.catalog_version) {
    throw new Error("Pricing catalog requires catalog_version.");
  }
  if (!Array.isArray(record.entries)) {
    throw new Error("Pricing catalog requires an entries array.");
  }
  const entries = record.entries.map((entry, index) => validateEntry(entry, index));
  return {
    catalog_id: record.catalog_id,
    catalog_version: record.catalog_version,
    entries,
  };
}

function mergeCatalogEntries(base: PricingCatalogEntry[], overrides: PricingCatalogEntry[]): PricingCatalogEntry[] {
  if (!overrides.length) return base;
  const overrideKeys = new Set(overrides.map((entry) => `${entry.provider}\u0000${entry.model}\u0000${Boolean(entry.model_prefix)}`));
  return [
    ...overrides,
    ...base.filter((entry) => !overrideKeys.has(`${entry.provider}\u0000${entry.model}\u0000${Boolean(entry.model_prefix)}`)),
  ];
}

let cachedUserFileCatalog: { path: string; mtimeMs: number; catalog: PricingCatalog } | null = null;

function loadOptionalDataDirCatalog(): PricingCatalog | null {
  const filePath = path.join(DATA_DIR, "pricing-catalog.json");
  try {
    const stat = fs.statSync(filePath);
    if (cachedUserFileCatalog && cachedUserFileCatalog.path === filePath && cachedUserFileCatalog.mtimeMs === stat.mtimeMs) {
      return cachedUserFileCatalog.catalog;
    }
    const parsed = validatePricingCatalog(JSON.parse(fs.readFileSync(filePath, "utf-8")));
    cachedUserFileCatalog = { path: filePath, mtimeMs: stat.mtimeMs, catalog: parsed };
    return parsed;
  } catch {
    return null;
  }
}

function parseEnvPricingOverrides(): PricingCatalogEntry[] {
  const raw = process.env.MY_MATE_PRICING_OVERRIDES_JSON?.trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)
      ? (parsed as { entries: unknown[] }).entries
      : null;
  if (!list) throw new Error("MY_MATE_PRICING_OVERRIDES_JSON must be an array of entries or an object with entries.");
  return list.map((entry, index) => validateEntry(entry, index));
}

export function loadPricingCatalog(): PricingCatalog {
  const configuredPath = process.env.MY_MATE_PRICING_CATALOG_PATH;
  if (configuredPath) {
    const absolutePath = path.resolve(configuredPath);
    return validatePricingCatalog(JSON.parse(fs.readFileSync(absolutePath, "utf-8")));
  }
  const userCatalog = loadOptionalDataDirCatalog();
  const envOverrides = parseEnvPricingOverrides();
  if (!userCatalog && !envOverrides.length) return DEFAULT_PRICING_CATALOG;
  const mergedWithUser = userCatalog
    ? mergeCatalogEntries(DEFAULT_PRICING_CATALOG.entries, userCatalog.entries)
    : DEFAULT_PRICING_CATALOG.entries;
  return {
    catalog_id: userCatalog?.catalog_id || DEFAULT_PRICING_CATALOG.catalog_id,
    catalog_version: envOverrides.length
      ? `${userCatalog?.catalog_version || DEFAULT_PRICING_CATALOG.catalog_version}+env`
      : userCatalog!.catalog_version,
    entries: mergeCatalogEntries(mergedWithUser, envOverrides),
  };
}
