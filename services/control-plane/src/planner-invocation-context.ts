import { getSessionOrchestrationDecision } from "./orchestration-policy.js";
import { recommendTemplate } from "./planner.js";
import type { PlannerInvocationOptions } from "./planner.js";
import { getConversationCapabilityToolNames } from "./conversation-tools.js";
import { getActiveWorkspaceId } from "./request-security.js";
import { getTaskExecutionRoutePreference } from "./task-execution-route.js";
import { evaluateAgentVersionReadiness, getPublishedAgentVersion, listAgentDefinitions } from "./agent-runtime-store.js";
import { isAgentAvailableForRealTask } from "./test-fixture-policy.js";
import type { PlannerValidationResult, RunPlanRecord, SessionRecord } from "./types.js";
import { isPlainObject } from "./utils.js";
import { getFallbackPlannerProvider } from "./planner.js";
import { searchProviderModels } from "./provider-model-resolution.js";

export const PROVIDER_DAG_RESPONSE_CONTRACT = "This turn requires one durable DAG Proposal. The Control Plane supplied the available Agent registry and Workflow recommendation. Reuse preloaded eligible exact model routes; search only for missing routes or additional requirements. Reuse a non-pinned Agent with model_requirement per node; only provision a task Agent when no existing role/capability profile fits. Then call dag_propose exactly once with the complete graph. Represent requested parallel Agents as sibling nodes at identical dependency depth. Do not substitute prose or multiple top-level delegate_task calls. If the requested structure cannot be preserved, call dag_propose with the best faithful draft so the Control Plane can expose the blocking validation gaps.";

function getOptionalStringField(
  value: Record<string, unknown>,
  key: string,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (!(key in value) || value[key] === undefined || value[key] === null) {
    return { ok: true, value: null };
  }
  if (typeof value[key] !== "string") {
    return { ok: false, message: `${key} must be a string when provided.` };
  }
  const trimmed = value[key].trim();
  return { ok: true, value: trimmed || null };
}

export function buildPlanOptionComparisonRationale(input: {
  primaryTemplateName: string;
  primaryValidation: PlannerValidationResult;
  primaryPlan: RunPlanRecord;
  primaryRecommendationReason: string | null;
  primaryRecommendationEvidence?: {
    coverage_score?: number;
    density_score?: number;
    registry_readiness_score?: number;
    domain_overlap_score?: number;
  } | null;
  alternativeTemplateName: string | null;
  alternativeValidation: PlannerValidationResult | null;
  alternativePlan: RunPlanRecord | null;
  alternativeRecommendationReason: string | null;
  alternativeRecommendationEvidence?: {
    coverage_score?: number;
    density_score?: number;
    registry_readiness_score?: number;
    domain_overlap_score?: number;
  } | null;
}): string | null {
  const {
    primaryTemplateName,
    primaryValidation,
    primaryPlan,
    primaryRecommendationReason,
    primaryRecommendationEvidence,
    alternativeTemplateName,
    alternativeValidation,
    alternativePlan,
    alternativeRecommendationReason,
    alternativeRecommendationEvidence,
  } = input;

  if (!alternativeTemplateName || !alternativeValidation || !alternativePlan) {
    return null;
  }

  const primaryWarnings = primaryValidation.warnings.length;
  const alternativeWarnings = alternativeValidation.warnings.length;
  const primaryNodes = Array.isArray(primaryPlan.compiled_nodes) ? primaryPlan.compiled_nodes.length : 0;
  const alternativeNodes = Array.isArray(alternativePlan.compiled_nodes) ? alternativePlan.compiled_nodes.length : 0;
  const primaryReady = Array.isArray(primaryPlan.frontier) ? primaryPlan.frontier.length : 0;
  const alternativeReady = Array.isArray(alternativePlan.frontier) ? alternativePlan.frontier.length : 0;

  const reasons: string[] = [];
  const tradeoffs: string[] = [];

  if (primaryWarnings < alternativeWarnings) {
    reasons.push(
      `${primaryTemplateName} carries ${primaryWarnings} warning(s) versus ${alternativeWarnings} on ${alternativeTemplateName}`,
    );
  } else if (primaryWarnings > alternativeWarnings) {
    tradeoffs.push(
      `${primaryTemplateName} carries ${primaryWarnings} warning(s) versus ${alternativeWarnings} on ${alternativeTemplateName}`,
    );
  }

  if (primaryReady > alternativeReady) {
    reasons.push(
      `${primaryTemplateName} exposes ${primaryReady} ready frontier node(s) versus ${alternativeReady}`,
    );
  } else if (primaryReady < alternativeReady) {
    tradeoffs.push(
      `${primaryTemplateName} exposes ${primaryReady} ready frontier node(s) versus ${alternativeReady}`,
    );
  }

  if (primaryNodes < alternativeNodes) {
    reasons.push(
      `${primaryTemplateName} uses ${alternativeNodes - primaryNodes} fewer node(s) than ${alternativeTemplateName}`,
    );
  } else if (primaryNodes > alternativeNodes) {
    tradeoffs.push(
      `${primaryTemplateName} uses ${primaryNodes - alternativeNodes} more node(s) than ${alternativeTemplateName}`,
    );
  }

  const primaryCoverage = primaryRecommendationEvidence?.coverage_score ?? null;
  const alternativeCoverage = alternativeRecommendationEvidence?.coverage_score ?? null;
  if (
    typeof primaryCoverage === "number" &&
    typeof alternativeCoverage === "number" &&
    primaryCoverage > alternativeCoverage
  ) {
    reasons.push(
      `planner coverage is stronger (${Math.round(primaryCoverage * 100)}% versus ${Math.round(alternativeCoverage * 100)}%)`,
    );
  }

  const primaryReadiness = primaryRecommendationEvidence?.registry_readiness_score ?? null;
  const alternativeReadiness = alternativeRecommendationEvidence?.registry_readiness_score ?? null;
  if (
    typeof primaryReadiness === "number" &&
    typeof alternativeReadiness === "number" &&
    primaryReadiness > alternativeReadiness
  ) {
    reasons.push(
      `registry readiness is stronger (${Math.round(primaryReadiness * 100)}% versus ${Math.round(alternativeReadiness * 100)}%)`,
    );
  }

  const primaryDomain = primaryRecommendationEvidence?.domain_overlap_score ?? null;
  const alternativeDomain = alternativeRecommendationEvidence?.domain_overlap_score ?? null;
  if (
    typeof primaryDomain === "number" &&
    typeof alternativeDomain === "number" &&
    primaryDomain > alternativeDomain
  ) {
    reasons.push(
      `domain fit is stronger (${Math.round(primaryDomain * 100)}% versus ${Math.round(alternativeDomain * 100)}%)`,
    );
  }

  const lines = [
    `${primaryTemplateName} is the current recommended route because ${reasons[0] || (primaryRecommendationReason || `it is the better fit right now`).toLowerCase()}.`,
    reasons.length > 1 ? `It also helps because ${reasons.slice(1).join("; ")}.` : null,
    tradeoffs.length > 0
      ? `${alternativeTemplateName} remains the backup route, but ${tradeoffs.join("; ")}.`
      : `${alternativeTemplateName} remains the backup route. ${alternativeRecommendationReason || "Keep it available if the main route becomes too heavy."}`,
  ].filter((item): item is string => !!item);

  return lines.join(" ");
}

function uniqueTrimmedStrings(values: unknown): string[] {
  if (!Array.isArray(values)) {
    return [];
  }
  return [
    ...new Set(
      values
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim()),
    ),
  ];
}

function getBooleanPolicyField(value: unknown, key: string): boolean | undefined {
  if (!isPlainObject(value) || !(key in value) || value[key] === undefined) {
    return undefined;
  }
  return typeof value[key] === "boolean" ? value[key] : undefined;
}

function getNumericPolicyField(value: unknown, key: string): number | undefined {
  if (!isPlainObject(value) || !(key in value) || value[key] === undefined) {
    return undefined;
  }
  const raw = value[key];
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return undefined;
  }
  return Math.max(1, Math.floor(raw));
}

export function resolvePlannerInvocationOptions(
  body: unknown,
): { ok: true; value: PlannerInvocationOptions } | { ok: false; status: number; message: string } {
  if (!isPlainObject(body)) {
    return { ok: true, value: {} };
  }

  const agentId = getOptionalStringField(body, "orchestrator_agent_id");
  if (!agentId.ok) {
    return { ok: false, status: 400, message: agentId.message };
  }
  const providerId = getOptionalStringField(body, "planner_provider_id");
  if (!providerId.ok) {
    return { ok: false, status: 400, message: providerId.message };
  }
  const model = getOptionalStringField(body, "planner_model");
  if (!model.ok) {
    return { ok: false, status: 400, message: model.message };
  }
  const providerConnection = getOptionalStringField(body, "planner_provider_connection_id");
  if (!providerConnection.ok) {
    return { ok: false, status: 400, message: providerConnection.message };
  }
  const systemPrompt = getOptionalStringField(body, "orchestrator_system_prompt");
  if (!systemPrompt.ok) {
    return { ok: false, status: 400, message: systemPrompt.message };
  }

  const workspaceId = getActiveWorkspaceId() || "default";
  const agent = agentId.value ? getPublishedAgentVersion(agentId.value, workspaceId) : null;
  if (agentId.value && !agent) {
    return {
      ok: false,
      status: 404,
      message: "Orchestrator Agent not found.",
    };
  }
  if (agent && agent.role !== "orchestrator") {
    return { ok: false, status: 409, message: "The selected Agent is not an orchestrator." };
  }
  const metadata = isPlainObject(agent?.metadata) ? agent.metadata : {};
  const planningPolicy = isPlainObject(metadata.planning_policy) ? metadata.planning_policy : {};
  const handoffPolicy = isPlainObject(metadata.handoff_policy) ? metadata.handoff_policy : {};
  const preferDomainMatch = getBooleanPolicyField(planningPolicy, "prefer_domain_match");
  const defaultMaxAgentNodes = getNumericPolicyField(planningPolicy, "max_agent_nodes");
  const requireReview = getBooleanPolicyField(handoffPolicy, "require_review");
  const preferredAgentIds = uniqueTrimmedStrings(metadata.preferred_agent_ids);

  return {
    ok: true,
    value: {
      providerId: providerId.value || (typeof metadata.planner_provider_id === "string" ? metadata.planner_provider_id : null),
      providerConnectionId: providerConnection.value || agent?.model_policy.provider_connection_id || null,
      model: model.value || agent?.model_policy.model || null,
      orchestratorAgentId: agent?.agent_id || agentId.value || null,
      orchestratorSystemPrompt: systemPrompt.value || agent?.system_prompt || null,
      preferredAgentIds,
      preferDomainMatch,
      defaultMaxAgentNodes: defaultMaxAgentNodes ?? null,
      requireReview,
    },
  };
}

export function resolveSessionPlannerInvocationOptions(session: SessionRecord): PlannerInvocationOptions {
  const metadata =
    session.metadata && typeof session.metadata === "object" && !Array.isArray(session.metadata)
      ? session.metadata
      : {};
  const agentId =
    typeof metadata.agent_id === "string" && metadata.agent_id.trim()
      ? metadata.agent_id.trim()
      : "default-agent";
  const agent = getPublishedAgentVersion(agentId, session.workspace_id || "default");
  const agentMetadata = isPlainObject(agent?.metadata) ? agent.metadata : {};
  const planningPolicy = isPlainObject(agentMetadata.planning_policy) ? agentMetadata.planning_policy : {};
  const handoffPolicy = isPlainObject(agentMetadata.handoff_policy) ? agentMetadata.handoff_policy : {};
  const preferDomainMatch = getBooleanPolicyField(planningPolicy, "prefer_domain_match");
  const defaultMaxAgentNodes = getNumericPolicyField(planningPolicy, "max_agent_nodes");
  const requireReview = getBooleanPolicyField(handoffPolicy, "require_review");
  return {
    providerId: typeof agentMetadata.planner_provider_id === "string" ? agentMetadata.planner_provider_id : null,
    providerConnectionId: agent?.model_policy.provider_connection_id || null,
    model: agent?.model_policy.model || null,
    orchestratorAgentId: agent?.agent_id || agentId,
    orchestratorSystemPrompt: agent?.system_prompt || null,
    preferredAgentIds: uniqueTrimmedStrings(agentMetadata.preferred_agent_ids),
    preferDomainMatch,
    defaultMaxAgentNodes: defaultMaxAgentNodes ?? null,
    requireReview,
  };
}

export async function buildProviderDagProposalContext(session: SessionRecord, objective: string): Promise<string> {
  const workspaceId = session.workspace_id || "default";
  const availableToolNames = getConversationCapabilityToolNames(workspaceId);
  const agents = listAgentDefinitions(workspaceId)
    .filter((definition) => definition.status === "active" && isAgentAvailableForRealTask(definition) && (definition.metadata.task_scoped !== true || definition.metadata.task_session_id === session.session_id))
    .flatMap((definition) => {
      const version = getPublishedAgentVersion(definition.agent_id, workspaceId);
      if (!version) return [];
      const readiness = evaluateAgentVersionReadiness(version, { workspaceId, availableToolNames });
      return [{
        agent_id: definition.agent_id,
        name: definition.name,
        description: definition.description,
        version: version.version,
        role: version.role,
        model_policy: {
          provider_connection_id: version.model_policy.provider_connection_id,
          model: version.model_policy.model,
          deployment_id: version.model_policy.deployment_id,
        },
        capability_tags: version.capability_policy?.capability_tags || [],
        allowed_tools: version.tool_policy.allowed_tools,
        locked_skills: version.skill_policy.locked_skills,
        assignable: readiness.state === "ready",
        readiness_issues: readiness.issues,
      }];
    });
  const selectedRoute = getTaskExecutionRoutePreference(session);
  const models = searchProviderModels({ workspaceId, requiredCapabilities: ["generation", "tool_definitions", "tool_continuation"], limit: 12 });
  const modelCatalog = { total: models.total, next_offset: models.next_offset,
    candidates: models.candidates.map(({ provider_connection_id, model, eligible, reasons, capabilities, limits }) =>
      ({ provider_connection_id, model, eligible, reasons, capabilities, limits })) };
  const crossHarness = getSessionOrchestrationDecision(session).evidence?.signals.includes("explicit_cross_harness_execution");
  const delegationRoutes = crossHarness
    ? searchProviderModels({ workspaceId, includeDesktop: true, requiredCapabilities: ["generation"], limit: 24 }).candidates
      .filter(candidate => candidate.eligible)
      .map(({ provider_connection_id, connection_name, provider, model, capabilities }) =>
        ({ provider_connection_id, connection_name, provider, model, text_only: capabilities.tool_definitions === false }))
    : [];
  const recommendation = selectedRoute.mode === "template" && selectedRoute.template_id
    ? {
        confident_match: true,
        selected_template_id: selectedRoute.template_id,
        source: "selected_task_route",
        candidates: [] as Array<Record<string, unknown>>,
      }
    : await recommendTemplate(objective, {
        ...resolveSessionPlannerInvocationOptions(session),
        // Proposal routing is latency-sensitive. The deterministic fallback
        // ranks the published registry without another model round trip.
        providerId: getFallbackPlannerProvider().id,
      }).then((result) => {
        const selected = result?.selected_template || null;
        const coverage = Number(selected?.evidence?.coverage_score || 0);
        const matchedTerms = selected?.matched_terms?.length || 0;
        const confident = !!selected && coverage >= 0.35 && (matchedTerms >= 2 || coverage >= 0.66);
        return {
          confident_match: confident,
          selected_template_id: confident ? selected?.template_id || null : null,
          source: "deterministic_registry_recommendation",
          candidates: (result?.candidates || []).slice(0, 5).map((candidate) => ({
            template_id: candidate.template_id,
            name: candidate.name,
            score: candidate.score,
            matched_terms: candidate.matched_terms,
          })),
        };
      });
  return [
    "Preloaded durable orchestration context from the Control Plane. This is authoritative registry evidence for this Proposal turn.",
    JSON.stringify({ objective, agents, model_catalog: modelCatalog, workflow_recommendation: recommendation, delegation_routes: delegationRoutes }),
    crossHarness ? "Use delegation_routes to select different execution engines, not different models from the same engine. For a text-only native engine, call agent_provision with its exact provider_connection_id and model, capabilities={tools:[],skills:[]}, then assign its returned agent_id. Provision independent text Agents in the same tool round. Use depends_on alone for a native text-only reviewer: the Control Plane injects pinned upstream results automatically. Omit context_inheritance, required_source_inclusions and reader tools for native text-only nodes. For a text-only deliverable, the Main Agent can report the results in the parent conversation." : "",
    recommendation.confident_match && recommendation.selected_template_id
      ? `Call dag_propose exactly once with template_id=${recommendation.selected_template_id} and omit nodes. If the requested model differs from the template route, use provider_model_search, then submit explicit nodes with a compatible logical Agent and model_requirement. Provision an Agent only when the required role/capabilities are missing.`
      : "Reuse eligible exact model IDs in model_catalog without rediscovering them. Call provider_model_search only for a requested route absent from this bounded catalog, an alias, or additional requirements. Never substitute another model for an exact request. Reuse a non-pinned agent_id with per-node model_requirement; only provision when the role/capabilities are missing. Call dag_propose once with the complete graph. When the user asks to report a missing workspace file and continue without it, declare each such exact relative path in the reading node's optional_workspace_inputs array. Wording in the objective alone does not enable partial delivery. Keep mandatory file paths out of that array. Do not call agent_team_list, workflow_recommend, delegate_task, or delegate_batch in this turn.",
  ].join("\n\n");
}
