import { expectedContractArtifacts, normalizeContractSchema } from "./dag-state-contract.js";
import { isPlainObject } from "./utils.js";

const REVIEWER_PROPERTIES: Record<string, unknown> = {
  verdict: { type: "string", enum: ["accepted", "rejected"] },
  criteria: {
    type: "array",
    items: {
      type: "object",
      properties: {
        name: { type: "string" },
        passed: { type: "boolean" },
        detail: { type: "string" },
      },
      required: ["name", "passed", "detail"],
      additionalProperties: true,
    },
  },
  issues: { type: "array", items: { type: "string" } },
  required_revisions: { type: "array", items: { type: "string" } },
};

const REVIEWER_REQUIRED = ["verdict", "criteria", "issues", "required_revisions"];

/**
 * Reviewer protocol fields and node-specific output fields share one schema.
 * This prevents prompt repair, result validation, and DAG state projection
 * from using different wire contracts.
 */
export function reviewerOutputContract(declaredContract: unknown): Record<string, unknown> {
  const declaredSchema = normalizeContractSchema(declaredContract);
  if (declaredSchema?.type && declaredSchema.type !== "object") {
    throw Object.assign(new Error("Reviewer output contracts must describe a JSON object."), {
      code: "agent_reviewer_contract_invalid",
    });
  }
  const declaredProperties = isPlainObject(declaredSchema?.properties)
    ? declaredSchema.properties
    : {};
  const declaredRequired = Array.isArray(declaredSchema?.required)
    ? declaredSchema.required.filter((field): field is string => typeof field === "string" && Boolean(field.trim()))
    : [];
  const expectedArtifacts = expectedContractArtifacts(declaredContract);
  return {
    ...(declaredSchema || {}),
    type: "object",
    properties: {
      ...declaredProperties,
      ...REVIEWER_PROPERTIES,
    },
    required: [...new Set([...declaredRequired, ...REVIEWER_REQUIRED])],
    additionalProperties: declaredSchema?.additionalProperties ?? true,
    ...(expectedArtifacts.length ? { expected_artifacts: expectedArtifacts } : {}),
  };
}
