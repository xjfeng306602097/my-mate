import path from "node:path";
import { DAG_PROPOSALS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { resolveAgentCapabilities } from "./agent-capability-resolver.js";
import { synchronizeMissionEvolution } from "./mission-evolution.js";
import { getSession } from "./session-store.js";
import { normalizeModelRequirement } from "./provider-model-resolution.js";
import { saveAgentCapabilityPlan } from "./orchestration-fact-store.js";
import { requiredTextDownloadExtension } from "./agent-task-file-contract.js";
import { requiresTaskWebEvidence, WEB_EVIDENCE_TOOLS } from "./agent-task-web-contract.js";
import { isResearchReadTool, researchRequirements } from "./research-findings.js";
import { appendConversationEvent } from "./conversation-event-store.js";
import { isUpstreamResultConsumer } from "./agent-task-execution-policy.js";
import type {
  AgentCapabilityGap,
  AgentCapabilityPlanRecord,
  AgentRequirement,
  DagProposalRecord,
  DagProposalStatus,
  MissionSpecContract,
  RouteCompareSummary,
} from "./types.js";
import { ensureDir, generateDagProposalId, nowIso, writeJsonAtomic } from "./utils.js";
import { listPrimaryDagProposals, readPrimaryDagProposal, writePrimaryDagProposal } from "./relational/workflow/legacy-primary-store.js";

function sessionDagProposalDir(sessionId: string): string {
  return path.join(DAG_PROPOSALS_DIR, sessionId);
}

function dagProposalPath(sessionId: string, proposalId: string): string {
  return path.join(sessionDagProposalDir(sessionId), `${proposalId}.json`);
}

function proposalRoutingContext(sessionId: string) {
  const session = getSession(sessionId);
  const metadata = session?.metadata || {};
  const connection = metadata.conversation_provider_connection_id;
  const model = metadata.conversation_model;
  return {
    workspaceId: session?.workspace_id || "default",
    defaultRoute: typeof connection === "string" && typeof model === "string" && connection && model
      ? { provider_connection_id: connection, model } : null,
  };
}

function assignmentModelRequirementSignature(requirement: AgentRequirement["model_requirement"] | null | undefined): string {
  if (!requirement) return "none";
  return JSON.stringify({
    mode: requirement.mode,
    model: requirement.model || null,
    provider_connection_id: requirement.provider_connection_id || null,
    minimum_context_window: requirement.minimum_context_window ?? null,
    minimum_output_tokens: requirement.minimum_output_tokens ?? null,
  });
}

function hasAssignmentRouteTargetChanged(
  assignment: DagProposalRecord["assignments"][number],
  requirement: AgentRequirement | undefined,
): boolean {
  const existingRoute = assignment.resolved_route;
  if (!existingRoute) return false;
  if (!requirement?.model_requirement) return true;
  if (assignmentModelRequirementSignature(requirement.model_requirement) !== assignmentModelRequirementSignature(existingRoute.requirement)) {
    return true;
  }
  const previousAgentId = typeof assignment.metadata?.resolved_route_agent_id === "string"
    ? assignment.metadata.resolved_route_agent_id.trim()
    : null;
  if (previousAgentId && assignment.agent_id && previousAgentId !== assignment.agent_id) {
    return true;
  }
  const previousAgentVersion = typeof assignment.metadata?.resolved_route_agent_version === "number"
    ? assignment.metadata.resolved_route_agent_version
    : null;
  const currentAgentVersion = typeof assignment.metadata?.agent_version === "number"
    ? assignment.metadata.agent_version
    : null;
  if (previousAgentVersion !== null && currentAgentVersion !== null && previousAgentVersion !== currentAgentVersion) {
    return true;
  }
  if (assignment.provider && assignment.provider !== existingRoute.provider_connection_id) {
    return true;
  }
  if (assignment.model && assignment.model !== existingRoute.model) {
    return true;
  }
  return false;
}

function assignmentsWithRoutes(
  assignments: DagProposalRecord["assignments"],
  plan: AgentCapabilityPlanRecord | null,
  rebaselineNodeIds?: ReadonlySet<string> | boolean,
): DagProposalRecord["assignments"] {
  if (!plan) return assignments;
  return assignments.map((assignment) => {
    const requirement = plan.requirements.find((item) => item.node_id === assignment.node_id);
    const rebaseline = rebaselineNodeIds === true
      || (rebaselineNodeIds instanceof Set && rebaselineNodeIds.has(assignment.node_id))
      || hasAssignmentRouteTargetChanged(assignment, requirement);
    if (!requirement?.model_requirement) {
      if (!assignment.resolved_route && !assignment.model_requirement) return assignment;
      const { resolved_route_agent_id: _a, resolved_route_agent_version: _v, ...restMeta } = assignment.metadata || {};
      return { ...assignment, model_requirement: null, resolved_route: null, metadata: restMeta };
    }
    const selected = plan.selected_bindings[requirement.requirement_id] || null;
    const nextRoute = rebaseline
      ? (selected?.resolved_route || null)
      : (assignment.resolved_route || selected?.resolved_route || null);
    const nextMeta = nextRoute && selected
      ? {
          ...(assignment.metadata || {}),
          resolved_route_agent_id: selected.agent_id,
          resolved_route_agent_version: selected.agent_version,
        }
      : (assignment.metadata || {});
    return {
      ...assignment,
      model_requirement: requirement.model_requirement,
      resolved_route: nextRoute,
      metadata: nextMeta,
    };
  });
}

function normalizeDagProposalRecord(record: DagProposalRecord): DagProposalRecord {
  const legacy = record as DagProposalRecord & { orchestrator_profile_id?: string | null };
  const { orchestrator_profile_id: _legacyOrchestratorProfileId, ...canonical } = legacy;
  return {
    ...canonical,
    orchestrator_agent_id:
      typeof record.orchestrator_agent_id === "string" && record.orchestrator_agent_id.trim()
        ? record.orchestrator_agent_id.trim()
        : typeof legacy.orchestrator_profile_id === "string" && legacy.orchestrator_profile_id.trim()
          ? legacy.orchestrator_profile_id.trim()
        : null,
    source_message_id:
      typeof record.source_message_id === "string" && record.source_message_id.trim()
        ? record.source_message_id.trim()
        : null,
    source_revision:
      typeof record.source_revision === "number" && Number.isInteger(record.source_revision)
        ? record.source_revision
        : null,
    source_option:
      record.source_option === "primary" || record.source_option === "alternative"
        ? record.source_option
        : null,
    mission_spec_contract: record.mission_spec_contract || null,
    route_compare: record.route_compare || null,
    protocol_version: 1,
    assignments: Array.isArray(record.assignments) ? record.assignments : [],
    orchestration_decision: record.orchestration_decision || null,
    dag_definition: record.dag_definition || null,
    compiled_agent_dag_id:
      typeof record.compiled_agent_dag_id === "string" && record.compiled_agent_dag_id.trim()
        ? record.compiled_agent_dag_id.trim()
        : null,
    compiled_at: typeof record.compiled_at === "string" ? record.compiled_at : null,
    warnings: Array.isArray(record.warnings) ? record.warnings : [],
    checklist: Array.isArray(record.checklist) ? record.checklist : [],
    confirmed_at: typeof record.confirmed_at === "string" ? record.confirmed_at : null,
    confirmed_by: typeof record.confirmed_by === "string" ? record.confirmed_by : null,
    rejected_at: typeof record.rejected_at === "string" ? record.rejected_at : null,
    rejected_by: typeof record.rejected_by === "string" ? record.rejected_by : null,
    superseded_at: typeof record.superseded_at === "string" ? record.superseded_at : null,
    superseded_by_proposal_id:
      typeof record.superseded_by_proposal_id === "string" && record.superseded_by_proposal_id.trim()
        ? record.superseded_by_proposal_id.trim()
        : null,
    supersedes_proposal_id:
      typeof record.supersedes_proposal_id === "string" && record.supersedes_proposal_id.trim()
        ? record.supersedes_proposal_id.trim()
        : null,
    metadata:
      record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
        ? record.metadata
        : {},
  };
}

export function buildProposalAgentRequirements(input: {
  definition: NonNullable<DagProposalRecord["dag_definition"]>;
  assignments: DagProposalRecord["assignments"];
  workspaceId?: string;
}): AgentRequirement[] {
  const assignments = new Map(input.assignments.map((assignment) => [assignment.node_id, assignment]));
  return input.definition.nodes
    .filter((node) => !!node.agent_selector)
    .map((node) => {
      const assignment = assignments.get(node.node_id);
      const modelRequirement = normalizeModelRequirement(node.model_requirement ?? assignment?.model_requirement, assignment?.model);
      const requiredTools = node.allowed_tools.filter((tool) =>
        !(node.depends_on.length > 0 && tool.toLocaleLowerCase() === "agent_dependency_result_read"));
      if (Array.isArray(node.metadata.required_workspace_inputs) && node.metadata.required_workspace_inputs.length && !requiredTools.includes("workspace_read_text")) requiredTools.push("workspace_read_text");
      const requiredDownloadExtension = requiredTextDownloadExtension(node.output_contract, [node.name, node.objective, ...(node.acceptance_criteria || []), ...(node.verification_steps || [])]);
      if (requiredDownloadExtension && !requiredTools.includes("text_file_create")) requiredTools.push("text_file_create");
      const workspaceTools = requiredTools.filter((tool) => tool.toLocaleLowerCase().startsWith("workspace_"));
      const workspaceWrite = workspaceTools.some((tool) => /write|apply|patch|delete|move|rename|run_command/iu.test(tool));
      const requestedIsolation = typeof node.metadata.isolation_requirement === "string"
        ? node.metadata.isolation_requirement
        : "auto";
      return {
        requirement_id: `${input.definition.definition_id}:${node.node_id}`,
        node_id: node.node_id,
        preferred_agent_id: node.agent_selector?.agent_id || assignment?.agent_id || null,
        preferred_agent_version: node.agent_selector?.agent_version || null,
        role: node.agent_selector?.role || null,
        capability_tags: [...new Set([
          ...(node.agent_selector?.capability_tags || []),
          typeof node.metadata.required_role === "string" ? node.metadata.required_role.trim() : "",
        ].filter(Boolean))],
        required_skills: node.allowed_skills,
        required_tools: requiredTools,
        required_tools_explicit: node.metadata.allowed_tools_explicit !== false,
        ...(modelRequirement ? { model_requirement: modelRequirement } : {}),
        model_constraints: {
          provider_connection_id: modelRequirement?.provider_connection_id || null,
          model: modelRequirement?.model || assignment?.model || null,
          minimum_context_window: Math.max(modelRequirement?.minimum_context_window || 0, typeof node.metadata.minimum_context_window === "number"
            ? node.metadata.minimum_context_window : 0) || null,
        },
        memory_policy: {},
        permission_policy: {
          workspace_read: workspaceTools.length > 0,
          workspace_write: workspaceWrite,
          autonomy_ceiling: node.autonomy_mode,
        },
        isolation_requirement:
          requestedIsolation === "local" || requestedIsolation === "docker" || requestedIsolation === "isolated"
            ? requestedIsolation
            : "auto",
        input_contract: node.input_contract,
        output_contract: node.output_contract,
      };
    });
}


function proposalFileCapabilityGaps(definition: NonNullable<DagProposalRecord["dag_definition"]>): AgentCapabilityGap[] {
  return definition.nodes
    .filter((node) => node.agent_selector)
    .flatMap((node) => {
      const extension = requiredTextDownloadExtension(node.output_contract, [node.name, node.objective, ...(node.acceptance_criteria || []), ...(node.verification_steps || [])]);
      if (!extension || node.metadata.allowed_tools_explicit === false || node.allowed_tools.includes("text_file_create")) return [];
      return [{
        gap_id: `capability_gap_file_tool_${node.node_id}`,
        requirement_id: `${definition.definition_id}:${node.node_id}`,
        kind: "tool" as const,
        value: `Node ${node.name} requires text_file_create for its downloadable .${extension} output, but its explicit tool contract does not include it.`,
        blocking: true,
        resolution_hint: "Add text_file_create to the final node's Agent and parent tool permissions, or remove the downloadable file requirement.",
      }];
    });
}

/**
 * A step that must bring back live web evidence while its own tool list
 * leaves out every web tool can never finish; say so before approval
 * (docs/146 U-23). An omitted list inherits the Agent's tools and is fine.
 */
export function proposalWebToolGaps(definition: NonNullable<DagProposalRecord["dag_definition"]>): AgentCapabilityGap[] {
  return definition.nodes
    .filter((node) => !!node.agent_selector
      && node.metadata.allowed_tools_explicit === true
      && (researchRequirements(node.output_contract).length > 0 ? !node.allowed_tools.some(isResearchReadTool) : requiresTaskWebEvidence({
        objective: [node.name, node.objective, ...(node.acceptance_criteria || [])].join("\n"),
        evidenceMode: node.metadata.evidence_mode,
        requiresLiveVerification: node.metadata.requires_live_verification === true,
        requestedTools: node.allowed_tools,
        isJoinAggregator: isUpstreamResultConsumer({ ...node, role: node.agent_selector?.role }) ||
          node.kind === "agent_task" && node.join_policy === "all" && node.depends_on.length > 0,
      }) && !node.allowed_tools.some((tool) => WEB_EVIDENCE_TOOLS.has(tool))))
    .map((node) => ({
      gap_id: `capability_gap_web_tools_${node.node_id}`,
      requirement_id: `${definition.definition_id}:${node.node_id}`,
      kind: "tool" as const,
      value: researchRequirements(node.output_contract).length
        ? `${node.name || node.node_id} declares research findings but its tool list lacks a source reader.`
        : `${node.name || node.node_id} needs web research but its tool list has no web tool.`,
      blocking: true,
      resolution_hint: "Add web_search and web_fetch to this step's Tools, or clear the list so it uses its Agent's tools.",
    }));
}

export function saveDagProposal(proposal: DagProposalRecord): DagProposalRecord {
  const normalized = normalizeDagProposalRecord(proposal);
  writePrimaryDagProposal(normalized as unknown as Record<string, unknown>);
  ensureDir(sessionDagProposalDir(normalized.session_id));
  writeJsonAtomic(dagProposalPath(normalized.session_id, normalized.proposal_id), normalized);
  const session = normalized.status === "review_ready" ? getSession(normalized.session_id) : null;
  if (session) appendConversationEvent({
    workspaceId: session.workspace_id || "default",
    sessionId: normalized.session_id,
    type: "conversation.workspace_updated",
    payload: {
      type: "conversation.workspace_updated",
      session_id: normalized.session_id,
      proposal_id: normalized.proposal_id,
      proposal_status: normalized.status,
    },
    idempotencyKey: `conversation.proposal_ready:${normalized.proposal_id}`,
  });
  return normalized;
}

export function createDagProposal(input: {
  missionId: string;
  sessionId: string;
  orchestratorAgentId: string | null;
  sourceMessageId: string | null;
  sourceRevision: number | null;
  sourceOption: "primary" | "alternative" | null;
  status?: DagProposalStatus;
  title: string;
  summary: string;
  missionSpecContract: MissionSpecContract | null;
  plannerContext: DagProposalRecord["planner_context"];
  dagDraft: Record<string, unknown>;
  routeCompare: RouteCompareSummary | null;
  assignments?: DagProposalRecord["assignments"];
  orchestrationDecision?: DagProposalRecord["orchestration_decision"];
  dagDefinition?: DagProposalRecord["dag_definition"];
  warnings?: string[];
  checklist?: string[];
  supersedesProposalId?: string | null;
  metadata?: Record<string, unknown>;
  createdAt?: string;
}): DagProposalRecord {
  const timestamp = input.createdAt || nowIso();
  let capabilityPlanId: string | null = null;
  let capabilityPlanStatus: "ready" | "partial" | "blocked" | null = null;
  let capabilityGapCount = 0;
  let resolvedPlan: AgentCapabilityPlanRecord | null = null;
  const capabilityWarnings: string[] = [];
  if (input.dagDefinition) {
    const missionRevisionId = input.missionSpecContract
      ? synchronizeMissionEvolution({
          missionSpec: input.missionSpecContract,
          sourceMessageId: input.sourceMessageId,
          createdAt: timestamp,
        }).revision.revision_id
      : `proposal:${input.dagDefinition.definition_id}`;
    const requirements = buildProposalAgentRequirements({
      definition: input.dagDefinition,
      assignments: input.assignments || [],
      workspaceId: proposalRoutingContext(input.sessionId).workspaceId,
    });
    const capabilityPlan = resolveAgentCapabilities({
      ...proposalRoutingContext(input.sessionId),
      missionId: input.missionId,
      sessionId: input.sessionId,
      missionRevisionId,
      requirements,
      additionalGaps: [...proposalWebToolGaps(input.dagDefinition), ...proposalFileCapabilityGaps(input.dagDefinition)],
      createdAt: timestamp,
    });
    resolvedPlan = capabilityPlan;
    capabilityPlanId = capabilityPlan.plan_id;
    capabilityPlanStatus = capabilityPlan.status;
    capabilityGapCount = capabilityPlan.gaps.length;
    if (capabilityPlan.status !== "ready") {
      capabilityWarnings.push(
        `${capabilityPlan.gaps.length} Agent capability gap(s) must be resolved before execution.`,
      );
    }
  }
  return saveDagProposal({
    protocol_version: 1,
    proposal_id: generateDagProposalId(),
    mission_id: input.missionId,
    session_id: input.sessionId,
    orchestrator_agent_id: input.orchestratorAgentId,
    source_message_id: input.sourceMessageId,
    source_revision: input.sourceRevision,
    source_option: input.sourceOption,
    status: input.status || "review_ready",
    title: input.title,
    summary: input.summary,
    mission_spec_contract: input.missionSpecContract,
    planner_context: input.plannerContext,
    dag_draft: input.dagDraft,
    route_compare: input.routeCompare,
    assignments: assignmentsWithRoutes(input.assignments || [], resolvedPlan),
    orchestration_decision: input.orchestrationDecision || null,
    dag_definition: input.dagDefinition || null,
    compiled_agent_dag_id: null,
    compiled_at: null,
    warnings: [...new Set([...(input.warnings || []), ...capabilityWarnings])],
    checklist: input.checklist || [],
    created_at: timestamp,
    updated_at: timestamp,
    confirmed_at: null,
    confirmed_by: null,
    rejected_at: null,
    rejected_by: null,
    superseded_at: null,
    superseded_by_proposal_id: null,
    supersedes_proposal_id: input.supersedesProposalId || null,
    metadata: {
      ...(input.metadata || {}),
      capability_plan_id: capabilityPlanId,
      capability_plan_status: capabilityPlanStatus,
      capability_gap_count: capabilityGapCount,
      capability_gaps: resolvedPlan?.gaps || [],
    },
  });
}

export function refreshDagProposalCapabilityPlan(input: {
  proposal: DagProposalRecord;
  workspaceId?: string;
  availableToolNames?: Iterable<string>;
  createdAt?: string;
  rebaseline?: boolean | ReadonlySet<string>;
}): { proposal: DagProposalRecord; plan: AgentCapabilityPlanRecord | null } {
  if (!input.proposal.dag_definition) {
    return { proposal: input.proposal, plan: null };
  }
  const timestamp = input.createdAt || nowIso();
  const missionRevisionId = input.proposal.mission_spec_contract
    ? synchronizeMissionEvolution({
        missionSpec: input.proposal.mission_spec_contract,
        sourceMessageId: input.proposal.source_message_id,
        createdAt: timestamp,
      }).revision.revision_id
    : `proposal:${input.proposal.dag_definition.definition_id}`;
  const plan = resolveAgentCapabilities({
    ...proposalRoutingContext(input.proposal.session_id),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    missionId: input.proposal.mission_id,
    sessionId: input.proposal.session_id,
    missionRevisionId,
    requirements: buildProposalAgentRequirements({
      definition: input.proposal.dag_definition,
      assignments: input.proposal.assignments,
      workspaceId: proposalRoutingContext(input.proposal.session_id).workspaceId,
    }),
    availableToolNames: input.availableToolNames,
    additionalGaps: [...proposalWebToolGaps(input.proposal.dag_definition), ...proposalFileCapabilityGaps(input.proposal.dag_definition)],
    createdAt: timestamp,
  });
  const rebaselineNodes = new Set<string>();
  for (const assignment of input.proposal.assignments) {
    const requirement = plan.requirements.find((item) => item.node_id === assignment.node_id);
    const shouldRebaseline = input.rebaseline === true
      || (input.rebaseline instanceof Set && input.rebaseline.has(assignment.node_id))
      || hasAssignmentRouteTargetChanged(assignment, requirement);
    if (shouldRebaseline) {
      rebaselineNodes.add(assignment.node_id);
      continue;
    }
    if (!assignment.resolved_route) continue;
    const nextRoute = requirement ? plan.selected_bindings[requirement.requirement_id]?.resolved_route : null;
    if (!requirement || !nextRoute || (nextRoute.provider_connection_id === assignment.resolved_route.provider_connection_id
      && nextRoute.model === assignment.resolved_route.model
      && nextRoute.model_deployment_id === assignment.resolved_route.model_deployment_id
      && nextRoute.connection_revision === assignment.resolved_route.connection_revision)) continue;
    plan.gaps.push({
      gap_id: `capability_gap_route_changed_${assignment.node_id}`,
      requirement_id: requirement.requirement_id,
      kind: "provider", value: `Node ${assignment.node_id} model route changed after proposal review.`,
      blocking: true, resolution_hint: "Revise and review the proposal before using a different Provider, model, or request configuration.",
    });
    plan.selected_bindings[requirement.requirement_id] = null;
    plan.status = Object.values(plan.selected_bindings).some(Boolean) ? "partial" : "blocked";
  }
  saveAgentCapabilityPlan(plan);
  const warningPattern = /^(?:\d+ Agent capability gap\(s\) must be resolved before execution\.|Agent capability gap:)/u;
  const warnings = input.proposal.warnings.filter((warning) => !warningPattern.test(warning));
  if (plan.status !== "ready") {
    warnings.push(`${plan.gaps.length} Agent capability gap(s) must be resolved before execution.`);
    for (const gap of plan.gaps.slice(0, 5)) {
      warnings.push(`Agent capability gap: ${gap.value} ${gap.resolution_hint}`);
    }
  }
  const proposal = updateDagProposal(input.proposal.session_id, input.proposal.proposal_id, (current) => ({
    ...current,
    assignments: assignmentsWithRoutes(current.assignments, plan, input.rebaseline === true ? true : rebaselineNodes),
    warnings: [...new Set(warnings)],
    metadata: {
      ...current.metadata,
      capability_plan_id: plan.plan_id,
      capability_plan_status: plan.status,
      capability_gap_count: plan.gaps.length,
      capability_gaps: plan.gaps,
    },
  })) || input.proposal;
  return { proposal, plan };
}

export function getDagProposal(sessionId: string, proposalId: string): DagProposalRecord | null {
  const primary = readPrimaryDagProposal<DagProposalRecord>(sessionId, proposalId);
  if (primary !== undefined) return primary ? normalizeDagProposalRecord(primary) : null;
  const storage = getJsonStorageBackend();
  const filePath = dagProposalPath(sessionId, proposalId);
  if (!storage.exists(filePath)) {
    return null;
  }
  return normalizeDagProposalRecord(storage.readJson<DagProposalRecord>(filePath));
}

export function updateDagProposal(
  sessionId: string,
  proposalId: string,
  updater: (current: DagProposalRecord) => DagProposalRecord,
): DagProposalRecord | null {
  const current = getDagProposal(sessionId, proposalId);
  if (!current) {
    return null;
  }
  const next = updater(current);
  next.updated_at = nowIso();
  return saveDagProposal(next);
}

export function isEditableDagProposal(proposal: DagProposalRecord): boolean {
  return ["draft", "review_ready"].includes(proposal.status) && !proposal.compiled_agent_dag_id;
}

export function listSessionDagProposals(sessionId: string): DagProposalRecord[] {
  const primary = listPrimaryDagProposals<DagProposalRecord>(sessionId);
  if (primary !== undefined) return primary.map(normalizeDagProposalRecord);
  const dirPath = sessionDagProposalDir(sessionId);
  const storage = getJsonStorageBackend();
  const files = storage.listJsonFiles(dirPath);

  const proposals = files.map((filePath) =>
    normalizeDagProposalRecord(storage.readJson<DagProposalRecord>(filePath)),
  );

  proposals.sort((a, b) => {
    if (a.created_at === b.created_at) {
      return b.proposal_id.localeCompare(a.proposal_id);
    }
    return b.created_at.localeCompare(a.created_at);
  });
  return proposals;
}

export function listAllDagProposals(): DagProposalRecord[] {
  const storage = getJsonStorageBackend();
  const proposals = storage.listDirs(DAG_PROPOSALS_DIR).flatMap((directory) =>
    storage.listJsonFiles(directory).map((filePath) =>
      normalizeDagProposalRecord(storage.readJson<DagProposalRecord>(filePath)),
    ),
  );
  return proposals.sort((left, right) =>
    right.updated_at.localeCompare(left.updated_at) || right.proposal_id.localeCompare(left.proposal_id),
  );
}

export function getDagProposalById(proposalId: string): DagProposalRecord | null {
  return listAllDagProposals().find((proposal) => proposal.proposal_id === proposalId) || null;
}

export function getConfirmedProposalForAgentDag(
  sessionId: string,
  dagId: string,
): DagProposalRecord | null {
  return listSessionDagProposals(sessionId).find((proposal) =>
    proposal.status === "confirmed" && proposal.compiled_agent_dag_id === dagId,
  ) || null;
}
