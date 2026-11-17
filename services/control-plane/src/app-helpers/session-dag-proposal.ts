import { resolveSessionPlannerInvocationOptions } from "../planner-invocation-context.js";

import { createDagProposal, listSessionDagProposals, updateDagProposal } from "../dag-proposal-store.js";
import { DAG_INTENT_CONFORMANCE_EVALUATOR_VERSION, dagDefinitionFromPlannerDraft, dagDefinitionFromWorkflowTemplate, evaluateExplicitDagIntentConformance, inferExplicitDagNodeCount, normalizeDagDefinition } from "../orchestration-protocol.js";
import { evaluateOrchestrationPolicy } from "../orchestration-policy.js";

import { generateDagDraft } from "../planner.js";

import { saveSessionMessage } from "../session-message-store.js";

import { getActiveWorkspaceId } from "../request-security.js";

import { saveAutopilotController } from "../autopilot-store.js";

import { saveSession } from "../session-store.js";

import { getTemplate } from "../template-store.js";

import { getPublishedAgentVersion } from "../agent-runtime-store.js";

import type { AutopilotControllerRecord, AutopilotMode, CreateDagProposalRequest, DagProposalAssignment, DagProposalRecord, MissionSpecContract, SessionRecord, SessionMessageRecord, SupersedeDagProposalRequest } from "../types.js";
import { isPlainObject, nowIso } from "../utils.js";

import { alternativePlanExists } from "../app-helpers/conversation-helpers.js";

import { clearSessionRouteStaleState, syncSessionWorkingState, getSessionMetadataObject, getLatestMessageByKinds } from "./session-state.js";
import { buildSessionSummary } from "./session-summary.js";
import { compactText } from "./session-intent.js";
import { appendSessionMessage, getDraftMessageById, resolveSessionPlanningInput, createSessionPlanMessages, getPlanningMessageByRevision, getLatestPlanningMessage, inferRevisedTemplateId, parseReviseDirectives, buildMutatedTemplateFromSource } from "./session-plan.js";
import { appendAutoOrchestratorTurn } from "./session-transition.js";

export function finalizeSessionStateAfterPlanning(input: {
  sessionId: string;
  session: SessionRecord;
  latestGoal: string;
  summary: string;
  validationPassed: boolean;
  updatedAt: string;
}): void {
  input.session.status = input.validationPassed ? "ready_to_run" : "planning";
  input.session.current_goal = input.latestGoal;
  input.session.current_plan_summary = input.summary;
  const metadata = clearSessionRouteStaleState(input.session);
  input.session.metadata = {
    ...metadata,
    working_goal: input.latestGoal,
    pending_decision: input.validationPassed
      ? "Compare the plan options, confirm one route, or run it directly."
      : "Resolve the planning warnings or revise the route before execution.",
    latest_orchestrator_intent: "plan_ready",
  };
  syncSessionWorkingState(input.sessionId, input.session);
  input.session.updated_at = input.updatedAt;
  saveSession(input.session);
}

export function getSessionMissionSpecContract(sessionId: string, session: SessionRecord): MissionSpecContract | null {
  if (session.mission_spec_contract) {
    return session.mission_spec_contract;
  }
  const summary = buildSessionSummary(sessionId);
  return summary?.mission_spec_contract || null;
}

export function getSessionMissionId(session: SessionRecord): string {
  return session.mission_spec_contract?.missionId || session.session_id;
}

export function buildDagProposalAssignments(
  draft: Awaited<ReturnType<typeof generateDagDraft>>,
): DagProposalAssignment[] {
  const draftNodes = Array.isArray(draft.draft_template.nodes) ? draft.draft_template.nodes : [];
  return draftNodes.map((node) => {
    const recommendation = draft.registry_recommendations.find(
      (item) => item.node_id === node.id,
    );
    const config = isPlainObject(node.config) ? node.config : {};
    const requiredRole = recommendation?.evidence?.required_role || null;
    const outputContract = isPlainObject(config.output_contract)
      ? JSON.stringify(config.output_contract)
      : typeof config.output_contract === "string" && config.output_contract.trim()
        ? config.output_contract.trim()
        : null;
    return {
      node_id: node.id,
      node_name: node.name || null,
      agent_id: recommendation?.agent_id || node.agent_id || node.agent_profile || null,
      provider:
        typeof config.provider === "string" && config.provider.trim()
          ? config.provider.trim()
          : null,
      model:
        typeof config.model === "string" && config.model.trim()
          ? config.model.trim()
          : null,
      allowed_tools: Array.isArray(config.allowed_tools)
        ? config.allowed_tools.filter((item): item is string => typeof item === "string")
        : [],
      allowed_skills: recommendation?.skill_ids || node.allowed_skills || [],
      input_context:
        typeof config.input_context === "string" && config.input_context.trim()
          ? config.input_context.trim()
          : null,
      output_contract: outputContract,
      metadata: {
        node_type: node.type,
        recommendation_reason: recommendation?.reason || null,
        runtime_agent_ref: recommendation?.runtime_agent_ref || null,
        required_role: requiredRole,
        semantic_role: requiredRole,
        capability_tags: requiredRole ? [requiredRole] : [],
      },
    };
  });
}

export async function createDagProposalForSession(input: {
  sessionId: string;
  session: SessionRecord;
  latestGoal: string;
  body: CreateDagProposalRequest | SupersedeDagProposalRequest;
  supersedesProposalId?: string | null;
}): Promise<
  | { ok: true; status: 201; proposal: DagProposalRecord }
  | { ok: false; status: number; body: Record<string, unknown> }
> {
  const plannerOptions = resolveSessionPlannerInvocationOptions(input.session);
  const proposalInputs = {
    goal: input.latestGoal,
    ...(isPlainObject(input.body.inputs) ? input.body.inputs : {}),
  };
  if ("dag_definition" in input.body && input.body.dag_definition) {
    try {
      const definition = normalizeDagDefinition(input.body.dag_definition);
      definition.initial_state = { ...definition.initial_state, ...proposalInputs };
      const requestedDecision = input.body.orchestration_decision;
      const policyDecision = evaluateOrchestrationPolicy({
        missionSpec: getSessionMissionSpecContract(input.sessionId, input.session),
        userText: definition.objective,
        selectedTemplateId: definition.source.template_id,
        forcedMode: input.body.source_kind === "template" || input.body.source_kind === "model"
          ? input.body.source_kind === "template" ? "template" : "dynamic"
          : "manual",
        sourceReason: requestedDecision?.reason || "A canonical DAG was submitted for review.",
      });
      const decision = {
        ...policyDecision,
        required_capabilities: requestedDecision?.required_capabilities || definition.nodes.flatMap((node) => node.agent_selector?.capability_tags || []),
        risk_level: requestedDecision?.risk_level || policyDecision.risk_level,
        approval_required: requestedDecision?.approval_required !== false,
      };
      const proposal = createDagProposal({
        missionId: getSessionMissionId(input.session),
        sessionId: input.sessionId,
        orchestratorAgentId: plannerOptions.orchestratorAgentId || null,
        sourceMessageId: definition.source.message_id,
        sourceRevision: null,
        sourceOption: null,
        title: definition.title,
        summary: definition.objective,
        missionSpecContract: getSessionMissionSpecContract(input.sessionId, input.session),
        plannerContext: {
          provider_id: plannerOptions.providerId || null,
          model: plannerOptions.model || null,
          orchestrator_agent_id: plannerOptions.orchestratorAgentId || null,
          system_prompt_summary: plannerOptions.orchestratorSystemPrompt ? compactText(plannerOptions.orchestratorSystemPrompt, 240) : null,
          fallback_used: false,
          fallback_reason: null,
        },
        dagDraft: { protocol_version: 1, definition_id: definition.definition_id },
        routeCompare: null,
        assignments: definition.nodes.filter((node) => node.agent_selector).map((node) => ({
          node_id: node.node_id,
          node_name: node.name,
          agent_id: node.agent_selector?.agent_id || null,
          provider: null,
          model: null,
          allowed_tools: node.allowed_tools,
          allowed_skills: node.allowed_skills,
          input_context: Object.keys(node.input_contract).length ? JSON.stringify(node.input_contract) : null,
          output_contract: Object.keys(node.output_contract).length ? JSON.stringify(node.output_contract) : null,
          metadata: { role: node.agent_selector?.role || null, node_kind: node.kind },
        })),
        orchestrationDecision: decision,
        dagDefinition: definition,
        warnings: [],
        checklist: ["Review DAG structure and Agent assignments.", "Confirm before Agent versions and permissions are pinned."],
        supersedesProposalId: input.supersedesProposalId || null,
        metadata: { protocol_version: 1, source_kind: definition.source.kind, inputs: proposalInputs },
      });
      return { ok: true, status: 201, proposal };
    } catch (error) {
      return { ok: false, status: 400, body: { code: (error as { code?: string })?.code || "dag_definition_invalid", message: error instanceof Error ? error.message : "DagDefinition is invalid." } };
    }
  }
  const explicitTemplateId = typeof input.body.template_id === "string" ? input.body.template_id.trim() : "";
  if (explicitTemplateId) {
    const template = getTemplate(explicitTemplateId);
    if (!template || template.status !== "published") {
      return {
        ok: false,
        status: 404,
        body: {
          code: "proposal_template_missing",
          message: `Published Workflow ${explicitTemplateId} was not found.`,
        },
      };
    }
    const missionSpec = getSessionMissionSpecContract(input.sessionId, input.session);
    const definition = dagDefinitionFromWorkflowTemplate({
      template,
      missionSpec,
      objective: input.latestGoal,
      sourceMessageId: typeof input.body.source_message_id === "string" ? input.body.source_message_id : null,
    });
    definition.initial_state = { ...definition.initial_state, ...proposalInputs };
    const assignments = definition.nodes.filter((node) => node.agent_selector).map((node) => ({
      node_id: node.node_id,
      node_name: node.name,
      agent_id: node.agent_selector?.agent_id || null,
      provider: null,
      model: null,
      allowed_tools: node.allowed_tools,
      allowed_skills: node.allowed_skills,
      input_context: Object.keys(node.input_contract).length ? JSON.stringify(node.input_contract) : null,
      output_contract: Object.keys(node.output_contract).length ? JSON.stringify(node.output_contract) : null,
      metadata: { role: node.agent_selector?.role || null, node_kind: node.kind },
    }));
    const decision = evaluateOrchestrationPolicy({
      missionSpec,
      userText: input.latestGoal,
      selectedTemplateId: template.template_id,
      forcedMode: "template",
      sourceReason: `The user selected published Workflow ${template.template_id}; its reviewed structure is preserved without model regeneration.`,
    });
    decision.required_capabilities = assignments.flatMap((assignment) => assignment.allowed_skills);
    const proposal = createDagProposal({
      missionId: getSessionMissionId(input.session),
      sessionId: input.sessionId,
      orchestratorAgentId: plannerOptions.orchestratorAgentId || null,
      sourceMessageId: definition.source.message_id,
      sourceRevision: "source_revision" in input.body && Number.isInteger(input.body.source_revision) ? input.body.source_revision || null : null,
      sourceOption: "source_option" in input.body && (input.body.source_option === "primary" || input.body.source_option === "alternative") ? input.body.source_option : null,
      title: definition.title,
      summary: definition.objective,
      missionSpecContract: missionSpec,
      plannerContext: {
        provider_id: plannerOptions.providerId || null,
        model: plannerOptions.model || null,
        orchestrator_agent_id: plannerOptions.orchestratorAgentId || null,
        system_prompt_summary: plannerOptions.orchestratorSystemPrompt ? compactText(plannerOptions.orchestratorSystemPrompt, 240) : null,
        fallback_used: false,
        fallback_reason: null,
      },
      dagDraft: { protocol_version: 1, source_template_id: template.template_id, source_template_version: template.version },
      routeCompare: null,
      assignments,
      orchestrationDecision: decision,
      dagDefinition: definition,
      warnings: [],
      checklist: ["Review the preserved Workflow structure and pinned Agent assignments.", "Confirm before execution starts."],
      supersedesProposalId: input.supersedesProposalId || null,
      metadata: { protocol_version: 1, source_kind: "template", execution_template_id: template.template_id, inputs: proposalInputs },
    });
    return { ok: true, status: 201, proposal };
  }
  const draft = await generateDagDraft(
    {
      intent: input.latestGoal,
      template_id:
        typeof input.body.template_id === "string" && input.body.template_id.trim()
          ? input.body.template_id.trim()
          : undefined,
      // The Session goal is the required baseline input for every generated
      // proposal. Send the merged value to the planner as well as retaining
      // it on the canonical definition, otherwise an empty Studio input
      // editor produces a false "Missing required input: goal" warning.
      inputs: proposalInputs,
      orchestrator_agent_id: plannerOptions.orchestratorAgentId || undefined,
      planner_provider_id: plannerOptions.providerId || undefined,
      planner_model: plannerOptions.model || undefined,
      orchestrator_system_prompt: plannerOptions.orchestratorSystemPrompt || undefined,
    },
    plannerOptions,
  );
  const executionTemplateId =
    (typeof input.body.template_id === "string" && input.body.template_id.trim()
      ? input.body.template_id.trim()
      : null) ||
    draft.template_recommendation?.selected_template.template_id ||
    draft.planner_context.source_template_id;

  const sourceRevision =
    "source_revision" in input.body &&
    typeof input.body.source_revision === "number" &&
    Number.isInteger(input.body.source_revision)
      ? input.body.source_revision
      : null;
  const sourceOption =
    "source_option" in input.body &&
    (input.body.source_option === "primary" || input.body.source_option === "alternative")
      ? input.body.source_option
      : null;
  const sourceMessageId =
    typeof input.body.source_message_id === "string" && input.body.source_message_id.trim()
      ? input.body.source_message_id.trim()
      : null;

  const assignments = buildDagProposalAssignments(draft);
  const missionSpec = getSessionMissionSpecContract(input.sessionId, input.session);
  // A user may explicitly request a workflow review before any published
  // template exists. Preserve that review boundary by creating a dynamic
  // proposal; requiring a template here would turn the UI action into a
  // dead end even though the planner already supplied a valid DAG draft.
  const sourceKind = executionTemplateId
    ? ("source_kind" in input.body && input.body.source_kind === "model" ? "model" as const : "template" as const)
    : "model" as const;
  const definition = dagDefinitionFromPlannerDraft({
    plannerDraft: draft as unknown as Record<string, unknown>,
    assignments,
    missionSpec,
    sourceKind,
    templateId: executionTemplateId,
    sourceMessageId,
    workspaceId: input.session.workspace_id || "default",
    title: draft.draft_template.name || input.session.title,
    objective: input.latestGoal,
  });
  definition.initial_state = { ...definition.initial_state, ...proposalInputs };
  const decision = evaluateOrchestrationPolicy({
    missionSpec,
    userText: input.latestGoal,
    selectedTemplateId: executionTemplateId,
    forcedMode: sourceKind === "template" ? "template" : "dynamic",
    sourceReason: executionTemplateId
      ? `Template ${executionTemplateId} was selected and normalized into a canonical DAG revision.`
      : "The Main Agent generated a canonical DAG revision from the MissionSpec.",
  });
  decision.required_capabilities = assignments.flatMap((assignment) => assignment.allowed_skills);
  decision.risk_level = draft.validation.warnings.length ? "medium" : decision.risk_level;

  const intentConformance = evaluateExplicitDagIntentConformance({
    objective: input.latestGoal,
    definition,
  });
  const plannerFallbackBlocked = draft.planner_context.fallback_used === true;
  const fallbackWarning = plannerFallbackBlocked
    ? `未使用所选模型：Planner 回退到 ${draft.planner_context.provider_id || "fallback planner"}。此 Proposal 不可审批或启动。`
    : null;
  const proposal = createDagProposal({
    missionId: getSessionMissionId(input.session),
    sessionId: input.sessionId,
    orchestratorAgentId: plannerOptions.orchestratorAgentId || null,
    sourceMessageId,
    sourceRevision,
    sourceOption,
    status: intentConformance.status === "failed" || plannerFallbackBlocked ? "draft" : "review_ready",
    title: draft.draft_template.name || input.session.title,
    summary: draft.draft_template.description || `DAG proposal for ${input.session.title}`,
    missionSpecContract: missionSpec,
    plannerContext: {
      provider_id: draft.planner_context.provider_id || plannerOptions.providerId || null,
      model: plannerOptions.model || draft.planner_context.planner_model || null,
      orchestrator_agent_id: plannerOptions.orchestratorAgentId || null,
      system_prompt_summary: plannerOptions.orchestratorSystemPrompt
        ? compactText(plannerOptions.orchestratorSystemPrompt, 240)
        : null,
      fallback_used: draft.planner_context.fallback_used === true,
      fallback_reason: draft.planner_context.fallback_reason || null,
    },
    dagDraft: draft as unknown as Record<string, unknown>,
    routeCompare: null,
    assignments,
    orchestrationDecision: decision,
    dagDefinition: definition,
    warnings: [...draft.validation.warnings, ...intentConformance.gaps, ...(fallbackWarning ? [fallbackWarning] : [])],
    checklist: [
      "Review generated DAG structure.",
      "Review subagent assignments.",
      "Confirm before creating a run.",
    ],
    supersedesProposalId: input.supersedesProposalId || null,
    metadata: {
      protocol_version: 1,
      execution_template_id: executionTemplateId,
      inputs: proposalInputs,
      planner_source_template_id: draft.planner_context.source_template_id,
      validation_passed: draft.validation.passed,
      intent_conformance: intentConformance,
    },
  });

  return {
    ok: true,
    status: 201,
    proposal,
  };
}

export async function performSessionDagDraft(input: {
  sessionId: string;
  session: SessionRecord;
  latestGoal: string;
  templateId?: string;
  inputs?: Record<string, unknown>;
  maxAgentNodes?: number;
}) {
  const plannerOptions = resolveSessionPlannerInvocationOptions(input.session);
  const explicitNodeCount = inferExplicitDagNodeCount(input.latestGoal);
  const effectiveMaxAgentNodes = input.maxAgentNodes ?? explicitNodeCount ?? undefined;
  const effectivePlannerOptions = explicitNodeCount
    ? { ...plannerOptions, minimumAgentNodes: explicitNodeCount }
    : plannerOptions;
  const proposalInputs = {
    goal: input.latestGoal,
    ...(input.inputs || {}),
  };
  const result = await generateDagDraft({
    intent: input.latestGoal,
    template_id: input.templateId?.trim() || undefined,
    inputs: proposalInputs,
    max_agent_nodes: effectiveMaxAgentNodes,
  }, effectivePlannerOptions);
  const draftMessage = appendSessionMessage({
    sessionId: input.sessionId,
    role: "system",
    kind: "draft_card",
    content: {
      intent: input.latestGoal,
      draft_template: result.draft_template,
      template_recommendation: result.template_recommendation,
      registry_recommendations: result.registry_recommendations,
      validation: result.validation,
      planner_context: result.planner_context,
    },
  });
  const orchestratorMessage = appendSessionMessage({
    sessionId: input.sessionId,
    role: "orchestrator",
    kind: "text",
    content: {
      text:
        result.planner_context.draft_strategy === "registry_synthesis"
          ? "I shaped the current task into an initial workflow draft from the available agents and skills."
          : "I translated the current brief into a draft workflow that is ready to promote into full plan options.",
    },
  });
  input.session.status = "planning";
  input.session.current_goal = input.latestGoal;
  input.session.current_plan_summary = `Drafted workflow using ${result.planner_context.draft_strategy}.`;
  input.session.metadata = {
    ...clearSessionRouteStaleState(input.session),
    working_goal: input.latestGoal,
    pending_decision: "Promote the draft into plan options or discard it and redraft.",
    latest_orchestrator_intent: "draft_ready",
    open_questions: [],
  };
  syncSessionWorkingState(input.sessionId, input.session);
  const assignments = buildDagProposalAssignments(result);
  const executionTemplateId =
    result.template_recommendation?.selected_template.template_id ||
    result.planner_context.source_template_id ||
    null;
  const sourceKind = result.planner_context.draft_strategy === "registry_synthesis"
    ? "model" as const
    : "template" as const;
  const definition = dagDefinitionFromPlannerDraft({
    plannerDraft: result as unknown as Record<string, unknown>,
    assignments,
    missionSpec: input.session.mission_spec_contract || null,
    sourceKind,
    templateId: executionTemplateId,
    sourceMessageId: draftMessage.message_id,
    workspaceId: input.session.workspace_id || "default",
    title: result.draft_template.name || input.session.title,
    objective: input.latestGoal,
  });
  definition.initial_state = { ...definition.initial_state, ...proposalInputs };
  const intentConformance = evaluateExplicitDagIntentConformance({
    objective: input.latestGoal,
    definition,
  });
  const plannerFallbackBlocked = result.planner_context.fallback_used === true;
  const fallbackWarning = plannerFallbackBlocked
    ? `未使用所选模型：Planner 回退到 ${result.planner_context.provider_id || "fallback planner"}。此 Proposal 不可审批或启动。`
    : null;
  const previousProposal = listSessionDagProposals(input.sessionId)
    .find((proposal) => proposal.status === "draft" || proposal.status === "review_ready") || null;
  const proposal = createDagProposal({
    missionId: getSessionMissionId(input.session),
    sessionId: input.sessionId,
    orchestratorAgentId: plannerOptions.orchestratorAgentId || null,
    sourceMessageId: draftMessage.message_id,
    sourceRevision: null,
    sourceOption: null,
    status: intentConformance.status === "failed" || plannerFallbackBlocked ? "draft" : "review_ready",
    title: definition.title,
    summary: result.draft_template.description || definition.objective,
    missionSpecContract: input.session.mission_spec_contract || null,
    plannerContext: {
      provider_id: result.planner_context.provider_id || plannerOptions.providerId || null,
      model: plannerOptions.model || result.planner_context.planner_model || null,
      orchestrator_agent_id: plannerOptions.orchestratorAgentId || null,
      system_prompt_summary: plannerOptions.orchestratorSystemPrompt
        ? compactText(plannerOptions.orchestratorSystemPrompt, 240)
        : null,
      fallback_used: result.planner_context.fallback_used === true,
      fallback_reason: result.planner_context.fallback_reason || null,
    },
    dagDraft: result as unknown as Record<string, unknown>,
    routeCompare: null,
    assignments,
    orchestrationDecision: evaluateOrchestrationPolicy({
      missionSpec: input.session.mission_spec_contract || null,
      userText: input.latestGoal,
      selectedTemplateId: executionTemplateId,
      forcedMode: sourceKind === "template" ? "template" : "dynamic",
      sourceReason: "The Conversation draft was normalized into the canonical DagProposal path.",
    }),
    dagDefinition: definition,
    warnings: [...result.validation.warnings, ...intentConformance.gaps, ...(fallbackWarning ? [fallbackWarning] : [])],
    checklist: [
      "Review the workflow structure and Agent assignments.",
      "Confirm the Proposal before creating an AgentDag.",
    ],
    supersedesProposalId: previousProposal?.proposal_id || null,
    metadata: {
      protocol_version: 1,
      source_kind: sourceKind,
      draft_message_id: draftMessage.message_id,
      compatibility_projection: "draft_card",
      execution_template_id: executionTemplateId,
      inputs: proposalInputs,
      intent_conformance: intentConformance,
      intent_conformance_evaluator_version: DAG_INTENT_CONFORMANCE_EVALUATOR_VERSION,
      intent_conformance_evaluated_at: nowIso(),
    },
  });
  if (previousProposal) {
    updateDagProposal(input.sessionId, previousProposal.proposal_id, (current) => ({
      ...current,
      status: "superseded",
      superseded_at: nowIso(),
      superseded_by_proposal_id: proposal.proposal_id,
    }));
  }
  draftMessage.content = {
    ...draftMessage.content,
    proposal_id: proposal.proposal_id,
    proposal_status: proposal.status,
    compatibility_projection: true,
  };
  saveSessionMessage(draftMessage);
  input.session.metadata = {
    ...getSessionMetadataObject(input.session),
    latest_proposal_id: proposal.proposal_id,
    latest_proposal_status: proposal.status,
    pending_decision: proposal.status === "review_ready"
      ? "Check the steps and who does them, then approve the plan to start."
      : "The plan does not yet match the steps you described. Ask My Mate to revise it, or adjust the steps in your request.",
    latest_orchestrator_intent: proposal.status === "review_ready"
      ? "dag_proposal_review_ready"
      : "dag_proposal_redraft_required",
  };
  input.session.status = proposal.status === "review_ready" ? "waiting_human" : "planning";
  syncSessionWorkingState(input.sessionId, input.session);
  input.session.last_orchestrator_message_id = orchestratorMessage.message_id;
  input.session.updated_at = draftMessage.created_at;
  saveSession(input.session);

  return {
    session: buildSessionSummary(input.sessionId),
    draft_template: result.draft_template,
    template_recommendation: result.template_recommendation,
    registry_recommendations: result.registry_recommendations,
    validation: result.validation,
    planner_context: result.planner_context,
    proposal,
    messages: [orchestratorMessage, draftMessage],
    draftMessage,
  };
}

export async function performSessionPlan(input: {
  sessionId: string;
  session: SessionRecord;
  latestGoal: string;
  templateId?: string;
  draftMessageId?: string;
  inputs?: Record<string, unknown>;
}) {
  const effectiveDraftMessage =
    typeof input.draftMessageId === "string" && input.draftMessageId.trim()
      ? getDraftMessageById(input.sessionId, input.draftMessageId.trim())
      : !input.templateId
        ? getLatestMessageByKinds(input.sessionId, ["draft_card"])
        : null;
  const resolved = await resolveSessionPlanningInput({
    sessionId: input.sessionId,
    session: input.session,
    latestGoal: input.latestGoal,
    templateId: input.templateId,
    draftMessage: effectiveDraftMessage,
    inputs: input.inputs || {},
  });
  if (!resolved.ok) {
    return resolved;
  }
  if (
    typeof input.draftMessageId === "string" &&
    input.draftMessageId.trim() &&
    !resolved.draftTemplate
  ) {
    return {
      ok: false as const,
      status: 404,
      body: {
        code: "draft_not_found",
        message: "Requested draft message was not found.",
      },
    };
  }

  const { candidatePlan, textMessage, planCard, planOptionsCard, summary } = await createSessionPlanMessages({
    sessionId: input.sessionId,
    session: input.session,
    latestGoal: input.latestGoal,
    templateId: resolved.templateId,
    inputs: resolved.inputs,
    priorPlanCount: resolved.priorPlanCount,
    previousPlanCard: resolved.previousPlanCard,
    recommendation: resolved.recommendation,
    templateOverride: resolved.draftTemplate || undefined,
  });

  finalizeSessionStateAfterPlanning({
    sessionId: input.sessionId,
    session: input.session,
    latestGoal: input.latestGoal,
    summary,
    validationPassed: candidatePlan.validation.passed,
    updatedAt: planOptionsCard.created_at,
  });
  appendAutoOrchestratorTurn({
    session: input.session,
    sessionId: input.sessionId,
    intent: "ask_plan",
    summary: candidatePlan.validation.passed
      ? "I compiled the current brief into executable route options and surfaced the safest route to review first."
      : "I compiled route options, but the current comparison still carries validation risk that should be reviewed before execution.",
    narrativeReply: textMessage.content.text as string,
    userText: input.latestGoal,
    userRead: `You want the current brief turned into comparable route options: ${compactText(input.latestGoal, 120)}`,
    workspaceImpact:
      "The workspace now holds a primary route and a backup route, plus the current validation and confirmation state.",
    generatedOutputs: [
      `Route revision v${typeof planOptionsCard.content.revision === "number" ? planOptionsCard.content.revision : 1}`,
      alternativePlanExists(planOptionsCard) ? "Two route options" : "Single route option",
    ],
    autoTransition: "plan",
    nextActionLabel: candidatePlan.validation.passed ? "Confirm a route" : "Review route warnings",
    nextActionDetail: candidatePlan.validation.passed
      ? "Compare the main and backup routes, then confirm the one you want to execute."
      : "Review the validation risks or revise the route before a strict run.",
    createdAt: planOptionsCard.created_at,
  });
  input.session.last_orchestrator_message_id = textMessage.message_id;
  saveSession(input.session);

  return {
    ok: true as const,
    status: 200,
    body: {
      session: buildSessionSummary(input.sessionId),
      recommendation: resolved.recommendation,
      candidate_plan: candidatePlan.candidate_plan,
      validation: candidatePlan.validation,
      messages: [textMessage, planCard, planOptionsCard],
    },
    planOptionsCard,
  };
}

export async function performSessionRevise(input: {
  sessionId: string;
  session: SessionRecord;
  latestGoal: string;
  instructions: string;
  revision?: number;
  option?: "primary" | "alternative";
  appendRequestMessage?: boolean;
}) {
  const sourcePlanningMessage =
    typeof input.revision === "number"
      ? getPlanningMessageByRevision(input.sessionId, input.revision)
      : getLatestPlanningMessage(input.sessionId);
  if (!sourcePlanningMessage) {
    return {
      ok: false as const,
      status: 409,
      body: {
        code: "plan_revision_missing",
        message: "Create an initial plan before revising it.",
      },
    };
  }

  const revisedSelection = await inferRevisedTemplateId({
    session: input.session,
    latestGoal: input.latestGoal,
    instructions: input.instructions.trim(),
    sourcePlanCard: sourcePlanningMessage,
  });
  const directives = parseReviseDirectives(input.instructions.trim());
  const mutatedTemplate = buildMutatedTemplateFromSource({
    sourceTemplateId: revisedSelection.templateId,
    latestGoal: input.latestGoal,
    directives,
  });
  const resolved = await resolveSessionPlanningInput({
    sessionId: input.sessionId,
    session: input.session,
    latestGoal: input.latestGoal,
    templateId: revisedSelection.templateId || undefined,
    inputs: {
      revision_request: input.instructions.trim(),
    },
    revisionInstruction: input.instructions.trim(),
    sourcePlanCard: sourcePlanningMessage,
  });
  if (!resolved.ok) {
    return resolved;
  }

  const reviseRequestMessage =
    input.appendRequestMessage === false
      ? null
      : appendSessionMessage({
          sessionId: input.sessionId,
          role: "user",
          kind: "text",
          content: {
            text: `Revise plan: ${input.instructions.trim()}`,
            revision_request: input.instructions.trim(),
            source_revision:
              typeof sourcePlanningMessage.content.revision === "number"
                ? sourcePlanningMessage.content.revision
                : null,
            source_option: input.option === "alternative" ? "alternative" : "primary",
          },
        });
  const { candidatePlan, textMessage, planCard, planOptionsCard, summary } = await createSessionPlanMessages({
    sessionId: input.sessionId,
    session: input.session,
    latestGoal: input.latestGoal,
    templateId: resolved.templateId,
    inputs: resolved.inputs,
    priorPlanCount: resolved.priorPlanCount,
    previousPlanCard: resolved.previousPlanCard,
    recommendation: revisedSelection.recommendation || resolved.recommendation,
    explanationPrefix: `${revisedSelection.reason} ${
      mutatedTemplate.notes.length > 0 ? `${mutatedTemplate.notes.join(" ")} ` : ""
    }Revision request: ${input.instructions.trim()}.`,
    templateOverride: mutatedTemplate.template,
    selectedOption: input.option === "alternative" ? "alternative" : "primary",
    sourceRevision:
      typeof sourcePlanningMessage.content.revision === "number"
        ? sourcePlanningMessage.content.revision
        : null,
    sourceOption: input.option === "alternative" ? "alternative" : "primary",
  });

  finalizeSessionStateAfterPlanning({
    sessionId: input.sessionId,
    session: input.session,
    latestGoal: input.latestGoal,
    summary,
    validationPassed: candidatePlan.validation.passed,
    updatedAt: planOptionsCard.created_at,
  });
  input.session.last_orchestrator_message_id = textMessage.message_id;
  saveSession(input.session);

  return {
    ok: true as const,
    status: 200,
    body: {
      session: buildSessionSummary(input.sessionId),
      recommendation: revisedSelection.recommendation || resolved.recommendation,
      candidate_plan: candidatePlan.candidate_plan,
      validation: candidatePlan.validation,
      messages: [reviseRequestMessage, textMessage, planCard, planOptionsCard].filter(
        (message): message is SessionMessageRecord => !!message,
      ),
    },
    planOptionsCard,
  };
}

export function resolveSessionAutopilotMode(session?: SessionRecord | null): AutopilotMode {
  const sessionMode = session && isPlainObject(session.metadata)
    ? session.metadata.autonomy_mode
    : null;
  if (sessionMode === "review_first" || sessionMode === "assisted" || sessionMode === "autopilot") {
    return sessionMode;
  }
  const agent = getPublishedAgentVersion("default-agent", session?.workspace_id || getActiveWorkspaceId() || "default");
  return agent?.autonomy_ceiling || "assisted";
}

export function updateAutopilotController(
  controller: AutopilotControllerRecord,
  update: Partial<AutopilotControllerRecord>,
  action: string,
  detail: string,
): AutopilotControllerRecord {
  const timestamp = nowIso();
  const history = Array.isArray(controller.metadata.history)
    ? controller.metadata.history.slice(-49)
    : [];
  return saveAutopilotController({
    ...controller,
    ...update,
    last_action: action,
    last_detail: detail,
    last_tick_at: timestamp,
    updated_at: timestamp,
    metadata: {
      ...controller.metadata,
      ...(update.metadata || {}),
      history: [...history, { action, detail, at: timestamp, status: update.status || controller.status }],
    },
  });
}
