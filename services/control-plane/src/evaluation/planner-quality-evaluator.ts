import { getPublishedAgentVersion } from "../agent-runtime-store.js";
import {
  dagDefinitionFromPlannerDraft,
  evaluateExplicitDagIntentConformance,
  normalizeDagDefinition,
} from "../orchestration-protocol.js";
import { generateDagDraft } from "../planner/index.js";
import type { DagDefinition, DagProposalAssignment, PlannerDagDraftRequest, PlannerDagDraftResponse } from "../types.js";

export interface PlannerQualityFinding {
  id: string;
  passed: boolean;
  detail: string;
}

export interface PlannerQualityEvaluation {
  draft: PlannerDagDraftResponse;
  definition: DagDefinition;
  findings: PlannerQualityFinding[];
  passed: boolean;
}

const AGENT_WORK_KINDS = new Set(["agent_task", "reviewer", "repeat_until", "review_loop", "subworkflow"]);

function assignmentsFor(draft: PlannerDagDraftResponse): DagProposalAssignment[] {
  return draft.registry_recommendations.map((item) => ({
    node_id: item.node_id,
    node_name: item.node_name,
    agent_id: item.agent_id,
    provider: null,
    model: null,
    allowed_tools: item.allowed_tools,
    allowed_skills: item.skill_ids,
    input_context: null,
    output_contract: null,
    metadata: {
      required_role: item.evidence?.required_role || null,
      capability_tags: item.evidence?.required_role ? [item.evidence.required_role] : [],
    },
  }));
}

/**
 * Exercises the configured planner using deterministic registry fixtures. It
 * evaluates structural guarantees, not natural-language model quality.
 */
export async function evaluatePlannerQuality(input: {
  request: PlannerDagDraftRequest;
  workspaceId?: string;
  mutateDefinition?: (definition: DagDefinition) => DagDefinition;
}): Promise<PlannerQualityEvaluation> {
  const workspaceId = input.workspaceId || "default";
  const draft = await generateDagDraft(input.request);
  const compiled = dagDefinitionFromPlannerDraft({
    plannerDraft: draft as unknown as Record<string, unknown>,
    assignments: assignmentsFor(draft),
    missionSpec: null,
    sourceKind: "model",
    workspaceId,
    title: "Planner quality evaluation",
    objective: input.request.intent,
  });
  const normalized = normalizeDagDefinition(compiled, { allowUnassignedAgentSelectors: true });
  const definition = input.mutateDefinition ? input.mutateDefinition(normalized) : normalized;
  const conformance = evaluateExplicitDagIntentConformance({ objective: input.request.intent, definition });
  const gaps = conformance.gaps;
  const dependencyGaps = gaps.filter((gap) => /(?:Explicit dependency|must depend on|dependency chain|explicit dependency:)/iu.test(gap));
  const parallelGaps = gaps.filter((gap) => /(?:must remain parallel|parallel sibling root)/iu.test(gap));
  const coverageGaps = gaps.filter((gap) => /(?:Expected .* nodes|Required Agent .* is missing)/iu.test(gap));
  const findings: PlannerQualityFinding[] = [
    {
      id: "planner.validation",
      passed: draft.validation.passed,
      detail: draft.validation.passed ? "Planner draft validation passed." : draft.validation.warnings.join(" "),
    },
    {
      id: "intent.conformance",
      passed: conformance.status === "passed",
      detail: conformance.status === "not_required"
        ? "No explicit contractual intent was supplied; conformance was not evaluated."
        : gaps.join(" ") || "Explicit intent conformance passed.",
    },
    {
      id: "task.coverage",
      passed: coverageGaps.length === 0,
      detail: coverageGaps.join(" ") || `executable_nodes=${conformance.actual_node_count}`,
    },
    {
      id: "dependency.topology",
      passed: dependencyGaps.length === 0,
      detail: dependencyGaps.join(" ") || "Explicit dependencies are present.",
    },
    {
      id: "parallelism",
      passed: parallelGaps.length === 0,
      detail: parallelGaps.join(" ") || "Explicit parallel work remains independent.",
    },
  ];
  for (const node of definition.nodes.filter((item) => AGENT_WORK_KINDS.has(item.kind))) {
    const selector = node.agent_selector;
    if (!selector?.agent_id) {
      findings.push({
        id: `capability:${node.node_id}`,
        passed: false,
        detail: "No Agent is assigned to this executable node.",
      });
      continue;
    }
    const version = selector.agent_id ? getPublishedAgentVersion(selector.agent_id, workspaceId) : null;
    const availableTools = new Set(version?.tool_policy.allowed_tools || []);
    const deniedTools = new Set(version?.tool_policy.denied_tools || []);
    const availableCapabilities = new Set(version?.capability_policy?.capability_tags || []);
    const requiredCapabilities = selector.capability_tags || [];
    const missingTools = node.allowed_tools.filter((tool) => !availableTools.has(tool));
    const deniedRequestedTools = node.allowed_tools.filter((tool) => deniedTools.has(tool));
    const missingCapabilities = requiredCapabilities.filter((tag) => !availableCapabilities.has(tag));
    const roleMatches = !selector.role || version?.role === selector.role;
    findings.push({
      id: `capability:${node.node_id}`,
      passed: Boolean(version && roleMatches && missingTools.length === 0 && deniedRequestedTools.length === 0 && missingCapabilities.length === 0),
      detail: version
        ? `role=${version.role}; missing_tools=${missingTools.join(",") || "none"}; denied_tools=${deniedRequestedTools.join(",") || "none"}; missing_capabilities=${missingCapabilities.join(",") || "none"}`
        : "No published Agent version is available.",
    });
  }
  return { draft, definition, findings, passed: findings.every((finding) => finding.passed) };
}
