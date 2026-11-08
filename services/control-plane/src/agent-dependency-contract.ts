import { isPlainObject } from "./utils.js";
import { AgentDependencyResultReadError } from "./agent-dependency-result-reader.js";

export interface AgentDependencySelection {
  node_id: string;
  field: "summary" | "typed_output";
  path?: string[];
}

export const DEPENDENCY_SELECTIONS_SCHEMA = {
  type: "array", minItems: 1, maxItems: 32, uniqueItems: true,
  items: { type: "object", properties: {
    node_id: { type: "string", minLength: 1, maxLength: 200 },
    field: { type: "string", enum: ["summary", "typed_output"] },
    path: { type: "array", minItems: 1, maxItems: 16, items: { type: "string", minLength: 1, maxLength: 200 } },
  }, required: ["node_id", "field"], additionalProperties: false },
} as const;

export const CONTEXT_INHERITANCE_SCHEMA = { oneOf: [
  { type: "object", properties: { mode: { const: "isolated" } }, required: ["mode"], additionalProperties: false },
  { type: "object", properties: { mode: { const: "selected_snapshot" }, sources: DEPENDENCY_SELECTIONS_SCHEMA },
    required: ["mode", "sources"], additionalProperties: false },
] } as const;

function invalid(message: string): never {
  throw new AgentDependencyResultReadError("agent_dependency_contract_invalid", message);
}

export function dependencySelections(value: unknown): AgentDependencySelection[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.length || value.length > 32) invalid("Dependency selections require 1 to 32 explicit sources.");
  return value.map((source) => {
    if (!isPlainObject(source) || Object.keys(source).some((key) => !["node_id", "field", "path"].includes(key)) ||
      typeof source.node_id !== "string" || !source.node_id.trim() || source.node_id.length > 200 ||
      !["summary", "typed_output"].includes(String(source.field))) invalid("Each dependency selection requires node_id and summary or typed_output field.");
    if (source.path !== undefined && (!Array.isArray(source.path) || !source.path.length || source.path.length > 16 ||
      source.path.some((key) => typeof key !== "string" || !key || key.length > 200 || ["__proto__", "prototype", "constructor"].includes(key)))) {
      invalid("Dependency selection path must contain explicit safe property names.");
    }
    return { node_id: source.node_id, field: source.field as AgentDependencySelection["field"],
      ...(source.path === undefined ? {} : { path: [...source.path] as string[] }) };
  });
}

export function inheritedDependencySelections(value: unknown): AgentDependencySelection[] {
  if (value === undefined) return [];
  if (!isPlainObject(value)) invalid("Context inheritance must declare isolated or selected_snapshot mode.");
  if (value.mode === "isolated" && Object.keys(value).every((key) => key === "mode")) return [];
  if (value.mode !== "selected_snapshot" || value.sources === undefined || Object.keys(value).some((key) => !["mode", "sources"].includes(key))) {
    invalid("Only isolated and selected_snapshot inheritance are supported; full history fork is not available for this boundary.");
  }
  return dependencySelections(value.sources);
}

export function assertDependencySelectionScope(sources: AgentDependencySelection[], dependencyIds: string[]): void {
  for (const source of sources) {
    if (!dependencyIds.includes(source.node_id)) invalid(`Source ${source.node_id} must be a direct dependency; context inheritance does not grant additional access.`);
  }
}
