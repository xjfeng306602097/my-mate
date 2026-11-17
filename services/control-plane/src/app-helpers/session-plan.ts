import { buildPlanOptionComparisonRationale, resolveSessionPlannerInvocationOptions } from "../planner-invocation-context.js";

import { buildPlanRevisionDiff } from "../plan-card-diff.js";

import { SESSION_LIFECYCLE, isTerminalStatus } from "@my-mate/shared-types/domain-lifecycle";

import { listArtifacts } from "../artifact-store.js";

import { appendConversationEvent } from "../conversation-event-store.js";
import { resolveWebCitations } from "../web-source-store.js";

import { generateCandidatePlan, recommendTemplate, validateRunRequestForTemplate } from "../planner.js";

import { createSessionMessage, listSessionMessages } from "../session-message-store.js";

import { getSession, saveSession } from "../session-store.js";
import { getRun } from "../run-store.js";
import { compileRunPlan } from "../run-plan-compiler.js";

import { getTemplate } from "../template-store.js";

import type { PlannerCandidatePlanRequest, PlannerPlanOptionContent, SessionRecord, SessionWorkspaceStreamEvent, SessionMessageRecord, WorkflowEdge, WorkflowNode, WorkflowTemplateRecord } from "../types.js";
import { generateNodeRunId, isPlainObject, nowIso } from "../utils.js";

import { ReviseDirective } from "../app-helpers/conversation-helpers.js";
import { runtimeArtifactDownloadUri } from "../app-helpers/runtime-artifact-helpers.js";

import { buildSessionSummary, buildSessionThreadMessages } from "./session-summary.js";
import { extractRequestedParallelismFromText, getSessionIdsLinkedToRun } from "./session-runtime-steering.js";
import { getSessionMetadataObject, syncSessionWorkingState } from "./session-state.js";

export function buildSessionWorkspaceStreamEvent(input: {
  sessionId: string;
  type: SessionWorkspaceStreamEvent["type"];
  data: Record<string, unknown>;
}): SessionWorkspaceStreamEvent {
  return {
    event_id: generateNodeRunId("sess_evt"),
    type: input.type,
    session_id: input.sessionId,
    occurred_at: nowIso(),
    data: input.data,
  };
}

export function buildSessionMessageTurnResponse(input: {
  sessionId: string;
  userMessage: SessionMessageRecord;
  baselineMessageCount: number;
}) {
  const session = buildSessionSummary(input.sessionId);
  if (!session) {
    throw new Error("SESSION_NOT_FOUND");
  }

  return {
    session,
    user_message: input.userMessage,
    messages: buildSessionThreadMessages(input.sessionId).slice(input.baselineMessageCount),
  };
}

export function listPersistedPlanCards(sessionId: string): SessionMessageRecord[] {
  return listSessionMessages(sessionId).filter((message) => message.kind === "plan_card");
}

export function listPersistedPlanningMessages(sessionId: string): SessionMessageRecord[] {
  return listSessionMessages(sessionId).filter(
    (message) => message.kind === "plan_options_card" || message.kind === "plan_card",
  );
}

export function getPlanCardByRevision(sessionId: string, revision: number): SessionMessageRecord | null {
  return (
    listPersistedPlanCards(sessionId).find(
      (message) => typeof message.content.revision === "number" && message.content.revision === revision,
    ) || null
  );
}

export function getPlanningMessageByRevision(sessionId: string, revision: number): SessionMessageRecord | null {
  const messages = listPersistedPlanningMessages(sessionId);
  return (
    messages.find(
      (message) =>
        message.kind === "plan_options_card" &&
        typeof message.content.revision === "number" &&
        message.content.revision === revision,
    ) ||
    messages.find(
      (message) =>
        message.kind === "plan_card" &&
        typeof message.content.revision === "number" &&
        message.content.revision === revision,
    ) ||
    null
  );
}

export function getDraftMessageById(sessionId: string, messageId: string): SessionMessageRecord | null {
  return (
    listSessionMessages(sessionId).find(
      (message) => message.kind === "draft_card" && message.message_id === messageId,
    ) || null
  );
}

export function extractPlanExecutionConfig(message: SessionMessageRecord | null): {
  revision: number | null;
  intent: string | null;
  template_id: string | null;
  execution_template_id: string | null;
  inputs: Record<string, unknown>;
  option: "primary" | "alternative";
} | null {
  if (!message || message.kind !== "plan_card") {
    return null;
  }

  const revision =
    typeof message.content.revision === "number" ? message.content.revision : null;
  const intent =
    typeof message.content.intent === "string" && message.content.intent.trim()
      ? message.content.intent.trim()
      : null;
  const templateId =
    typeof message.content.template_id === "string" && message.content.template_id.trim()
      ? message.content.template_id.trim()
      : null;
  const inputs = isPlainObject(message.content.inputs) ? { ...message.content.inputs } : {};

  if (!templateId) {
    return null;
  }

  return {
    revision,
    intent,
    template_id: templateId,
    execution_template_id: templateId,
    inputs,
    option:
      message.content.option === "alternative"
        ? "alternative"
        : "primary",
  };
}

export function extractPlanOptionExecutionConfig(message: SessionMessageRecord | null): {
  revision: number | null;
  option: "primary" | "alternative";
  intent: string | null;
  template_id: string | null;
  execution_template_id: string | null;
  inputs: Record<string, unknown>;
} | null {
  if (!message) {
    return null;
  }
  if (message.kind === "plan_card") {
    return extractPlanExecutionConfig(message);
  }
  if (message.kind !== "plan_options_card") {
    return null;
  }

  const revision =
    typeof message.content.revision === "number" ? message.content.revision : null;
  const intent =
    typeof message.content.intent === "string" && message.content.intent.trim()
      ? message.content.intent.trim()
      : null;
  const selectedOption =
    message.content.selected_option === "alternative" ? "alternative" : "primary";
  const optionContent = isPlainObject(message.content[selectedOption])
    ? message.content[selectedOption]
    : null;
  const templateId =
    typeof optionContent?.template_id === "string" && optionContent.template_id.trim()
      ? optionContent.template_id.trim()
      : null;
  const executionTemplateId =
    typeof optionContent?.execution_template_id === "string" && optionContent.execution_template_id.trim()
      ? optionContent.execution_template_id.trim()
      : templateId;
  const inputs = isPlainObject(message.content.inputs) ? { ...message.content.inputs } : {};

  if (!templateId) {
    return null;
  }

  return {
    revision,
    option: selectedOption,
    intent,
    template_id: templateId,
    execution_template_id: executionTemplateId,
    inputs,
  };
}

export function extractDraftTemplate(message: SessionMessageRecord | null): WorkflowTemplateRecord | null {
  if (!message || message.kind !== "draft_card") {
    return null;
  }

  const draftTemplate = isPlainObject(message.content.draft_template)
    ? message.content.draft_template
    : null;
  if (!draftTemplate) {
    return null;
  }

  const templateId =
    typeof draftTemplate.template_id === "string" && draftTemplate.template_id.trim()
      ? draftTemplate.template_id.trim()
      : "";
  const name =
    typeof draftTemplate.name === "string" && draftTemplate.name.trim()
      ? draftTemplate.name.trim()
      : "";
  const description =
    typeof draftTemplate.description === "string" ? draftTemplate.description : "";
  const policy = isPlainObject(draftTemplate.policy) ? draftTemplate.policy : null;
  const inputSchema = isPlainObject(draftTemplate.input_schema) ? draftTemplate.input_schema : null;
  const metadata = isPlainObject(draftTemplate.metadata) ? draftTemplate.metadata : {};
  const nodes = Array.isArray(draftTemplate.nodes) ? draftTemplate.nodes : [];
  const edges = Array.isArray(draftTemplate.edges) ? draftTemplate.edges : [];
  if (!templateId || !name || !policy || !inputSchema) {
    return null;
  }

  return {
    template_id: templateId,
    version: 1,
    name,
    status: "published",
    description,
    workspace_scope:
      typeof draftTemplate.workspace_scope === "string" && draftTemplate.workspace_scope.trim()
        ? draftTemplate.workspace_scope.trim()
        : "default",
    input_schema: inputSchema,
    policy: policy as unknown as WorkflowTemplateRecord["policy"],
    nodes: nodes as WorkflowNode[],
    edges: edges as WorkflowEdge[],
    metadata,
    created_at: message.created_at,
    updated_at: message.created_at,
    published_at: message.created_at,
  };
}

export function getLatestPlanningMessage(sessionId: string): SessionMessageRecord | null {
  const messages = listSessionMessages(sessionId).slice().reverse();
  return (
    messages.find(
      (message) =>
        message.kind === "plan_options_card" ||
        message.kind === "plan_card" ||
        message.kind === "draft_card",
    ) || null
  );
}

export async function resolveSessionPlanningInput(input: {
  sessionId: string;
  session: SessionRecord;
  latestGoal: string;
  templateId?: string;
  inputs?: Record<string, unknown>;
  revisionInstruction?: string | null;
  sourcePlanCard?: SessionMessageRecord | null;
  draftMessage?: SessionMessageRecord | null;
}) {
  const persistedPlanningMessages = listPersistedPlanningMessages(input.sessionId);
  const priorPlanCount = new Set(
    persistedPlanningMessages
      .map((message) =>
        typeof message.content.revision === "number" ? message.content.revision : null,
      )
      .filter((revision): revision is number => revision !== null),
  ).size;
  const persistedPlanCards = listPersistedPlanCards(input.sessionId);
  const sourcePlanConfig = extractPlanOptionExecutionConfig(input.sourcePlanCard || null);
  const mergedInputs = {
    ...(sourcePlanConfig?.inputs || {}),
    ...(input.inputs || {}),
  };
  if (!("goal" in mergedInputs) && input.latestGoal) {
    mergedInputs.goal = input.latestGoal;
  }

  const plannerOptions = resolveSessionPlannerInvocationOptions(input.session);
  const recommendation = await recommendTemplate(input.latestGoal, plannerOptions);
  const draftTemplate = extractDraftTemplate(input.draftMessage || null);
  let templateId =
    input.templateId?.trim() ||
    sourcePlanConfig?.template_id ||
    draftTemplate?.template_id ||
    "";
  if (!templateId && recommendation) {
    templateId = recommendation.selected_template.template_id;
  }
  if (!templateId) {
    return {
      ok: false as const,
      status: 404,
      body: {
        code: "no_published_templates",
        message: "No published templates are available for planning.",
      },
    };
  }

  return {
    ok: true as const,
    templateId,
    recommendation,
    inputs: mergedInputs,
    priorPlanCount,
    previousPlanCard: persistedPlanCards[persistedPlanCards.length - 1] || null,
    sourcePlanConfig,
    draftTemplate,
  };
}

export function resolveExecutionTemplateIdFromDraftTemplate(
  draftTemplate: WorkflowTemplateRecord | null,
): string | null {
  if (!draftTemplate || !isPlainObject(draftTemplate.metadata)) {
    return null;
  }

  const sourceTemplateId = draftTemplate.metadata.planner_source_template_id;
  if (typeof sourceTemplateId === "string" && sourceTemplateId.trim()) {
    return sourceTemplateId.trim();
  }

  const versioning = isPlainObject(draftTemplate.metadata.versioning)
    ? draftTemplate.metadata.versioning
    : null;
  const rootTemplateId = versioning?.root_template_id;
  if (typeof rootTemplateId === "string" && rootTemplateId.trim()) {
    return rootTemplateId.trim();
  }

  return null;
}

export async function inferRevisedTemplateId(input: {
  session: SessionRecord;
  latestGoal: string;
  instructions: string;
  sourcePlanCard: SessionMessageRecord | null;
}): Promise<{
  templateId: string | null;
  reason: string;
  recommendation: Awaited<ReturnType<typeof recommendTemplate>>;
}> {
  const sourceConfig = extractPlanOptionExecutionConfig(input.sourcePlanCard);
  const baseTemplateId = sourceConfig?.template_id || null;
  const plannerOptions = resolveSessionPlannerInvocationOptions(input.session);
  const recommendation = await recommendTemplate(
    `${input.latestGoal} ${input.instructions}`,
    plannerOptions,
  );
  if (!recommendation) {
    return {
      templateId: baseTemplateId,
      reason: "No alternative published template recommendation was available, so the current template was kept.",
      recommendation: null,
    };
  }

  const instructions = input.instructions.toLowerCase();
  const requestedChange = /\b(change|switch|different|alternative|instead|use)\b/.test(instructions);
  const selectedTemplateId = recommendation.selected_template.template_id;
  if (requestedChange && selectedTemplateId && selectedTemplateId !== baseTemplateId) {
    return {
      templateId: selectedTemplateId,
      reason: `Revision requested a changed approach, so the orchestrator switched to ${recommendation.selected_template.name}.`,
      recommendation,
    };
  }

  return {
    templateId: baseTemplateId || selectedTemplateId,
    reason:
      baseTemplateId
        ? `Revision kept the current template${
            sourceConfig?.template_id ? `: ${sourceConfig.template_id}` : ""
          }, and updated the plan assumptions.`
        : selectedTemplateId
          ? `Revision selected template ${recommendation.selected_template.name}.`
          : "Revision updated the plan assumptions.",
    recommendation,
  };
}

export function parseReviseDirectives(instructions: string): ReviseDirective[] {
  const normalized = instructions.toLowerCase();
  const directives: ReviseDirective[] = [];
  const requestedParallelism = extractRequestedParallelismFromText(instructions);
  const ordinalMatch =
    normalized.match(/\b(?:step|phase|task)\s+(\d+)\b/) ||
    normalized.match(/\b(first|second|third|fourth)\s+(?:step|phase|task)\b/);
  let targetIndex: number | null = null;
  if (ordinalMatch) {
    const raw = ordinalMatch[1];
    if (raw === "first") {
      targetIndex = 0;
    } else if (raw === "second") {
      targetIndex = 1;
    } else if (raw === "third") {
      targetIndex = 2;
    } else if (raw === "fourth") {
      targetIndex = 3;
    } else {
      const parsed = Number.parseInt(raw, 10);
      targetIndex = Number.isFinite(parsed) && parsed >= 1 ? parsed - 1 : null;
    }
  }

  const asksPreparationStep =
    /\b(?:add|insert|include|prepend|start with|begin with)\b.*\b(?:research|discovery|prep|preparation|requirements|context|brief|investigation)\b/.test(
      normalized,
    ) ||
    /\b(?:research|discovery|prep|preparation|requirements|context gathering|investigation)\s+(?:step|phase|task)\b/.test(
      normalized,
    ) ||
    /\b(?:before|first|up front|upfront|initial)\b.*\b(?:research|discovery|requirements|context|brief)\b/.test(
      normalized,
    );
  if (asksPreparationStep) {
    directives.push({
      kind: "add_preparation_node",
      reason:
        targetIndex !== null
          ? `Revision requested a preparation step before step ${targetIndex + 1}.`
          : "Revision requested an upfront research or preparation step.",
      target_index: targetIndex,
    });
  }

  if (/\b(review|summary|summarize|final review|double-check)\b/.test(normalized)) {
    directives.push({
      kind: "add_review_node",
      reason: "Revision requested an explicit review or summary step.",
    });
  }
  if (requestedParallelism !== null) {
    directives.push({
      kind: "set_parallelism",
      reason:
        targetIndex !== null
          ? `Revision requested ${requestedParallelism} parallel worker(s) on step ${targetIndex + 1}.`
          : `Revision requested ${requestedParallelism} parallel worker(s).`,
      target_index: targetIndex,
      parallelism: requestedParallelism,
    });
  } else if (/\b(parallel|in parallel|concurrently|fan out)\b/.test(normalized)) {
    directives.push({
      kind: "increase_parallelism",
      reason: "Revision requested a more parallel execution shape.",
    });
  }
  if (/\b(serial|sequential|one by one|step by step)\b/.test(normalized)) {
    directives.push({
      kind: "flatten_parallelism",
      reason: "Revision requested a more sequential execution shape.",
    });
  }
  if (/\b(approve|approval|human review|sign off|sign-off)\b/.test(normalized)) {
    directives.push({
      kind: "add_approval_gate",
      reason:
        targetIndex !== null
          ? `Revision requested explicit approval on step ${targetIndex + 1}.`
          : "Revision requested explicit approval or human review.",
      target_index: targetIndex,
    });
  }
  if (
    /\b(parallel|in parallel|concurrently|fan out)\b/.test(normalized) &&
    /\b(then|after|followed by|and then)\b/.test(normalized) &&
    /\b(review|summary|summarize|merge|consolidate|wrap up)\b/.test(normalized)
  ) {
    directives.push({
      kind: "add_fanout_review_stage",
      reason: "Revision requested a fan-out stage followed by a final consolidation step.",
    });
  }

  return directives;
}

export function cloneWorkflowNode(node: WorkflowNode): WorkflowNode {
  return {
    ...node,
    allowed_skills: [...node.allowed_skills],
    config: { ...node.config },
    retry_policy: { ...node.retry_policy },
    human_input_schema: node.human_input_schema ? { ...node.human_input_schema } : null,
  };
}

export function cloneWorkflowEdge(edge: WorkflowEdge): WorkflowEdge {
  return {
    ...edge,
    condition: edge.condition ? { ...edge.condition } : null,
  };
}

export function isExecutableWorkflowNode(node: WorkflowNode): boolean {
  return node.type === "agent_task" || node.type === "tool_task";
}

export function getWorkflowRootNodeIds(template: WorkflowTemplateRecord): string[] {
  const nodeIds = new Set(template.nodes.map((node) => node.id));
  const nodesWithIncomingEdges = new Set(template.edges.map((edge) => edge.to));
  return [...nodeIds].filter((nodeId) => !nodesWithIncomingEdges.has(nodeId));
}

export function getExecutableWorkflowNodeByIndex(
  template: WorkflowTemplateRecord,
  targetIndex: number | null,
): WorkflowNode | null {
  if (targetIndex === null) {
    return null;
  }
  let executableIndex = 0;
  for (const node of template.nodes) {
    if (!isExecutableWorkflowNode(node)) {
      continue;
    }
    if (executableIndex === targetIndex) {
      return node;
    }
    executableIndex += 1;
  }
  return null;
}

export function insertPreparationNode(input: {
  template: WorkflowTemplateRecord;
  directive: Extract<ReviseDirective, { kind: "add_preparation_node" }>;
}): boolean {
  const { template, directive } = input;
  if (template.nodes.some((node) => node.id === "node_revision_preparation")) {
    return false;
  }
  const targetedNode = getExecutableWorkflowNodeByIndex(template, directive.target_index);
  const targetNodeIds =
    targetedNode !== null
      ? [targetedNode.id]
      : getWorkflowRootNodeIds(template).filter((nodeId) =>
          template.nodes.some((node) => node.id === nodeId),
        );
  const effectiveTargetNodeIds =
    targetNodeIds.length > 0
      ? targetNodeIds
      : template.nodes.length > 0
        ? [template.nodes[0].id]
        : [];
  if (effectiveTargetNodeIds.length === 0) {
    return false;
  }
  const targetNodeSet = new Set(effectiveTargetNodeIds);
  const firstTargetIndex = template.nodes.findIndex((node) => targetNodeSet.has(node.id));
  const sourceNode =
    (targetedNode || template.nodes.find((node) => targetNodeSet.has(node.id))) ??
    template.nodes.find(isExecutableWorkflowNode) ??
    null;
  const preparationNode: WorkflowNode = {
    id: "node_revision_preparation",
    name: "Revision Preparation",
    type: "agent_task",
    agent_id: sourceNode?.agent_id || "backend",
    allowed_skills: sourceNode?.allowed_skills?.length ? [...sourceNode.allowed_skills] : ["coding-agent"],
    config: {
      allowed_tools:
        isPlainObject(sourceNode?.config) && Array.isArray(sourceNode?.config.allowed_tools)
          ? [...sourceNode.config.allowed_tools]
          : ["read", "write"],
      output_contract: {
        expected_artifacts: ["preparation-brief"],
      },
    },
    retry_policy: sourceNode?.retry_policy ? { ...sourceNode.retry_policy } : { max_attempts: 1, backoff_seconds: 5 },
    timeout_seconds:
      sourceNode?.timeout_seconds || template.policy.default_timeout_seconds || 900,
    parallelism: 1,
    approval_kind: null,
    human_input_schema: null,
  };
  const insertionIndex = firstTargetIndex >= 0 ? firstTargetIndex : 0;
  template.nodes = [
    ...template.nodes.slice(0, insertionIndex),
    preparationNode,
    ...template.nodes.slice(insertionIndex),
  ];

  const incomingEdges = template.edges.filter((edge) => targetNodeSet.has(edge.to));
  const rewiredIncomingEdges = incomingEdges.map((edge) => ({
    ...edge,
    to: preparationNode.id,
    label: edge.label || "prepare",
  }));
  const preparationEdges = effectiveTargetNodeIds.map((nodeId) => ({
    from: preparationNode.id,
    to: nodeId,
    condition: null,
    label: "prepare",
  }));
  template.edges = [
    ...template.edges.filter((edge) => !targetNodeSet.has(edge.to)),
    ...rewiredIncomingEdges,
    ...preparationEdges,
  ];
  return true;
}

export function buildMutatedTemplateFromSource(input: {
  sourceTemplateId: string | null;
  latestGoal: string;
  directives: ReviseDirective[];
}): { template: WorkflowTemplateRecord | null; notes: string[] } {
  const sourceTemplate = input.sourceTemplateId ? getTemplate(input.sourceTemplateId) : null;
  if (!sourceTemplate) {
    return {
      template: null,
      notes: [],
    };
  }

  const template: WorkflowTemplateRecord = {
    ...sourceTemplate,
    nodes: sourceTemplate.nodes.map(cloneWorkflowNode),
    edges: sourceTemplate.edges.map(cloneWorkflowEdge),
    policy: {
      ...sourceTemplate.policy,
      budget_policy: { ...sourceTemplate.policy.budget_policy },
      approval_policy: { ...sourceTemplate.policy.approval_policy },
    },
    metadata: {
      ...sourceTemplate.metadata,
    },
  };
  const notes: string[] = [];

  for (const directive of input.directives) {
    if (directive.kind === "add_fanout_review_stage") {
      template.policy.max_parallel_nodes = Math.max(template.policy.max_parallel_nodes, 2);
      template.nodes = template.nodes.map((node) => ({
        ...node,
        parallelism: Math.max(node.parallelism, 2),
      }));
      if (!template.nodes.some((node) => node.id === "node_revision_review")) {
        const nodeIds = new Set(template.nodes.map((node) => node.id));
        const nodesWithOutgoingEdges = new Set(template.edges.map((edge) => edge.from));
        const terminalNodeIds = [...nodeIds].filter((nodeId) => !nodesWithOutgoingEdges.has(nodeId));
        template.nodes.push({
          id: "node_revision_review",
          name: "Revision Review",
          type: "agent_task",
          agent_id: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write"],
            output_contract: {
              expected_artifacts: ["review-note"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: template.policy.default_timeout_seconds || 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        });
        for (const nodeId of terminalNodeIds) {
          template.edges.push({
            from: nodeId,
            to: "node_revision_review",
            condition: null,
            label: "consolidate",
          });
        }
      }
      notes.push(directive.reason);
    }

    if (directive.kind === "add_preparation_node") {
      if (insertPreparationNode({ template, directive })) {
        notes.push(directive.reason);
      }
    }

    if (directive.kind === "add_review_node") {
      if (!template.nodes.some((node) => node.id === "node_revision_review")) {
        const nodeIds = new Set(template.nodes.map((node) => node.id));
        const nodesWithOutgoingEdges = new Set(template.edges.map((edge) => edge.from));
        const terminalNodeIds = [...nodeIds].filter((nodeId) => !nodesWithOutgoingEdges.has(nodeId));
        template.nodes.push({
          id: "node_revision_review",
          name: "Revision Review",
          type: "agent_task",
          agent_id: "backend",
          allowed_skills: ["coding-agent"],
          config: {
            allowed_tools: ["read", "write"],
            output_contract: {
              expected_artifacts: ["review-note"],
            },
          },
          retry_policy: {
            max_attempts: 1,
            backoff_seconds: 5,
          },
          timeout_seconds: template.policy.default_timeout_seconds || 900,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        });
        for (const nodeId of terminalNodeIds) {
          template.edges.push({
            from: nodeId,
            to: "node_revision_review",
            condition: null,
            label: "review",
          });
        }
        notes.push(directive.reason);
      }
    }

    if (directive.kind === "increase_parallelism") {
      template.policy.max_parallel_nodes = Math.max(template.policy.max_parallel_nodes, 2);
      template.nodes = template.nodes.map((node) => ({
        ...node,
        parallelism: Math.max(node.parallelism, 2),
      }));
      notes.push(directive.reason);
    }

    if (directive.kind === "set_parallelism") {
      template.policy.max_parallel_nodes = Math.max(template.policy.max_parallel_nodes, directive.parallelism);
      let executableIndex = 0;
      let parallelismApplied = false;
      template.nodes = template.nodes.map((node) => {
        if (!isExecutableWorkflowNode(node)) {
          return node;
        }
        const shouldApply =
          directive.target_index === null ? true : executableIndex === directive.target_index;
        executableIndex += 1;
        if (!shouldApply) {
          return node;
        }
        parallelismApplied = true;
        return {
          ...node,
          parallelism: directive.parallelism,
        };
      });
      if (parallelismApplied) {
        notes.push(directive.reason);
      }
    }

    if (directive.kind === "flatten_parallelism") {
      template.policy.max_parallel_nodes = 1;
      template.nodes = template.nodes.map((node) => ({
        ...node,
        parallelism: 1,
      }));
      notes.push(directive.reason);
    }

    if (directive.kind === "add_approval_gate") {
      let executableIndex = 0;
      let approvalApplied = false;
      template.nodes = template.nodes.map((node) => {
        if ((node.type !== "agent_task" && node.type !== "tool_task")) {
          return node;
        }
        const shouldApply =
          directive.target_index === null ? !approvalApplied : executableIndex === directive.target_index;
        executableIndex += 1;
        if (!shouldApply) {
          return node;
        }
        approvalApplied = true;
        return {
          ...node,
          approval_kind: node.approval_kind || "human_review",
        };
      });
      notes.push(directive.reason);
    }
  }

  template.updated_at = nowIso();
  template.metadata.revision_directives = input.directives.map((directive) => directive.kind);
  template.metadata.revision_goal = input.latestGoal;

  return {
    template,
    notes,
  };
}

export function buildConfirmationChecklist(input: {
  revision: number;
  option: "primary" | "alternative";
  templateName: string;
  candidatePlan: { compiled_nodes: Array<{ status?: string }>; frontier?: string[] };
  validation: { passed: boolean; warnings: string[]; details?: Array<{ category?: string }> };
}) {
  const warningDetails = Array.isArray(input.validation.details) ? input.validation.details : [];
  const hasRequiredInputRisk = warningDetails.some((detail) => detail.category === "required_input");
  const hasRegistryRisk = warningDetails.some((detail) => detail.category === "registry");
  return {
    revision: input.revision,
    option: input.option,
    template_name: input.templateName,
    node_count: input.candidatePlan.compiled_nodes.length,
    ready_frontier_count: Array.isArray(input.candidatePlan.frontier)
      ? input.candidatePlan.frontier.length
      : input.candidatePlan.compiled_nodes.filter((node) => node.status === "ready").length,
    validation_passed: input.validation.passed,
    warning_count: input.validation.warnings.length,
    has_required_input_risk: hasRequiredInputRisk,
    has_registry_risk: hasRegistryRisk,
  };
}

export async function createSessionPlanMessages(input: {
  sessionId: string;
  session: SessionRecord;
  latestGoal: string;
  templateId: string;
  inputs: Record<string, unknown>;
  priorPlanCount: number;
  previousPlanCard: SessionMessageRecord | null;
  recommendation: Awaited<ReturnType<typeof recommendTemplate>>;
  explanationPrefix?: string | null;
  templateOverride?: WorkflowTemplateRecord | null;
  selectedOption?: "primary" | "alternative";
  sourceRevision?: number | null;
  sourceOption?: "primary" | "alternative" | null;
}) {
  const templateForPlan = input.templateOverride || getTemplate(input.templateId);
  if (!templateForPlan) {
    throw new Error("TEMPLATE_NOT_FOUND");
  }
  if (templateForPlan.status !== "published") {
    throw new Error("TEMPLATE_NOT_PUBLISHED");
  }

  const primaryTemplateId = templateForPlan.template_id;
  const primaryTemplateName = templateForPlan.name || primaryTemplateId;
  const plannerOptions = resolveSessionPlannerInvocationOptions(input.session);
  const candidateRun: PlannerCandidatePlanRequest = {
    intent: input.latestGoal,
    template_id: primaryTemplateId,
    inputs: input.inputs,
  };
  const candidatePlan =
    input.templateOverride
      ? {
          candidate_plan: compileRunPlan(
            {
              run_id: "candidate_run",
              template_id: templateForPlan.template_id,
              template_version: templateForPlan.version,
              workspace_id: templateForPlan.workspace_scope,
              requested_by: "planner",
              intent: input.latestGoal,
              status: "draft",
              current_summary: "Candidate run plan generated",
              waiting_reason: null,
              blocked_reason: null,
              started_at: null,
              finished_at: null,
              last_event_id: null,
              created_at: nowIso(),
              updated_at: nowIso(),
              inputs: input.inputs,
              proposal_id: null,
            },
            templateForPlan,
          ),
          validation: validateRunRequestForTemplate(candidateRun, templateForPlan),
        }
      : await generateCandidatePlan(candidateRun, plannerOptions);
  const planDiff = buildPlanRevisionDiff(input.previousPlanCard, {
    template_id: primaryTemplateId,
    candidate_plan: candidatePlan.candidate_plan,
    validation: candidatePlan.validation,
  });
  const template = templateForPlan;
  const revision = input.priorPlanCount + 1;
  const summary =
    candidatePlan.validation.passed
      ? `Recommended ${candidatePlan.candidate_plan.compiled_nodes.length} step(s) with ${primaryTemplateName}.`
      : `Recommended ${primaryTemplateName} with ${candidatePlan.validation.warnings.length} warning(s).`;
  const primaryRecommendation =
    input.recommendation?.candidates.find((candidate) => candidate.template_id === primaryTemplateId) || null;
  const recommendationReason =
    input.explanationPrefix ||
    primaryRecommendation?.reason ||
    input.recommendation?.selected_template.reason ||
    (template ? `Using template ${template.name}.` : `Using template ${primaryTemplateName}.`);
  const alternativeCandidates = input.recommendation
    ? input.recommendation.candidates.filter((candidate) => candidate.template_id !== primaryTemplateId)
    : [];
  const alternativeSummary =
    alternativeCandidates.length > 0
      ? `Alternative templates: ${alternativeCandidates
          .slice(0, 3)
          .map((candidate) => candidate.name)
          .join(", ")}.`
      : "";
  const alternativeCandidate = alternativeCandidates[0] || null;
  const alternativeTemplate =
    alternativeCandidate?.template_id ? getTemplate(alternativeCandidate.template_id) : null;
  const alternativePlan =
    alternativeTemplate && alternativeTemplate.status === "published"
      ? await generateCandidatePlan({
          intent: input.latestGoal,
          template_id: alternativeTemplate.template_id,
          inputs: input.inputs,
        }, plannerOptions)
      : null;

  const planSummary =
    candidatePlan.validation.passed
      ? `I mapped the task into ${candidatePlan.candidate_plan.compiled_nodes.length} executable step(s) using ${primaryTemplateName}.`
      : `I mapped the task onto ${primaryTemplateName}, but the current route still carries ${candidatePlan.validation.warnings.length} warning(s).`;
  const textMessage = appendSessionMessage({
    sessionId: input.sessionId,
    role: "orchestrator",
    kind: "text",
    content: {
      text: `${planSummary} ${recommendationReason}${alternativeSummary ? ` ${alternativeSummary}` : ""}`,
      template_id: primaryTemplateId,
      template_name: primaryTemplateName,
      recommendation: input.recommendation,
    },
  });
  const planCard = appendSessionMessage({
    sessionId: input.sessionId,
    role: "system",
    kind: "plan_card",
    content: {
      revision,
      option: "primary",
      intent: input.latestGoal,
      template_id: primaryTemplateId,
      template_name: primaryTemplateName,
      recommendation: input.recommendation,
      candidate_plan: candidatePlan.candidate_plan,
      validation: candidatePlan.validation,
      inputs: input.inputs,
      diff: planDiff,
      confirmation_checklist: buildConfirmationChecklist({
        revision,
        option: "primary",
        templateName: primaryTemplateName,
        candidatePlan: candidatePlan.candidate_plan,
        validation: candidatePlan.validation,
      }),
    },
  });
  const primaryExecutionTemplateId =
    resolveExecutionTemplateIdFromDraftTemplate(templateForPlan) ||
    input.recommendation?.selected_template.template_id ||
    primaryTemplateId;
  const primaryPlanOption: PlannerPlanOptionContent = {
    source: "primary" as const,
    template_id: primaryTemplateId,
    execution_template_id: primaryExecutionTemplateId,
    template_name: primaryTemplateName,
    recommendation_reason:
      primaryRecommendation?.reason ||
      input.recommendation?.selected_template.reason ||
      (template ? `Using template ${template.name}.` : `Using template ${primaryTemplateName}.`),
    recommendation_evidence:
      primaryRecommendation?.evidence ||
      input.recommendation?.selected_template.evidence ||
      undefined,
    candidate_plan: candidatePlan.candidate_plan,
    validation: candidatePlan.validation,
    confirmation_checklist: buildConfirmationChecklist({
      revision,
      option: "primary",
      templateName: primaryTemplateName,
      candidatePlan: candidatePlan.candidate_plan,
      validation: candidatePlan.validation,
    }),
  };
  const alternativePlanOption: PlannerPlanOptionContent | null = alternativePlan
      ? {
        source: "alternative" as const,
        template_id: alternativeTemplate?.template_id || alternativeCandidate?.template_id || "",
        execution_template_id: alternativeTemplate?.template_id || alternativeCandidate?.template_id || "",
        template_name:
          alternativeTemplate?.name || alternativeCandidate?.name || alternativeCandidate?.template_id || "Alternative",
        recommendation_reason: alternativeCandidate?.reason || "Alternative recommendation.",
        recommendation_evidence: alternativeCandidate?.evidence || undefined,
        candidate_plan: alternativePlan.candidate_plan,
        validation: alternativePlan.validation,
        confirmation_checklist: buildConfirmationChecklist({
          revision,
          option: "alternative",
          templateName:
            alternativeTemplate?.name || alternativeCandidate?.name || alternativeCandidate?.template_id || "Alternative",
          candidatePlan: alternativePlan.candidate_plan,
          validation: alternativePlan.validation,
        }),
      }
    : null;
  const comparisonRationale = buildPlanOptionComparisonRationale({
    primaryTemplateName,
    primaryValidation: candidatePlan.validation,
    primaryPlan: candidatePlan.candidate_plan,
    primaryRecommendationReason:
      primaryRecommendation?.reason ||
      input.recommendation?.selected_template.reason ||
      null,
    primaryRecommendationEvidence:
      primaryRecommendation?.evidence ||
      input.recommendation?.selected_template.evidence ||
      null,
    alternativeTemplateName:
      alternativeTemplate?.name || alternativeCandidate?.name || alternativeCandidate?.template_id || null,
    alternativeValidation: alternativePlan?.validation || null,
    alternativePlan: alternativePlan?.candidate_plan || null,
    alternativeRecommendationReason: alternativeCandidate?.reason || null,
    alternativeRecommendationEvidence: alternativeCandidate?.evidence || null,
  });
  if (comparisonRationale) {
    primaryPlanOption.comparison_rationale = comparisonRationale;
    if (alternativePlanOption) {
      alternativePlanOption.comparison_rationale = comparisonRationale;
    }
  }
  const planOptionsCard = appendSessionMessage({
    sessionId: input.sessionId,
    role: "system",
    kind: "plan_options_card",
    content: {
      revision,
      intent: input.latestGoal,
      inputs: input.inputs,
      selected_option: input.selectedOption || "primary",
      source_revision: input.sourceRevision ?? null,
      source_option: input.sourceOption ?? null,
      primary: primaryPlanOption,
      alternative: alternativePlanOption,
    },
  });

  return {
    candidatePlan,
    textMessage,
    planCard,
    planOptionsCard,
    summary,
  };
}

export function appendSessionMessage(input: {
  sessionId: string;
  role: SessionMessageRecord["role"];
  kind: SessionMessageRecord["kind"];
  content: Record<string, unknown>;
  linkedRunId?: string | null;
  linkedNodeRunId?: string | null;
  createdAt?: string;
}): SessionMessageRecord {
  const session = getSession(input.sessionId);
  const message = createSessionMessage({
    session_id: input.sessionId,
    role: input.role,
    kind: input.kind,
    content: session && input.role === "orchestrator" ? resolveWebCitations(session, input.content) : input.content,
    created_at: input.createdAt,
    linked_run_id: input.linkedRunId,
    linked_node_run_id: input.linkedNodeRunId,
  });
  publishDurableSessionMessage(message);
  return message;
}

export function publishDurableSessionMessage(message: SessionMessageRecord): void {
  const session = getSession(message.session_id);
  appendConversationEvent({
    workspaceId: session?.workspace_id || "default",
    sessionId: message.session_id,
    type: "conversation.workspace_updated",
    payload: {
      type: "conversation.workspace_updated",
      session_id: message.session_id,
      message_id: message.message_id,
      message_kind: message.kind,
      role: message.role,
      updated_at: message.created_at,
    },
    idempotencyKey: `conversation.workspace_updated:${message.message_id}`,
  });
}

export function updateSessionFromRun(sessionId: string, runId: string, runStatus: string): void {
  const session = getSession(sessionId);
  if (!session) {
    return;
  }

  const metadata = getSessionMetadataObject(session);
  const handledRunIds = Array.isArray(metadata.conversation_run_completion_ids)
    ? metadata.conversation_run_completion_ids.filter((value): value is string => typeof value === "string")
    : [];
  let effectiveRunStatus = runStatus;
  if (["completed", "failed", "cancelled"].includes(runStatus) && !handledRunIds.includes(runId)) {
    const run = getRun(runId);
    const deliverables = listArtifacts(runId).filter((artifact) => artifact.type === "deliverable");
    const latestUserText = [...listSessionMessages(sessionId)]
      .reverse()
      .find((message) => message.role === "user" && message.kind === "text")?.content.text;
    const usesChinese = typeof latestUserText === "string" && /[\u3400-\u9fff]/u.test(latestUserText);
    if (runStatus === "completed" && deliverables.length) {
      const links = deliverables.map((artifact) =>
        `[${artifact.name}](${runtimeArtifactDownloadUri(runId, artifact.artifact_id)})`
      ).join(usesChinese ? "、" : ", ");
      appendSessionMessage({
        sessionId,
        role: "orchestrator",
        kind: "text",
        content: {
          text: usesChinese ? `任务已完成，真实文件已经生成：${links}` : `The task completed and the verified files are ready: ${links}`,
          deliverable_status: "returned",
          source_run_id: runId,
        },
        linkedRunId: runId,
      });
    } else if (runStatus === "completed" && metadata.latest_orchestrator_intent === "artifact_worker_required") {
      effectiveRunStatus = "waiting_human";
      appendSessionMessage({
        sessionId,
        role: "orchestrator",
        kind: "text",
        content: {
          text: usesChinese
            ? "Artifact Worker 已结束，但没有在约定输出目录中生成可验证文件。本轮仍未完成，请检查 Worker 日志后重试。"
            : "The Artifact Worker finished without a verifiable file in its output directory. This task remains incomplete; inspect the Worker logs and retry.",
          deliverable_status: "missing",
          source_run_id: runId,
        },
        linkedRunId: runId,
      });
    } else if (runStatus === "failed") {
      appendSessionMessage({
        sessionId,
        role: "orchestrator",
        kind: "text",
        content: {
          text: usesChinese
            ? `任务执行失败：${run?.blocked_reason || run?.waiting_reason || run?.current_summary || "Runtime Worker failed."}`
            : `Task execution failed: ${run?.blocked_reason || run?.waiting_reason || run?.current_summary || "Runtime Worker failed."}`,
          deliverable_status: "failed",
          source_run_id: runId,
        },
        linkedRunId: runId,
      });
    }
    session.metadata = {
      ...metadata,
      conversation_run_completion_ids: [...handledRunIds, runId],
    };
  }

  const activeRunIds = new Set(session.active_run_ids);
  if (["completed", "failed", "cancelled"].includes(runStatus)) {
    activeRunIds.delete(runId);
  } else {
    activeRunIds.add(runId);
  }
  session.latest_run_id = runId;
  session.active_run_ids = [...activeRunIds];
  const previousSessionStatus = session.status;
  const nextSessionStatus =
    effectiveRunStatus === "waiting_human"
      ? "waiting_human"
      : effectiveRunStatus === "running" || effectiveRunStatus === "queued"
        ? "running"
        : effectiveRunStatus === "completed"
          ? "completed"
          : effectiveRunStatus === "failed"
            ? "failed"
            : effectiveRunStatus === "cancelled"
              ? "cancelled"
              : "ready_to_run";
  // A late projection callback must never reopen a settled Session. The
  // current run may already have been finalized by the conversation/DAG
  // path, while an older Runtime callback is still being delivered.
  if (isTerminalStatus(SESSION_LIFECYCLE, previousSessionStatus) && nextSessionStatus !== previousSessionStatus) {
    return;
  }
  session.status = nextSessionStatus;
  session.updated_at = nowIso();
  syncSessionWorkingState(sessionId, session);
  saveSession(session);
}

export function refreshSessionsLinkedToRun(runId: string, runStatus: string): void {
  for (const sessionId of getSessionIdsLinkedToRun(runId)) {
    updateSessionFromRun(sessionId, runId, runStatus);
  }
}
