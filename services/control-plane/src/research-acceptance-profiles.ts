import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ResearchAcceptanceProfile {
  id: string;
  trigger: RegExp;
  verifier: "salary" | "quote";
  sample_label: string;
  quote_fields: string[];
  scope_field: string;
  default_scope_dimension: string | null;
  scope_gap_message: string;
  aggregate_gap_message: string;
}

const here = path.dirname(fileURLToPath(import.meta.url));
let cache: { file: string; profiles: ResearchAcceptanceProfile[] } | null = null;

function str(value: unknown, field: string, id: string): string {
  if (typeof value !== "string" || !value) throw new Error(`Research acceptance profile ${id}: "${field}" must be a non-empty string.`);
  return value;
}

export function parseResearchAcceptanceProfiles(raw: unknown): ResearchAcceptanceProfile[] {
  const list = (raw as { profiles?: unknown })?.profiles;
  if (!Array.isArray(list) || !list.length) throw new Error("Research acceptance profiles: \"profiles\" must be a non-empty array.");
  const ids = new Set<string>();
  return list.map((item: Record<string, unknown>) => {
    const id = str(item?.id, "id", "?");
    if (ids.has(id)) throw new Error(`Research acceptance profile ${id} is duplicated.`);
    ids.add(id);
    if (item.verifier !== "salary" && item.verifier !== "quote") throw new Error(`Research acceptance profile ${id}: verifier must be "salary" or "quote".`);
    const fields = item.quote_fields;
    if (!Array.isArray(fields) || !fields.length || fields.some(f => typeof f !== "string" || !f)) throw new Error(`Research acceptance profile ${id}: quote_fields must be a non-empty string array.`);
    let trigger: RegExp;
    try { trigger = new RegExp(str(item.trigger, "trigger", id), "iu"); } catch (error) { throw new Error(`Research acceptance profile ${id}: invalid trigger (${(error as Error).message}).`); }
    const dimension = item.default_scope_dimension;
    if (dimension !== null && dimension !== undefined && typeof dimension !== "string") throw new Error(`Research acceptance profile ${id}: default_scope_dimension must be a string or null.`);
    return { id, trigger, verifier: item.verifier, sample_label: str(item.sample_label, "sample_label", id), quote_fields: fields as string[],
      scope_field: str(item.scope_field, "scope_field", id), default_scope_dimension: (dimension as string | null | undefined) ?? null,
      scope_gap_message: str(item.scope_gap_message, "scope_gap_message", id), aggregate_gap_message: str(item.aggregate_gap_message, "aggregate_gap_message", id) };
  });
}

const BUILT_IN_PROFILES = {
  "profiles": [
    {
      "id": "salary",
      "trigger": "薪酬|薪资|工资|\\bsalar(?:y|ies)\\b",
      "verifier": "salary",
      "sample_label": "salary samples",
      "quote_fields": [
        "raw_salary_text",
        "original_quote",
        "quote"
      ],
      "scope_field": "city",
      "default_scope_dimension": "city",
      "scope_gap_message": "Research acceptance: {scope} has {verified}/{required} verified salary samples matching readable source-body quotations.",
      "aggregate_gap_message": "Research acceptance: {scope} has {verified}/{required} verified salary samples across completed results."
    },
    {
      "id": "price",
      "trigger": "价格|报价|售价|定价|\\bprices?\\b|\\bpricing\\b",
      "verifier": "quote",
      "sample_label": "price samples",
      "quote_fields": [
        "raw_price_text",
        "original_quote",
        "quote"
      ],
      "scope_field": "scope",
      "default_scope_dimension": null,
      "scope_gap_message": "Research acceptance: {scope} has {verified}/{required} verified price samples matching readable source-body quotations.",
      "aggregate_gap_message": "Research acceptance: {scope} has {verified}/{required} verified price samples across completed results."
    },
    {
      "id": "generic",
      "trigger": "样本|来源|\\bsamples?\\b|\\bsources?\\b",
      "verifier": "quote",
      "sample_label": "samples",
      "quote_fields": [
        "original_quote",
        "quote"
      ],
      "scope_field": "scope",
      "default_scope_dimension": null,
      "scope_gap_message": "Research acceptance: {scope} has {verified}/{required} verified samples matching readable source-body quotations.",
      "aggregate_gap_message": "Research acceptance: {scope} has {verified}/{required} verified samples across completed results."
    }
  ]
};

function loadOverrides(): ResearchAcceptanceProfile[] {
  const candidates = process.env.RESEARCH_ACCEPTANCE_PROFILES_PATH
    ? [process.env.RESEARCH_ACCEPTANCE_PROFILES_PATH]
    : [path.resolve(here, "..", "config", "research-acceptance-profiles.json"), path.resolve(here, "..", "..", "config", "research-acceptance-profiles.json")];
  for (const file of candidates) {
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { continue; }
    try { return parseResearchAcceptanceProfiles(JSON.parse(text)); } catch (error) {
      console.error(`Research acceptance profiles override ignored (${file}): ${(error as Error).message}`);
      return [];
    }
  }
  return [];
}

/** Built-in profiles are embedded; a valid config file or RESEARCH_ACCEPTANCE_PROFILES_PATH overrides by id or adds profiles. Never throws. */
export function researchAcceptanceProfiles(): ResearchAcceptanceProfile[] {
  if (cache && !process.env.RESEARCH_ACCEPTANCE_PROFILES_RELOAD) return cache.profiles;
  const merged = new Map(parseResearchAcceptanceProfiles(BUILT_IN_PROFILES).map(profile => [profile.id, profile]));
  for (const profile of loadOverrides()) merged.set(profile.id, profile);
  const profiles = [...merged.values()].sort((a, b) => Number(a.id === "generic") - Number(b.id === "generic"));
  cache = { file: "", profiles };
  return profiles;
}

export function researchAcceptanceProfile(id: string): ResearchAcceptanceProfile {
  const profiles = researchAcceptanceProfiles();
  return profiles.find(profile => profile.id === id) ?? profiles.find(profile => profile.id === "generic") ?? profiles[profiles.length - 1]!;
}

export function matchResearchAcceptanceProfile(request: string): ResearchAcceptanceProfile | null {
  return researchAcceptanceProfiles().find(profile => profile.trigger.test(request)) ?? null;
}

export function formatProfileMessage(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/gu, (_, key: string) => String(values[key] ?? ""));
}
