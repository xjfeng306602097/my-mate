import { getAgentDag } from "./agent-orchestration-store.js";
import { getConfirmedProposalForAgentDag } from "./dag-proposal-store.js";
import { dagDefinitionFromWorkflowTemplate, validateDagDefinition } from "./orchestration-protocol.js";
import { createTemplate } from "./template-store.js";
import { isPlainObject } from "./utils.js";
import type {
  AgentDagNode,
  AgentDagRecord,
  CreateTemplateRequest,
  DagDefinition,
  DagDefinitionNode,
  TemplatePolicy,
  WorkflowEdge,
  WorkflowNode,
  WorkflowTemplateRecord,
} from "./types.js";

export type TemplatePromotionErrorCode =
  | "dag_not_found"
  | "dag_not_completed"
  | "dag_nodes_not_settled"
  | "definition_not_found"
  | "template_roundtrip_mismatch";

export class TemplatePromotionError extends Error {
  constructor(readonly code: TemplatePromotionErrorCode, message: string) {
    super(message);
    this.name = "TemplatePromotionError";
  }
}

/**
 * Inverse of the `nodeKind` mapping used by `dagDefinitionFromWorkflowTemplate`.
 * Human gates use `human_input` rather than `approval`: the forward path
 * overwrites `config.human_gate` for `approval` nodes, which would drop the
 * gate's prompt, editable paths and auto-resume settings.
 */
const NODE_TYPE_BY_KIND: Record<DagDefinitionNode["kind"], string> = {
  agent_task: "agent_task",
  reviewer: "agent_task",
  human_gate: "human_input",
  condition: "condition",
  fanout: "fanout",
  foreach: "foreach",
  branch: "branch",
  join: "join",
  combine: "reducer",
  repeat_until: "repeat_until",
  review_loop: "review_loop",
  wait: "wait",
  subworkflow: "subworkflow",
  end: "end",
};

const DEFAULT_TIMEOUT_SECONDS = 900;
const BUDGET_CEILING_KEYS = [
  "max_total_agent_runs",
  "max_total_tool_rounds",
  "max_runtime_seconds",
  "max_total_tokens",
  "max_cost_usd",
  "max_delegation_depth",
] as const;

export interface PromoteDagToTemplateInput {
  workspaceId: string;
  dagId: string;
  name?: string;
  description?: string;
  templateId?: string;
}

/** A DAG is only worth fixing as a process when it ran to a clean finish. */
export function assertDagPromotable(dag: Pick<AgentDagRecord, "dag_id" | "status" | "nodes">): void {
  if (dag.status !== "completed") {
    throw new TemplatePromotionError("dag_not_completed", `DAG ${dag.dag_id} is ${dag.status}; only a completed DAG can become a template.`);
  }
  const unsettled = dag.nodes.filter((node) => node.status !== "completed" && node.status !== "skipped");
  if (unsettled.length || !dag.nodes.some((node) => node.status === "completed")) {
    throw new TemplatePromotionError(
      "dag_nodes_not_settled",
      `DAG ${dag.dag_id} has nodes that did not complete: ${unsettled.map((node) => node.node_id).join(", ") || "none completed"}.`,
    );
  }
}

function runNodeFor(dag: Pick<AgentDagRecord, "nodes">, node: DagDefinitionNode): AgentDagNode | null {
  return dag.nodes.find((item) => (item.definition_node_id ?? item.node_id) === node.node_id) ?? null;
}

function workflowNodeFrom(dag: Pick<AgentDagRecord, "nodes">, node: DagDefinitionNode, defaultTimeout: number): WorkflowNode {
  const run = runNodeFor(dag, node);
  const hasAgent = node.agent_selector !== null;
  // Pin what actually ran and passed, not what the planner originally asked for.
  const agentId = hasAgent ? run?.binding_snapshot?.agent_id ?? node.agent_selector?.agent_id ?? null : null;
  const agentVersion = hasAgent ? run?.binding_snapshot?.agent_version ?? node.agent_selector?.agent_version ?? null : null;
  // Objectives and free-form acceptance/test instructions belong to this run.
  // Carrying them into reuse can demand an old result (for example a 409 when
  // the new request has matching versions). The forward path regenerates the
  // stage contract from the new request; structured routing and schemas remain.
  const config: Record<string, unknown> = {
    allowed_tools: node.allowed_tools,
    input_contract: node.input_contract,
    output_contract: node.output_contract,
    join_policy: node.join_policy,
    join_quorum: node.join_quorum,
    condition: node.condition,
    state_input: node.state_input,
    state_output: node.state_output,
    autonomy_mode: node.autonomy_mode,
    max_tool_rounds: node.max_tool_rounds,
    reviewer_node_id: node.reviewer_node_id,
  };
  if (node.human_gate) config.human_gate = node.human_gate;
  if (node.kind === "reviewer") config.agent_role = "reviewer";
  if (node.loop) config.loop = node.loop;
  if (node.rework) config.rework = node.rework;
  // Inferred stage labels are descriptive. Only an authored role is a capability requirement on reuse.
  const requiredRole = node.metadata.required_role ?? (isPlainObject(node.metadata.workflow_config)
    ? node.metadata.workflow_config.planner_node_role : null);
  if (typeof requiredRole === "string" && requiredRole.trim()) config.planner_node_role = requiredRole;
  return {
    id: node.node_id,
    name: node.name,
    type: NODE_TYPE_BY_KIND[node.kind],
    agent_id: agentId,
    agent_version: agentVersion,
    allowed_skills: node.allowed_skills,
    config,
    retry_policy: node.retry_policy,
    timeout_seconds: node.max_runtime_seconds ?? defaultTimeout,
    parallelism: 1,
    approval_kind: null,
    human_input_schema: node.human_gate?.input_schema ?? null,
  };
}

/**
 * Models that actually ran each node, as a suggestion only. They live in
 * metadata rather than on the nodes: a node-level model_requirement outranks
 * whatever the user later picks in Review plan. Model names only, no connection
 * ids, because exported templates cross Workspace boundaries.
 */
function modelHintsFrom(dag: Pick<AgentDagRecord, "nodes">, definition: DagDefinition): Record<string, { model: string }> {
  const hints: Record<string, { model: string }> = {};
  for (const node of definition.nodes) {
    if (!node.agent_selector) continue;
    const model = runNodeFor(dag, node)?.binding_snapshot?.model;
    if (typeof model === "string" && model) hints[node.node_id] = { model };
  }
  return hints;
}

/** Pure conversion; no store access. Everything run-specific stays out of the template. */
export function buildTemplateRequestFromDag(input: {
  dag: Pick<AgentDagRecord, "dag_id" | "session_id" | "nodes" | "policy" | "updated_at">;
  definition: DagDefinition;
  proposalId?: string | null;
  name?: string;
  description?: string;
  templateId?: string;
}): CreateTemplateRequest {
  const { dag, definition } = input;
  const policySource = { ...dag.policy, ...definition.policy } as Record<string, unknown>;
  // The compiled DAG's policy is what actually ran; the definition only holds the planner's request.
  const maxParallel = Number(dag.policy?.max_concurrency ?? policySource.max_parallel_nodes);
  // The template schema rejects unknown policy keys, so the run's ceilings are
  // recorded under budget_policy rather than spread into the policy itself.
  const budgetPolicy = Object.fromEntries(
    BUDGET_CEILING_KEYS.flatMap((key) => (policySource[key] === undefined || policySource[key] === null ? [] : [[key, policySource[key]]])),
  );
  const policy: TemplatePolicy = {
    max_parallel_nodes: Number.isInteger(maxParallel) && maxParallel > 0 ? maxParallel : 1,
    default_timeout_seconds: Number.isInteger(policySource.max_runtime_seconds) ? Number(policySource.max_runtime_seconds) : DEFAULT_TIMEOUT_SECONDS,
    budget_policy: budgetPolicy,
    approval_policy: {},
  };
  const edges: WorkflowEdge[] = definition.edges.map((edge) => ({
    from: edge.from_node_id,
    to: edge.to_node_id,
    from_port: edge.from_port,
    to_port: edge.to_port,
    condition: edge.condition,
    label: edge.label,
  }));
  return {
    ...(input.templateId ? { template_id: input.templateId } : {}),
    name: input.name?.trim() || definition.title,
    description: input.description?.trim() || definition.title,
    input_schema: {
      type: "object",
      properties: { objective: { type: "string", description: "What this run should accomplish." } },
      required: ["objective"],
    },
    policy,
    nodes: definition.nodes.map((node) => workflowNodeFrom(dag, node, policy.default_timeout_seconds)),
    edges,
    metadata: {
      state_schema: definition.state_schema,
      model_hints: modelHintsFrom(dag, definition),
      promoted_from: {
        dag_id: dag.dag_id,
        session_id: dag.session_id,
        proposal_id: input.proposalId ?? null,
        definition_id: definition.definition_id,
        source_objective: definition.objective,
        completed_at: dag.updated_at,
      },
    },
  };
}

function structureOf(definition: DagDefinition): string {
  return JSON.stringify(
    definition.nodes
      .map((node) => [node.node_id, node.kind, [...node.depends_on].sort()])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
}

/**
 * Instantiate the draft the same way a real reuse would and require the DAG
 * topology to survive. A template that cannot reproduce the run it came from
 * would silently run a different process.
 */
export function assertTemplateRoundTrip(request: CreateTemplateRequest, original: DagDefinition): void {
  const timestamp = new Date().toISOString();
  const transient: WorkflowTemplateRecord = {
    template_id: request.template_id ?? "promotion-dry-run",
    version: 1,
    name: request.name,
    status: "draft",
    description: request.description,
    workspace_scope: request.workspace_scope ?? "default",
    input_schema: request.input_schema,
    policy: request.policy,
    nodes: request.nodes,
    edges: request.edges,
    metadata: request.metadata ?? {},
    created_at: timestamp,
    updated_at: timestamp,
    published_at: null,
  };
  const rebuilt = dagDefinitionFromWorkflowTemplate({ template: transient, objective: original.objective });
  validateDagDefinition(rebuilt, { allowUnassignedAgentSelectors: true });
  if (structureOf(rebuilt) !== structureOf(original)) {
    throw new TemplatePromotionError(
      "template_roundtrip_mismatch",
      "The template does not reproduce the completed DAG's node kinds and dependencies.",
    );
  }
}

/** Creates a draft only. Publishing stays on the governed template path. */
export function promoteDagToTemplateDraft(input: PromoteDagToTemplateInput): WorkflowTemplateRecord {
  const dag = getAgentDag(input.workspaceId, input.dagId);
  if (!dag) throw new TemplatePromotionError("dag_not_found", `DAG ${input.dagId} was not found.`);
  assertDagPromotable(dag);
  const proposal = getConfirmedProposalForAgentDag(dag.session_id, dag.dag_id);
  if (!proposal?.dag_definition) {
    throw new TemplatePromotionError("definition_not_found", `DAG ${dag.dag_id} has no confirmed definition to promote.`);
  }
  const request = buildTemplateRequestFromDag({
    dag,
    definition: proposal.dag_definition,
    proposalId: proposal.proposal_id,
    name: input.name,
    description: input.description,
    templateId: input.templateId,
  });
  assertTemplateRoundTrip(request, proposal.dag_definition);
  return createTemplate(request);
}
