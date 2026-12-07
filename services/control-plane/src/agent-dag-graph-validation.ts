// Pure normalization and graph-topology validation for Agent DAGs and Teams.
import { randomUUID } from "node:crypto";
import {
  AGENT_DAG_LIFECYCLE,
  AGENT_TASK_LIFECYCLE,
  parseLifecycleStatus,
} from "@my-mate/shared-types/domain-lifecycle";
import { normalizeResearchAcceptance } from "./agent-research-acceptance.js";
import { normalizeAgentBindingSnapshot } from "./agent-runtime-store.js";
import type {
  AgentDagEdge,
  AgentDagNode,
  AgentDagRecord,
  AgentRole,
  AgentTeamMember,
  AgentTeamRecord,
} from "./types.js";
import { assertSchemaValid, validateAgentDag } from "./validators.js";

function uniqueStrings(items: unknown): string[] {
  return Array.isArray(items)
    ? [...new Set(items.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))]
    : [];
}

export const DEFAULT_AGENT_TEAM_POLICY: AgentTeamRecord["policy"] = {
  max_concurrency: 3,
  max_delegation_depth: 1,
  max_total_agent_runs: 24,
  max_total_tool_rounds: 256,
  max_runtime_seconds: 7_200,
  max_cost_usd: null,
  cost_action: "confirm",
  require_reviewer: false,
  cancel_children_on_parent_cancel: true,
};

export function normalizeAgentTeamPolicy(value: Partial<AgentTeamRecord["policy"]> | null | undefined): AgentTeamRecord["policy"] {
  const source = { ...DEFAULT_AGENT_TEAM_POLICY, ...(value || {}) };
  const maxCost = source.max_cost_usd == null || !Number.isFinite(Number(source.max_cost_usd))
    ? null
    : Math.max(0, Number(source.max_cost_usd));
  return {
    ...source,
    max_concurrency: Math.max(1, Math.min(32, Math.floor(Number(source.max_concurrency) || DEFAULT_AGENT_TEAM_POLICY.max_concurrency))),
    max_delegation_depth: Math.max(0, Math.min(8, Math.floor(Number(source.max_delegation_depth) || 0))),
    max_total_agent_runs: Math.max(1, Math.min(1_000, Math.floor(Number(source.max_total_agent_runs) || DEFAULT_AGENT_TEAM_POLICY.max_total_agent_runs))),
    max_total_tool_rounds: Math.max(1, Math.min(100_000, Math.floor(Number(source.max_total_tool_rounds) || DEFAULT_AGENT_TEAM_POLICY.max_total_tool_rounds))),
    max_runtime_seconds: Math.max(60, Math.min(604_800, Math.floor(Number(source.max_runtime_seconds) || DEFAULT_AGENT_TEAM_POLICY.max_runtime_seconds))),
    max_total_tokens: source.max_total_tokens == null
      ? undefined
      : Math.max(1, Math.min(10_000_000, Math.floor(Number(source.max_total_tokens) || 1))),
    max_cost_usd: maxCost,
    cost_action: source.cost_action === "downgrade" || source.cost_action === "stop" ? source.cost_action : "confirm",
    require_reviewer: source.require_reviewer === true,
    cancel_children_on_parent_cancel: source.cancel_children_on_parent_cancel !== false,
  };
}

export function normalizeAgentTeamRecord(team: AgentTeamRecord): AgentTeamRecord {
  return { ...team, policy: normalizeAgentTeamPolicy(team.policy) };
}

export function normalizeAgentTeamMember(value: AgentTeamMember): AgentTeamMember {
  const roles: AgentRole[] = ["orchestrator", "supervisor", "worker", "reviewer", "specialist"];
  return {
    member_id: value.member_id?.trim() || `member_${randomUUID()}`,
    agent_id: value.agent_id.trim(),
    agent_version: Number.isInteger(value.agent_version) && Number(value.agent_version) > 0 ? value.agent_version : null,
    role: roles.includes(value.role) ? value.role : "worker",
    capability_tags: uniqueStrings(value.capability_tags),
    required: value.required === true,
  };
}

export function normalizeDagNode(node: AgentDagNode): AgentDagNode {
  return {
    ...node,
    objective: typeof node.objective === "string" ? node.objective : undefined,
    output_contract: node.output_contract && typeof node.output_contract === "object" && !Array.isArray(node.output_contract)
      ? node.output_contract
      : undefined,
    status: parseLifecycleStatus(AGENT_TASK_LIFECYCLE, node.status),
    binding_snapshot: normalizeAgentBindingSnapshot(node.binding_snapshot),
    kind: node.kind || (node.role === "reviewer" ? "reviewer" : "agent_task"),
    join_policy: node.join_policy || "all",
    join_quorum: Number.isInteger(node.join_quorum) && Number(node.join_quorum) > 0 ? Number(node.join_quorum) : null,
    condition: node.condition || null,
    state_input: node.state_input || {},
    state_output: Array.isArray(node.state_output) ? node.state_output : [],
    human_gate: node.human_gate || null,
    loop: node.loop || null,
    retry_policy: {
      max_attempts: Number.isInteger(node.retry_policy?.max_attempts) && node.retry_policy.max_attempts > 0
        ? Math.min(10, node.retry_policy.max_attempts)
        : 1,
      backoff_seconds: Number.isInteger(node.retry_policy?.backoff_seconds) && node.retry_policy.backoff_seconds >= 0
        ? Math.min(300, node.retry_policy.backoff_seconds)
        : 0,
    },
  };
}

export function normalizeDagEdge(edge: AgentDagEdge): AgentDagEdge {
  return {
    ...edge,
    edge_id: edge.edge_id?.trim() || `edge_${randomUUID()}`,
    from_node_id: edge.from_node_id?.trim() || "",
    from_port: edge.from_port?.trim().toLowerCase() || "success",
    to_node_id: edge.to_node_id?.trim() || "",
    to_port: edge.to_port?.trim().toLowerCase() || "input",
    condition: edge.condition && typeof edge.condition === "object" && !Array.isArray(edge.condition) ? edge.condition : null,
    label: edge.label?.trim() || null,
    priority: Number.isInteger(edge.priority) ? edge.priority : 0,
    metadata: edge.metadata || {},
  };
}

export function normalizeDagRecord(dag: AgentDagRecord): AgentDagRecord {
  const normalized: AgentDagRecord = {
    ...dag,
    policy: normalizeAgentTeamPolicy(dag.policy),
    research_acceptance: dag.research_acceptance ? normalizeResearchAcceptance(dag.research_acceptance) : dag.research_acceptance,
    workspace_binding_id:
      typeof dag.workspace_binding_id === "string" && dag.workspace_binding_id.trim()
        ? dag.workspace_binding_id.trim()
        : null,
    status: parseLifecycleStatus(AGENT_DAG_LIFECYCLE, dag.status),
    orchestrator_binding: normalizeAgentBindingSnapshot(dag.orchestrator_binding),
    nodes: (dag.nodes || []).map(normalizeDagNode),
    edges: (dag.edges || []).map(normalizeDagEdge),
    state_schema: dag.state_schema || {},
    state: dag.state || {},
    state_revision: Number.isInteger(dag.state_revision) ? dag.state_revision : 0,
    budget_usage: {
      agent_runs: Math.max(0, Number(dag.budget_usage?.agent_runs || 0)),
      tool_rounds: Math.max(0, Number(dag.budget_usage?.tool_rounds || 0)),
      runtime_seconds: Math.max(0, Number(dag.budget_usage?.runtime_seconds || 0)),
      tokens: Math.max(0, Number(dag.budget_usage?.tokens || 0)),
      ...(typeof dag.budget_usage?.node_tokens === "number" ? { node_tokens: Math.max(0, dag.budget_usage.node_tokens) } : {}),
      ...(typeof dag.budget_usage?.coordination_tokens === "number" ? { coordination_tokens: Math.max(0, dag.budget_usage.coordination_tokens) } : {}),
      ...(typeof dag.budget_usage?.aggregation_tokens === "number" ? { aggregation_tokens: Math.max(0, dag.budget_usage.aggregation_tokens) } : {}),
      estimated_cost_usd: Math.max(0, Number(dag.budget_usage?.estimated_cost_usd || 0)),
      cost_status: dag.budget_usage?.cost_status === "complete" || dag.budget_usage?.cost_status === "partial" || dag.budget_usage?.cost_status === "unavailable"
        ? dag.budget_usage.cost_status
        : "legacy_aggregate",
    },
  };
  assertSchemaValid(validateAgentDag, normalized, "AgentDag");
  return normalized;
}

/**
 * Runtime DAGs can be created by more than the proposal compiler, so graph
 * validity must be enforced at the durable write boundary as well. Traverse
 * both legacy depends_on links and explicit route edges; either representation
 * can otherwise leave a runner with an unschedulable frontier forever.
 */
export function assertAgentDagGraphAcyclic(dag: Pick<AgentDagRecord, "nodes" | "edges">): void {
  const adjacency = new Map<string, Set<string>>();
  for (const node of dag.nodes) adjacency.set(node.node_id, new Set());
  for (const node of dag.nodes) {
    for (const dependency of node.depends_on) {
      adjacency.get(dependency)?.add(node.node_id);
    }
  }
  for (const edge of dag.edges) adjacency.get(edge.from_node_id)?.add(edge.to_node_id);

  const colors = new Map<string, 0 | 1 | 2>();
  for (const root of adjacency.keys()) {
    if (colors.get(root) === 2) continue;
    const stack: Array<{ nodeId: string; entered: boolean }> = [{ nodeId: root, entered: false }];
    while (stack.length) {
      const frame = stack.pop()!;
      const color = colors.get(frame.nodeId) || 0;
      if (frame.entered) {
        colors.set(frame.nodeId, 2);
        continue;
      }
      if (color === 1) {
        throw Object.assign(new Error(`Agent DAG contains a dependency cycle at ${frame.nodeId}.`), {
          code: "agent_dag_cycle",
          node_id: frame.nodeId,
        });
      }
      if (color === 2) continue;
      colors.set(frame.nodeId, 1);
      stack.push({ nodeId: frame.nodeId, entered: true });
      for (const next of adjacency.get(frame.nodeId) || []) {
        if (colors.get(next) === 1) {
          throw Object.assign(new Error(`Agent DAG contains a dependency cycle at ${next}.`), {
            code: "agent_dag_cycle",
            node_id: next,
          });
        }
        if (colors.get(next) !== 2) stack.push({ nodeId: next, entered: false });
      }
    }
  }
}

export function assertAgentDagReworkPolicies(dag: Pick<AgentDagRecord, "nodes" | "edges">): void {
  const byId = new Map(dag.nodes.map((node) => [node.node_id, node]));
  const ancestors = (nodeId: string) => {
    const result = new Set<string>();
    const pending = [nodeId];
    while (pending.length) {
      const current = pending.pop()!;
      const dependencies = [
        ...(byId.get(current)?.depends_on || []),
        ...dag.edges.filter((edge) => edge.to_node_id === current).map((edge) => edge.from_node_id),
      ];
      for (const dependency of dependencies) {
        if (!result.has(dependency)) {
          result.add(dependency);
          pending.push(dependency);
        }
      }
    }
    return result;
  };
  for (const node of dag.nodes) {
    const policy = node.rework;
    if (!policy) continue;
    const returnNode = byId.get(policy.return_to_node_id);
    const returnAncestors = ancestors(policy.return_to_node_id);
    if (!["agent_task", "reviewer", "review_loop", "human_gate"].includes(node.kind)
      || !returnNode || !["agent_task", "reviewer", "review_loop"].includes(returnNode.kind)
      || returnNode.node_id !== node.node_id && !ancestors(node.node_id).has(returnNode.node_id)
      || policy.allowed_target_node_ids.some((target) => !returnAncestors.has(target) || !["agent_task", "subworkflow"].includes(byId.get(target)?.kind || ""))
      || Boolean(policy.target_node_ids_path) !== Boolean(policy.allowed_target_node_ids.length)) {
      throw Object.assign(new Error(`Node ${node.node_id} has a business rework policy outside its execution scope.`), { code: "agent_dag_rework_invalid" });
    }
  }
}
