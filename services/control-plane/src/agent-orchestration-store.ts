import { randomUUID } from "node:crypto";
import { compileResearchAcceptance, normalizeResearchAcceptance } from "./agent-research-acceptance.js";
import { getSession } from "./session-store.js";
import { listSessionMessages } from "./session-message-store.js";
import { recordSessionLifecycleMarker } from "./lifecycle-tracing.js";
import { appendAuditEvent } from "./audit-store.js";
import { effectiveAgentTaskTools, prepareAgentTaskFileContract } from "./agent-task-file-contract.js";
import { assertDependencySelectionScope, dependencySelections, inheritedDependencySelections } from "./agent-dependency-contract.js";
import { taskOutputTokenBudget, taskToolRoundBudget } from "./agent-task-execution-policy.js";
import path from "node:path";
import {
  AGENT_DAG_GATES_DIR,
  AGENT_DAG_STATE_EDITS_DIR,
  AGENT_DAGS_DIR,
  AGENT_MESSAGES_DIR,
  AGENT_RESULTS_DIR,
  AGENT_TASKS_DIR,
  AGENT_TEAMS_DIR,
} from "./config.js";
import { getJsonStorageBackend, runJsonStorageTransaction } from "./storage-backend.js";
import type {
  AgentArtifactReference,
  AgentAutonomyMode,
  AgentBindingSnapshot,
  AgentDagCondition,
  AgentDagEdge,
  AgentDagGateRecord,
  AgentDagJoinPolicy,
  AgentDagLoopConfig,
  AgentDagNode,
  AgentDagRecord,
  AgentDagRetryPlan,
  AgentDagStateMapping,
  AgentDagStateEditRecord,
  AgentHumanGateConfig,
  AgentMessageEnvelope,
  AgentMessageType,
  AgentResultRecord,
  RetryPolicy,
  AgentRole,
  AgentTaskRecord,
  AgentTeamMember,
  AgentTeamRecord,
  AgentVersionRecord,
} from "./types.js";
import { isPlainObject, nowIso, slugify } from "./utils.js";
import { getAgentRun, getAgentVersion, getPublishedAgentVersion, listAgentDefinitions, listAgentRuns, normalizeAgentBindingSnapshot, saveAgentRun } from "./agent-runtime-store.js";
import { getLatestTaskCheckpoint } from "./task-checkpoint-store.js";
import { getConversationTurnLease, isConversationTurnLeaseActive } from "./conversation-turn-lease-store.js";
import { listConversationActions } from "./conversation-action-store.js";
import { appendAgentDagEvent } from "./agent-dag-event-store.js";
import { reconcileDispatchedAgentDagBudgetReservations } from "./agent-dag-budget-store.js";
import {
  acquireAgentDagLease,
  assertAgentDagLeaseFence,
  getAgentDagFencingToken,
  getAgentDagLease,
  reclaimExpiredAgentDagLease,
  releaseAgentDagLease,
  requestAgentDagCancellation,
} from "./agent-dag-lease-store.js";
import { reviewerOutputContract } from "./agent-reviewer-contract.js";
import { runtimeNodeStatePath } from "./dag-definition-runtime-adapter.js";
import { isConsumableAgentResult } from "./agent-result-contract.js";
import { agentRolesCompatible } from "./agent-role-policy.js";
import {
  AGENT_DAG_LIFECYCLE,
  AGENT_TASK_LIFECYCLE,
  assertLifecycleTransition,
  parseLifecycleStatus,
} from "@my-mate/shared-types/domain-lifecycle";
import { assertSchemaValid, validateAgentDag, validateAgentTask } from "./validators.js";
import { normalizeWorkspacePathScope } from "./workspace-scope-policy.js";
import { listAllPrimaryAgentDags, listPrimaryAgentDagGates, listPrimaryAgentDags, listPrimaryAgentMessages, listPrimaryAgentResults, listPrimaryAgentTasks, readPrimaryAgentDag, readPrimaryAgentDagGate, readPrimaryAgentTask, updatePrimaryAgentResultVerification, withWorkflowRuntimeRelationalTransaction, writePrimaryAgentDag, writePrimaryAgentDagAndTask, writePrimaryAgentDagGate, writePrimaryAgentMessage, writePrimaryAgentResult, writePrimaryAgentTask } from "./relational/workflow/primary-store.js";
import { listPrimaryAgentTeams, readPrimaryAgentTeam, writePrimaryAgentTeam } from "./relational/registry/primary-store.js";
import { readPrimaryStateEdit } from "./relational/workflow/legacy-primary-store.js";

const storage = () => getJsonStorageBackend();
const target = (dir: string, id: string) => path.join(dir, `${encodeURIComponent(id)}.json`);
const scopedTarget = (dir: string, workspaceId: string, id: string) => path.join(dir, encodeURIComponent(workspaceId), `${encodeURIComponent(id)}.json`);
const unique = (items: unknown): string[] => Array.isArray(items)
  ? [...new Set(items.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))]
  : [];

function write<T>(file: string, value: T): T { storage().writeJson(file, value); return value; }
function read<T>(file: string): T | null { return storage().exists(file) ? storage().readJson<T>(file) : null; }
function autonomyRank(mode: AgentAutonomyMode): number { return mode === "review_first" ? 0 : mode === "assisted" ? 1 : 2; }
function lowerAutonomy(left: AgentAutonomyMode, right: AgentAutonomyMode): AgentAutonomyMode { return autonomyRank(left) <= autonomyRank(right) ? left : right; }

type TerminalEvidence = {
  agent_run_id: string;
  node_id: string;
  execution_generation: number;
};

function matchesTerminalEvidence(input: {
  task: AgentTaskRecord;
  nodeId: string;
  evidence?: TerminalEvidence;
}): boolean {
  const evidence = input.evidence;
  if (!evidence || input.task.assigned_agent_run_id !== evidence.agent_run_id || input.task.node_id !== input.nodeId) return false;
  const run = getAgentRun(evidence.agent_run_id);
  return Boolean(
    run &&
    run.workspace_id === input.task.workspace_id &&
    run.workflow_run_id === input.task.dag_id &&
    run.node_run_id === input.nodeId &&
    ["completed", "failed", "cancelled"].includes(run.status) &&
    Boolean(run.finished_at) &&
    Number(run.metadata.execution_generation || 0) === evidence.execution_generation,
  );
}

function isReattachableRuntimeWorkerReceipt(dag: AgentDagRecord, node: AgentDagNode, run: ReturnType<typeof listAgentRuns>[number]): boolean {
  const generation = Number(node.metadata.execution_generation || 0);
  const binding = run.metadata.dispatch_binding;
  if (!Number.isInteger(generation) || generation < 1 || !isPlainObject(binding)) return false;
  const required = ["reservation_id", "agent_run_id", "child_session_id", "checkpoint_id", "runtime_job_id", "runtime_run_id", "runtime_node_run_id", "provider_request_key"];
  if (required.some((key) => typeof binding[key] !== "string" || !String(binding[key]).trim())) return false;
  return binding.execution_boundary === "runtime-worker" &&
    run.metadata.execution_boundary === "runtime-worker" &&
    binding.reservation_id === `dag_budget_${dag.dag_id}_${node.node_id}_${generation}` &&
    binding.agent_run_id === run.agent_run_id &&
    binding.child_session_id === run.session_id &&
    Number(binding.execution_generation) === generation;
}

function isReattachableInProcessCheckpoint(node: AgentDagNode, run: ReturnType<typeof listAgentRuns>[number], workspaceId: string): boolean {
  // A durable checkpoint identifies progress, not the execution authority
  // that produced it. Unknown and legacy boundaries must therefore remain
  // receipt-review work instead of being replayed by this process.
  if (run.metadata.execution_boundary !== "control-plane-in-process" || !run.session_id) return false;
  if (Number(run.metadata.execution_generation || 0) !== Number(node.metadata.execution_generation || 0)) return false;
  if (listConversationActions(run.session_id).some((action) =>
    (action.status === "running" || action.status === "unknown") && action.recovery_policy?.side_effects !== "none",
  )) return false;
  const checkpoint = getLatestTaskCheckpoint(run.session_id, workspaceId);
  return checkpoint?.status === "in_progress" || checkpoint?.status === "resumable" || checkpoint?.status === "completed";
}

function normalizeDagNode(node: AgentDagNode): AgentDagNode {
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

function normalizeDagEdge(edge: AgentDagEdge): AgentDagEdge {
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

function normalizeDagRecord(dag: AgentDagRecord): AgentDagRecord {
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
  const byId = new Map(dag.nodes.map(node => [node.node_id, node]));
  const ancestors = (nodeId: string) => {
    const result = new Set<string>();
    const pending = [nodeId];
    while (pending.length) {
      const current = pending.pop()!;
      const dependencies = [...(byId.get(current)?.depends_on || []), ...dag.edges.filter(edge => edge.to_node_id === current).map(edge => edge.from_node_id)];
      for (const dependency of dependencies) if (!result.has(dependency)) { result.add(dependency); pending.push(dependency); }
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
      || policy.allowed_target_node_ids.some(target => !returnAncestors.has(target) || !["agent_task", "subworkflow"].includes(byId.get(target)?.kind || ""))
      || Boolean(policy.target_node_ids_path) !== Boolean(policy.allowed_target_node_ids.length)) {
      throw Object.assign(new Error(`Node ${node.node_id} has a business rework policy outside its execution scope.`), { code: "agent_dag_rework_invalid" });
    }
  }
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

function normalizeAgentTeamPolicy(value: Partial<AgentTeamRecord["policy"]> | null | undefined): AgentTeamRecord["policy"] {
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

function normalizeAgentTeamRecord(team: AgentTeamRecord): AgentTeamRecord {
  return { ...team, policy: normalizeAgentTeamPolicy(team.policy) };
}

function normalizeMember(value: AgentTeamMember): AgentTeamMember {
  const roles: AgentRole[] = ["orchestrator", "supervisor", "worker", "reviewer", "specialist"];
  return {
    member_id: value.member_id?.trim() || `member_${randomUUID()}`,
    agent_id: value.agent_id.trim(),
    agent_version: Number.isInteger(value.agent_version) && Number(value.agent_version) > 0 ? value.agent_version : null,
    role: roles.includes(value.role) ? value.role : "worker",
    capability_tags: unique(value.capability_tags),
    required: value.required === true,
  };
}

export function upsertAgentTeam(input: {
  workspaceId: string;
  teamId?: string;
  name: string;
  description?: string;
  orchestratorMemberId: string;
  reviewerMemberIds?: string[];
  members: AgentTeamMember[];
  policy?: Partial<AgentTeamRecord["policy"]>;
  metadata?: Record<string, unknown>;
}): AgentTeamRecord {
  const teamId = slugify(input.teamId || input.name) || `team_${randomUUID()}`;
  const file = scopedTarget(AGENT_TEAMS_DIR, input.workspaceId, teamId);
  const current = read<AgentTeamRecord>(file);
  const members = input.members.map(normalizeMember);
  if (new Set(members.map((item) => item.member_id)).size !== members.length) {
    throw Object.assign(new Error("Agent Team member ids must be unique."), { code: "agent_team_member_duplicate" });
  }
  const orchestrators = members.filter((item) => item.role === "orchestrator");
  if (!members.length || orchestrators.length !== 1 || orchestrators[0]?.member_id !== input.orchestratorMemberId) {
    throw Object.assign(new Error("Agent Team requires one declared orchestrator member."), { code: "agent_team_orchestrator_required" });
  }
  for (const member of members) {
    const version = member.agent_version
      ? getAgentVersion(member.agent_id, member.agent_version, input.workspaceId)
      : getPublishedAgentVersion(member.agent_id, input.workspaceId);
    if (!version) throw Object.assign(new Error(`Agent Team member ${member.agent_id} has no usable published version.`), { code: "agent_team_member_unavailable" });
    if (version.role !== member.role) {
      throw Object.assign(new Error(`Agent Team member ${member.agent_id} is ${version.role}, not ${member.role}.`), { code: "agent_team_member_role_mismatch" });
    }
    member.agent_version = version.version;
  }
  const reviewerIds = unique(input.reviewerMemberIds).filter((id) => members.some((item) => item.member_id === id && item.role === "reviewer"));
  if (unique(input.reviewerMemberIds).length !== reviewerIds.length) {
    throw Object.assign(new Error("Every declared reviewer must reference a reviewer Team member."), { code: "agent_team_reviewer_invalid" });
  }
  const policy = normalizeAgentTeamPolicy(input.policy);
  const timestamp = nowIso();
  const record: AgentTeamRecord = {
    team_id: teamId,
    workspace_id: input.workspaceId,
    name: input.name.trim().slice(0, 160),
    description: input.description?.trim().slice(0, 2_000) || "",
    orchestrator_member_id: input.orchestratorMemberId,
    reviewer_member_ids: reviewerIds,
    members,
    policy,
    status: "active",
    metadata: input.metadata || current?.metadata || {},
    created_at: current?.created_at || timestamp,
    updated_at: timestamp,
  };
  writePrimaryAgentTeam(record as unknown as Record<string, unknown>);
  return write(file, record);
}

export function listAgentTeams(workspaceId: string): AgentTeamRecord[] {
  const primary = listPrimaryAgentTeams(workspaceId);
  if (primary) return (primary as unknown as AgentTeamRecord[]).map(normalizeAgentTeamRecord);
  return storage().listJsonFiles(path.join(AGENT_TEAMS_DIR, encodeURIComponent(workspaceId)))
    .map((file) => storage().readJson<AgentTeamRecord>(file))
    .map(normalizeAgentTeamRecord)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function ensureDefaultExecutionPolicy(
  workspaceId: string,
  options: { isVersionReady?: (version: AgentVersionRecord) => boolean } = {},
): AgentTeamRecord | null {
  const existing = listAgentTeams(workspaceId);
  if (existing.length) return existing.find((item) => item.team_id === "default-execution-policy") || null;
  const definitions = listAgentDefinitions(workspaceId).filter((item) => item.status === "active" && item.metadata.task_scoped !== true);
  const versions = definitions.flatMap((definition) => {
    const version = getPublishedAgentVersion(definition.agent_id, workspaceId);
    return version && (!options.isVersionReady || options.isVersionReady(version)) ? [{ definition, version }] : [];
  });
  const orchestrator = versions.find((item) => item.version.role === "orchestrator") || null;
  const worker = ["backend", "research-analyst", "content-writer"].map((id) => versions.find((item) => item.definition.agent_id === id)).find(Boolean)
    || versions.find((item) => item.version.role === "worker" || item.version.role === "specialist")
    || null;
  const reviewer = versions.find((item) => item.version.role === "reviewer") || null;
  if (!orchestrator || !worker) return null;
  const members: AgentTeamMember[] = [
    { member_id: "main", agent_id: orchestrator.definition.agent_id, agent_version: orchestrator.version.version, role: "orchestrator", capability_tags: ["planning", "delegation", "synthesis"], required: true },
    { member_id: "worker", agent_id: worker.definition.agent_id, agent_version: worker.version.version, role: worker.version.role, capability_tags: ["execution"], required: true },
  ];
  if (reviewer) members.push({ member_id: "reviewer", agent_id: reviewer.definition.agent_id, agent_version: reviewer.version.version, role: "reviewer", capability_tags: ["quality", "verification"], required: true });
  return upsertAgentTeam({
    workspaceId,
    teamId: "default-execution-policy",
    name: "Default execution policy",
    description: "Recommended bounded policy for Main Agent delegation, parallel execution, and optional Reviewer verification.",
    orchestratorMemberId: "main",
    reviewerMemberIds: reviewer ? ["reviewer"] : [],
    members,
    policy: { max_concurrency: 3, max_delegation_depth: 2, max_total_agent_runs: 24, max_total_tool_rounds: 256, max_runtime_seconds: 7_200, require_reviewer: Boolean(reviewer), cancel_children_on_parent_cancel: true },
    metadata: { bundled: true, auto_created: true },
  });
}
export function getAgentTeam(workspaceId: string, teamId: string): AgentTeamRecord | null {
  const primary = readPrimaryAgentTeam(teamId);
  const team = primary === undefined ? read<AgentTeamRecord>(scopedTarget(AGENT_TEAMS_DIR, workspaceId, teamId)) : (primary as unknown as AgentTeamRecord | null);
  return team ? normalizeAgentTeamRecord(team) : null;
}

export function createAgentDag(input: {
  workspaceId: string;
  sessionId: string;
  workspaceBindingId?: string | null;
  sourceMessageId?: string | null;
  researchSourceRequest?: string;
  declaredResearchScopes?: { scopes?: unknown; scope_dimension?: unknown } | null;
  idempotencyKey: string;
  teamId?: string | null;
  title: string;
  objective: string;
  executionContract?: AgentDagRecord["execution_contract"];
  orchestratorBinding: AgentBindingSnapshot;
  parentDagId?: string | null;
  delegationDepth?: number;
  policy?: Partial<AgentTeamRecord["policy"]>;
  stateSchema?: Record<string, unknown>;
  initialState?: Record<string, unknown>;
  createdBy: string;
}): AgentDagRecord {
  const duplicate = listAgentDags(input.workspaceId, input.sessionId).find((item) => item.idempotency_key === input.idempotencyKey);
  if (duplicate) return duplicate;
  const team = input.teamId ? getAgentTeam(input.workspaceId, input.teamId) : null;
  const depth = Math.max(0, Math.floor(input.delegationDepth || 0));
  const policy = normalizeAgentTeamPolicy({ ...(team?.policy || DEFAULT_AGENT_TEAM_POLICY), ...(input.policy || {}) });
  if (depth > policy.max_delegation_depth) throw Object.assign(new Error("Maximum Agent delegation depth exceeded."), { code: "agent_delegation_depth_exceeded" });
  const timestamp = nowIso();
  const dag: AgentDagRecord = {
    schema_version: 1,
    dag_id: `agent_dag_${randomUUID()}`,
    workspace_id: input.workspaceId,
    session_id: input.sessionId,
    workspace_binding_id: input.workspaceBindingId?.trim() || null,
    source_message_id: input.sourceMessageId || null,
    idempotency_key: input.idempotencyKey,
    team_id: team?.team_id || null,
    title: input.title.trim().slice(0, 160),
    objective: input.objective.trim().slice(0, 32_000),
    research_acceptance: compileResearchAcceptance(input.researchSourceRequest ?? (input.sourceMessageId
      ? String(listSessionMessages(input.sessionId).find(message => message.message_id === input.sourceMessageId && message.role === "user")?.content.text || input.objective)
      : getSession(input.sessionId)?.current_goal || input.objective), input.declaredResearchScopes),
    execution_contract: input.executionContract || null,
    status: "draft",
    orchestrator_binding: input.orchestratorBinding,
    parent_dag_id: input.parentDagId || null,
    delegation_depth: depth,
    nodes: [],
    edges: [],
    state_schema: input.stateSchema || {},
    state: input.initialState || {},
    state_revision: 0,
    policy,
    budget_usage: { agent_runs: 0, tool_rounds: 0, runtime_seconds: 0, tokens: 0, estimated_cost_usd: 0, cost_status: "unavailable" },
    revision: 1,
    created_by: input.createdBy,
    created_at: timestamp,
    updated_at: timestamp,
  };
  return saveAgentDag(dag);
}

export function saveAgentDag(dag: AgentDagRecord, options: {
  recovery?: boolean;
  fork?: boolean;
  terminalEvidence?: TerminalEvidence[];
  /** Narrow historical repair: requeue one completed Reviewer without replaying its completed targets. */
  historicalReviewRepair?: boolean;
  historicalConditionRepair?: boolean;
  stateEditId?: string;
  fence?: { lease_id: string; fencing_token: number };
} = {}): AgentDagRecord {
  const normalized = normalizeDagRecord(dag);
  const targetFile = scopedTarget(AGENT_DAGS_DIR, normalized.workspace_id, normalized.dag_id);
  const relationalPrevious = readPrimaryAgentDag(normalized.workspace_id, normalized.dag_id);
  const previousRaw = relationalPrevious === undefined ? read<AgentDagRecord>(targetFile) : relationalPrevious;
  if (previousRaw?.research_acceptance) normalized.research_acceptance = normalizeResearchAcceptance(structuredClone(previousRaw.research_acceptance));
  const latestFencingToken = getAgentDagFencingToken(normalized.workspace_id, normalized.dag_id);
  const previousToken = Number(previousRaw?.lease_fencing_token || 0);
  const incomingToken = Number(normalized.lease_fencing_token || 0);
  // Once a lease is active it owns every DAG mutation, including the initial
  // ready -> running transition. Checking the lease independently of the
  // previous persisted status closes the unfenced transition window.
  const currentLease = getAgentDagLease(normalized.workspace_id, normalized.dag_id);
  const activeRunningLease = currentLease?.status === "active" && Date.parse(currentLease.expires_at) > Date.now();
  if (activeRunningLease && !options.fence && (normalized.status === "running" || previousRaw?.status === "running")) {
    throw Object.assign(new Error("An active Agent DAG can only be changed by its fenced lease owner."), {
      code: "agent_dag_fence_required",
    });
  }
  if (options.fence) {
    const validFence = assertAgentDagLeaseFence({
      workspace_id: normalized.workspace_id,
      dag_id: normalized.dag_id,
      lease_id: options.fence.lease_id,
      fencing_token: options.fence.fencing_token,
    });
    if (!validFence) {
      throw Object.assign(new Error("Agent DAG execution lease was fenced by a newer owner."), { code: "agent_dag_lease_fenced" });
    }
    if (Math.max(previousToken, latestFencingToken) > options.fence.fencing_token) {
      throw Object.assign(new Error("Agent DAG write was rejected because a newer lease generation already persisted state."), { code: "agent_dag_lease_fenced" });
    }
    normalized.lease_fencing_token = options.fence.fencing_token;
  } else if (incomingToken > 0 && latestFencingToken > incomingToken) {
    throw Object.assign(new Error("Agent DAG write was rejected because it belongs to an older execution lease generation."), {
      code: "agent_dag_lease_fenced",
    });
  } else if (previousRaw?.lease_fencing_token) {
    normalized.lease_fencing_token = previousRaw.lease_fencing_token;
  }
  if (previousRaw) {
    const previous = normalizeDagRecord(previousRaw);
    // A stale Runner can persist its task projection before a newer Runner's
    // DAG write becomes visible. When the durable task is already successful,
    // its terminal status is authoritative for the mirrored DAG node; repair
    // the stale failure before lifecycle validation instead of rejecting the
    // whole DAG write as an impossible mismatch.
    for (const node of normalized.nodes) {
      const task = getAgentTask(normalized.workspace_id, node.task_id);
      if (task && ["completed", "skipped"].includes(task.status) &&
        ["failed", "blocked", "cancelled"].includes(node.status)) {
        node.status = task.status;
        node.metadata = { ...node.metadata, stale_runner_reconciled_at: nowIso() };
      }
    }
    const previousNodes = new Map(previous.nodes.map((node) => [node.node_id, node]));
    const changedNodeIds = normalized.nodes.filter((node) => previousNodes.get(node.node_id)?.status !== node.status).map((node) => node.node_id);
    const repairedNode = changedNodeIds.length === 1 ? normalized.nodes.find((node) => node.node_id === changedNodeIds[0]) : null;
    const historicalReviewRepair = options.historicalReviewRepair === true &&
      Boolean(options.fence && assertAgentDagLeaseFence({ workspace_id: normalized.workspace_id, dag_id: normalized.dag_id, ...options.fence })) &&
      previous.status === "completed" && normalized.status === "ready" &&
      repairedNode?.role === "reviewer" && previousNodes.get(repairedNode.node_id)?.status === "completed" && repairedNode.status === "queued";
    const historicalConditionRepair = options.historicalConditionRepair === true &&
      Boolean(options.fence && assertAgentDagLeaseFence({ workspace_id: normalized.workspace_id, dag_id: normalized.dag_id, ...options.fence })) &&
      normalized.status === "paused" && repairedNode?.status === "queued" &&
      planSkippedHumanApprovalEndRepair(previous)?.node_id === repairedNode.node_id;
    const primaryEdit = options.stateEditId ? readPrimaryStateEdit<AgentDagStateEditRecord>(normalized.workspace_id, options.stateEditId) : null;
    const edit = primaryEdit === undefined && options.stateEditId
      ? read<AgentDagStateEditRecord>(scopedTarget(AGENT_DAG_STATE_EDITS_DIR, normalized.workspace_id, options.stateEditId)) : primaryEdit;
    const reviewedStateEdit = Boolean(options.fence && edit && ["pending", "approved"].includes(edit.status) &&
      edit.workspace_id === normalized.workspace_id && edit.dag_id === normalized.dag_id &&
      edit.expected_state_revision === previous.state_revision && normalized.state_revision === previous.state_revision + 1 &&
      JSON.stringify(previous.state) === JSON.stringify(edit.before_state) && JSON.stringify(normalized.state) === JSON.stringify(edit.proposed_state) &&
      previous.status === "completed" && normalized.status === "ready" &&
      changedNodeIds.every(id => edit.affected_nodes.includes(id) && normalized.nodes.find(node => node.node_id === id)?.status === "queued"));
    if (!historicalReviewRepair && !historicalConditionRepair && !reviewedStateEdit) assertLifecycleTransition(AGENT_DAG_LIFECYCLE, previous.status, normalized.status, options);
    for (const node of normalized.nodes) {
      const previousNode = previousNodes.get(node.node_id);
      const repairedReviewer = historicalReviewRepair && previousNode?.role === "reviewer" && previousNode.status === "completed" && node.status === "queued";
      const reworkGate = typeof node.metadata.rework_gate_id === "string" ? getAgentDagGate(normalized.workspace_id, node.metadata.rework_gate_id) : null;
      const businessReworkPause = Boolean(options.fence && node.rework && previousNode?.status === "completed" && node.status === "blocked"
        && reworkGate?.status === "pending" && reworkGate.category === "business_rework"
        && reworkGate.dag_id === normalized.dag_id && reworkGate.node_id === node.node_id && reworkGate.task_id === node.task_id);
      const task = getAgentTask(normalized.workspace_id, node.task_id);
      const terminalEvidenceRepair = Boolean(
        options.recovery &&
        previousNode &&
        !["completed", "skipped", "failed", "cancelled"].includes(previousNode.status) &&
        ["completed", "skipped", "failed", "cancelled"].includes(node.status) &&
        matchesTerminalEvidence({
          task: task || {
            task_id: node.task_id,
            workspace_id: normalized.workspace_id,
            dag_id: normalized.dag_id,
            node_id: node.node_id,
            assigned_agent_run_id: null,
          } as AgentTaskRecord,
          nodeId: node.node_id,
          evidence: options.terminalEvidence?.find((item) => item.node_id === node.node_id),
        }),
      );
      if (previousNode && !businessReworkPause && !repairedReviewer && !terminalEvidenceRepair && !(options.fork && previousNode.status === "queued" && node.status === "completed")) {
        assertLifecycleTransition(AGENT_TASK_LIFECYCLE, previousNode.status, node.status, options);
      }
    }
  }
  for (const node of normalized.nodes) {
    // Dynamic fan-out stages a new task mirror before the expanded DAG can
    // create its relational node row. During that narrow topology update the
    // relational-primary reader correctly returns null, so validate against
    // the staged mirror and project it immediately after the DAG write.
    const task = getAgentTask(normalized.workspace_id, node.task_id)
      || read<AgentTaskRecord>(scopedTarget(AGENT_TASKS_DIR, normalized.workspace_id, node.task_id));
    if (!task || task.dag_id !== normalized.dag_id || task.node_id !== node.node_id) {
      throw Object.assign(new Error(`Agent DAG node ${node.node_id} has no matching AgentTask.`), {
        code: "agent_dag_task_reference_mismatch",
      });
    }
    if (task.status !== node.status) {
      throw Object.assign(new Error(`Agent DAG node ${node.node_id} and AgentTask status differ (node=${node.status}, task=${task.status}).`), {
        code: "agent_dag_task_status_mismatch",
      });
    }
    if (task.assigned_agent_run_id) {
      const agentRun = getAgentRun(task.assigned_agent_run_id);
      if (!agentRun || agentRun.workspace_id !== normalized.workspace_id || agentRun.workflow_run_id !== normalized.dag_id || agentRun.node_run_id !== node.node_id) {
        throw Object.assign(new Error(`AgentTask ${task.task_id} has an invalid AgentRun assignment.`), {
          code: "agent_task_run_reference_mismatch",
        });
      }
    }
  }
  const nodeIds = new Set(normalized.nodes.map((node) => node.node_id));
  const edgeIds = new Set<string>();
  for (const edge of normalized.edges) {
    if (!edge.edge_id || edgeIds.has(edge.edge_id)) {
      throw Object.assign(new Error("Every Agent DAG edge requires a unique edge_id."), { code: "agent_dag_edge_duplicate" });
    }
    edgeIds.add(edge.edge_id);
    if (!nodeIds.has(edge.from_node_id) || !nodeIds.has(edge.to_node_id) || edge.from_node_id === edge.to_node_id) {
      throw Object.assign(new Error(`Agent DAG edge ${edge.edge_id} has invalid endpoints.`), { code: "agent_dag_edge_invalid" });
    }
  }
  assertAgentDagGraphAcyclic(normalized);
  assertAgentDagReworkPolicies(normalized);
  writePrimaryAgentDag(normalized);
  for (const node of normalized.nodes) {
    const task = getAgentTask(normalized.workspace_id, node.task_id)
      || read<AgentTaskRecord>(scopedTarget(AGENT_TASKS_DIR, normalized.workspace_id, node.task_id));
    if (task) writePrimaryAgentTask(normalizeAgentTask(task));
  }
  return write(targetFile, normalized);
}
export function getAgentDag(workspaceId: string, dagId: string): AgentDagRecord | null {
  const relational = readPrimaryAgentDag(workspaceId, dagId);
  if (relational !== undefined) return relational ? normalizeDagRecord(relational) : null;
  const dag = read<AgentDagRecord>(scopedTarget(AGENT_DAGS_DIR, workspaceId, dagId));
  return dag ? normalizeDagRecord(dag) : null;
}
export function listAgentDags(workspaceId: string, sessionId?: string): AgentDagRecord[] {
  const relational = listPrimaryAgentDags(workspaceId);
  if (relational !== undefined) return relational.filter((item) => !sessionId || item.session_id === sessionId).map(normalizeDagRecord).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return storage().listJsonFiles(path.join(AGENT_DAGS_DIR, encodeURIComponent(workspaceId)))
    .map((file) => storage().readJson<AgentDagRecord>(file))
    .filter((item) => !sessionId || item.session_id === sessionId)
    .map(normalizeDagRecord)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

export function listAllAgentDags(): AgentDagRecord[] {
  const relational = listAllPrimaryAgentDags();
  if (relational !== undefined) return relational.map(normalizeDagRecord).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return storage().listDirs(AGENT_DAGS_DIR)
    .flatMap((workspaceDir) => storage().listJsonFiles(workspaceDir))
    .map((file) => normalizeDagRecord(storage().readJson<AgentDagRecord>(file)))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

export function removeAgentDagDraft(workspaceId: string, dagId: string): void {
  const dag = getAgentDag(workspaceId, dagId);
  if (!dag) return;
  if (dag.status === "running" || dag.status === "completed") {
    throw Object.assign(new Error("A running or completed Agent DAG cannot be rolled back."), { code: "agent_dag_rollback_forbidden" });
  }
  for (const node of dag.nodes) {
    storage().removeJson(scopedTarget(AGENT_TASKS_DIR, workspaceId, node.task_id));
  }
  const messageDir = path.join(AGENT_MESSAGES_DIR, encodeURIComponent(workspaceId), encodeURIComponent(dagId));
  for (const file of storage().listJsonFiles(messageDir)) storage().removeJson(file);
  storage().removeJson(scopedTarget(AGENT_DAGS_DIR, workspaceId, dagId));
}

export function addAgentDagTask(input: {
  dag: AgentDagRecord;
  name: string;
  objective: string;
  binding: AgentBindingSnapshot;
  role?: AgentRole;
  dependsOn?: string[];
  parentTaskId?: string | null;
  expectedOutput?: Record<string, unknown>;
  acceptanceCriteria?: string[];
  verificationSteps?: string[];
  context?: Record<string, unknown>;
  requestedAutonomy?: AgentAutonomyMode;
  allowedTools?: string[];
  maxToolRounds?: number;
  maxRuntimeSeconds?: number;
  idempotencyKey: string;
  reviewerNodeId?: string | null;
  kind?: AgentDagNode["kind"];
  joinPolicy?: AgentDagJoinPolicy;
  joinQuorum?: number | null;
  condition?: AgentDagCondition | null;
  stateInput?: Record<string, string>;
  stateOutput?: AgentDagStateMapping[];
  humanGate?: AgentHumanGateConfig | null;
  loop?: AgentDagLoopConfig | null;
  retryPolicy?: RetryPolicy;
  requiresUpstreamEvidence?: boolean;
  partialResultPolicy?: "allow" | "forbid";
  purpose?: "work" | "synthesis" | "verification" | "integration";
  finalAggregate?: boolean;
}): { dag: AgentDagRecord; task: AgentTaskRecord; node: AgentDagNode } {
  const existing = input.dag.nodes.find((node) => {
    const task = getAgentTask(input.dag.workspace_id, node.task_id);
    return task?.idempotency_key === input.idempotencyKey;
  });
  if (existing) return { dag: input.dag, task: getAgentTask(input.dag.workspace_id, existing.task_id)!, node: existing };
  if (["running", "completed", "cancelled"].includes(input.dag.status)) {
    throw Object.assign(new Error("Agent DAG nodes can only be edited before execution or during recovery."), { code: "agent_dag_not_editable" });
  }
  if (input.dag.nodes.length >= input.dag.policy.max_total_agent_runs) throw Object.assign(new Error("Agent DAG run budget exceeded."), { code: "agent_run_budget_exceeded" });
  const parentTask = input.parentTaskId ? getAgentTask(input.dag.workspace_id, input.parentTaskId) : null;
  if (input.parentTaskId && (!parentTask || parentTask.dag_id !== input.dag.dag_id)) {
    throw Object.assign(new Error("Parent Agent Task must belong to the same DAG."), { code: "agent_parent_task_invalid" });
  }
  const dependencies = unique(input.dependsOn);
  const knownNodeIds = new Set(input.dag.nodes.map((node) => node.node_id));
  if (dependencies.some((nodeId) => !knownNodeIds.has(nodeId))) {
    throw Object.assign(new Error("Every Agent DAG dependency must reference an existing node."), { code: "agent_dag_dependency_invalid" });
  }
  const requestedRole = input.role || input.binding.agent_role;
  if (!agentRolesCompatible(requestedRole, input.binding.agent_role)) {
    throw Object.assign(new Error(`DAG role ${requestedRole} does not match bound Agent role ${input.binding.agent_role}.`), { code: "agent_role_binding_mismatch" });
  }
  const role = input.binding.agent_role;
  const kind = role === "reviewer" ? "reviewer" : input.kind || "agent_task";
  if (kind === "reviewer" && role !== "reviewer") {
    throw Object.assign(new Error("Reviewer DAG nodes must bind an Agent with the reviewer role."), { code: "agent_reviewer_binding_required" });
  }
  const requiresUpstreamEvidence = input.requiresUpstreamEvidence === true || kind === "reviewer";
  if (requiresUpstreamEvidence && dependencies.length === 0) {
    throw Object.assign(new Error(`${input.name} requires upstream execution evidence, but has no dependencies.`), {
      code: "agent_node_entry_evidence_missing",
    });
  }
  const depth = parentTask ? parentTask.depth + 1 : input.dag.delegation_depth + 1;
  if (depth > input.dag.policy.max_delegation_depth) throw Object.assign(new Error("Maximum Agent delegation depth exceeded."), { code: "agent_delegation_depth_exceeded" });
  const parentTasks: AgentTaskRecord[] = [];
  for (let ancestor = parentTask; ancestor; ancestor = ancestor.parent_task_id ? getAgentTask(input.dag.workspace_id, ancestor.parent_task_id) : null) parentTasks.unshift(ancestor);
  const fileContract = prepareAgentTaskFileContract({
    ...input, orchestratorBinding: input.dag.orchestrator_binding, parentTasks,
    acceptanceCriteria: input.acceptanceCriteria,
    verificationSteps: input.verificationSteps,
  });
  const { effectiveTools, bindingScope: bindingWorkspaceScope } = fileContract;
  const selections = [...dependencySelections(fileContract.expectedOutput.required_source_inclusions),
    ...inheritedDependencySelections(input.context?.context_inheritance)];
  assertDependencySelectionScope(selections, dependencies.flatMap((nodeId) => {
    const dependency = input.dag.nodes.find((node) => node.node_id === nodeId)!;
    return [nodeId, ...(dependency.definition_node_id ? [dependency.definition_node_id] : [])];
  }));
  if (selections.length && !effectiveTools.includes("agent_dependency_result_read")) {
    throw Object.assign(new Error("Selected dependency context requires dependency reader permission."), { code: "agent_capability_gap" });
  }
  const requestedAutonomy = input.requestedAutonomy || "assisted";
  const autonomy = lowerAutonomy(lowerAutonomy(requestedAutonomy, input.binding.autonomy_ceiling), parentTask?.permission_ceiling.autonomy_mode || input.dag.orchestrator_binding.autonomy_ceiling);
  const timestamp = nowIso();
  const previousDagStatus = input.dag.status;
  const nodeId = `node_${randomUUID()}`;
  const executionPurpose = input.purpose || (role === "reviewer" || kind === "reviewer" ? "verification" : "work");
  const explicitToolRounds = Number.isInteger(input.maxToolRounds) && Number(input.maxToolRounds) > 0
    ? Number(input.maxToolRounds)
    : null;
  const bindingToolRounds = input.binding.tool_policy.max_tool_rounds || 32;
  const defaultToolRounds = taskToolRoundBudget({ kind, role, metadata: { execution_purpose: executionPurpose, final_aggregate: input.finalAggregate === true } });
  const slicedToolBudget = explicitToolRounds === null && kind === "agent_task" && role !== "reviewer" && !input.loop;
  const outputTokenBudget = taskOutputTokenBudget({ kind, role, metadata: { execution_purpose: executionPurpose, final_aggregate: input.finalAggregate === true } });
  const task: AgentTaskRecord = {
    task_id: `agent_task_${randomUUID()}`,
    workspace_id: input.dag.workspace_id,
    dag_id: input.dag.dag_id,
    dag_run_id: null,
    node_id: nodeId,
    parent_task_id: parentTask?.task_id || null,
    depth,
    status: "queued",
    title: input.name.trim().slice(0, 160),
    objective: input.objective.trim().slice(0, 32_000),
    context: {
      ...(input.context || {}),
      ...(input.allowedTools !== undefined
        ? { requested_allowed_tools: unique(input.allowedTools) }
        : {}),
    },
    expected_output: kind === "reviewer" ? reviewerOutputContract(fileContract.expectedOutput) : fileContract.expectedOutput,
    acceptance_criteria: unique(input.acceptanceCriteria?.length ? input.acceptanceCriteria : input.binding.capability_policy?.acceptance_criteria),
    verification_steps: unique(input.verificationSteps?.length ? input.verificationSteps : input.binding.capability_policy?.verification_steps),
    binding_snapshot: input.binding,
    permission_ceiling: {
      autonomy_mode: autonomy,
      allowed_tools: effectiveTools,
      workspace_read: input.binding.workspace_policy.read,
      workspace_write: fileContract.workspaceWrite,
      read_globs: bindingWorkspaceScope.read_globs,
      write_globs: bindingWorkspaceScope.write_globs,
      deny_globs: bindingWorkspaceScope.deny_globs,
    },
    budget: {
      max_tool_rounds: Math.max(1, Math.min(explicitToolRounds ?? (slicedToolBudget ? bindingToolRounds : Math.min(bindingToolRounds, defaultToolRounds)), input.dag.policy.max_total_tool_rounds)),
      ...(slicedToolBudget ? { tool_round_slice: defaultToolRounds } : {}),
      max_runtime_seconds: Math.max(30, Math.min(input.maxRuntimeSeconds || input.binding.runtime_policy.timeout_seconds, input.dag.policy.max_runtime_seconds)),
      max_output_tokens: outputTokenBudget,
    },
    assigned_agent_run_id: null,
    idempotency_key: input.idempotencyKey,
    created_at: timestamp,
    updated_at: timestamp,
  };
  const node: AgentDagNode = {
    node_id: nodeId,
    name: task.title,
    task_id: task.task_id,
    objective: task.objective,
    output_contract: task.expected_output,
    binding_snapshot: input.binding,
    role,
    kind,
    depends_on: dependencies,
    join_policy: input.joinPolicy || "all",
    join_quorum: input.joinPolicy === "quorum" ? Math.max(1, Math.min(input.joinQuorum || dependencies.length || 1, dependencies.length || 1)) : null,
    condition: input.condition || null,
    state_input: input.stateInput || {},
    state_output: input.stateOutput || [],
    human_gate: input.humanGate || null,
    loop: input.loop || null,
    retry_policy: {
      max_attempts: Number.isInteger(input.retryPolicy?.max_attempts) && Number(input.retryPolicy?.max_attempts) > 0
        ? Math.min(10, Number(input.retryPolicy?.max_attempts))
        : 1,
      backoff_seconds: Number.isInteger(input.retryPolicy?.backoff_seconds) && Number(input.retryPolicy?.backoff_seconds) >= 0
        ? Math.min(300, Number(input.retryPolicy?.backoff_seconds))
        : 0,
    },
    status: "queued",
    reviewer_node_id: input.reviewerNodeId || null,
    acceptance_criteria: task.acceptance_criteria,
    verification_steps: task.verification_steps,
    metadata: {
      entry_policy: {
        requires_upstream_evidence: requiresUpstreamEvidence,
      },
      execution_purpose: executionPurpose,
      max_output_tokens: outputTokenBudget,
      ...(input.finalAggregate ? { final_aggregate: true } : {}),
      ...(input.partialResultPolicy || role === "reviewer" || kind === "reviewer"
        ? { partial_result_policy: input.partialResultPolicy || "forbid" }
        : {}),
    },
  };
  input.dag.nodes.push(node);
  input.dag.revision += 1;
  input.dag.status = "ready";
  input.dag.updated_at = timestamp;
  writePrimaryAgentDagAndTask(input.dag, task);
  saveAgentTask(task);
  saveAgentDag(input.dag, { recovery: previousDagStatus === "failed" || previousDagStatus === "waiting_human" });
  appendAgentMessage({ workspaceId: task.workspace_id, dagId: task.dag_id, taskId: task.task_id, messageType: "task.request", fromAgentRunId: null, toAgentRunId: null, correlationId: task.task_id, causationId: null, idempotencyKey: `task.request:${task.idempotency_key}`, payload: { title: task.title, objective: task.objective, node_id: task.node_id }, artifactRefs: [] });
  return { dag: input.dag, task, node };
}

function normalizeAgentTask(task: AgentTaskRecord): AgentTaskRecord {
  // Validate the persisted lifecycle before applying compatibility defaults so
  // corrupt records fail with the stable lifecycle error contract.
  const status = parseLifecycleStatus(AGENT_TASK_LIFECYCLE, task.status);
  const workspaceScope = normalizeWorkspacePathScope(task.permission_ceiling, {
    read: task.permission_ceiling.workspace_read,
    write: task.permission_ceiling.workspace_write,
  });
  const normalized = {
    ...task,
    status,
    binding_snapshot: normalizeAgentBindingSnapshot(task.binding_snapshot),
    permission_ceiling: {
      ...task.permission_ceiling,
      ...workspaceScope,
    },
  };
  assertSchemaValid(validateAgentTask, normalized, "AgentTask");
  return normalized;
}
export function saveAgentTask(task: AgentTaskRecord, options: { recovery?: boolean; fork?: boolean; terminalEvidence?: TerminalEvidence; historicalReviewRepair?: { lease_id: string; fencing_token: number }; businessReworkGate?: { gate_id: string; lease_id: string; fencing_token: number } } = {}): AgentTaskRecord {
  task.updated_at = nowIso();
  const normalized = normalizeAgentTask(task);
  const targetFile = scopedTarget(AGENT_TASKS_DIR, normalized.workspace_id, normalized.task_id);
  const relationalPrevious = readPrimaryAgentTask(normalized.workspace_id, normalized.task_id);
  const previousRaw = relationalPrevious === undefined ? read<AgentTaskRecord>(targetFile) : relationalPrevious;
  if (previousRaw) {
    const previous = normalizeAgentTask(previousRaw);
    const reworkAuthority = options.businessReworkGate;
    const reworkGate = reworkAuthority ? getAgentDagGate(normalized.workspace_id, reworkAuthority.gate_id) : null;
    const businessReworkPause = Boolean(reworkAuthority && previous.status === "completed" && normalized.status === "blocked"
      && reworkGate?.status === "pending" && reworkGate.category === "business_rework"
      && reworkGate.dag_id === normalized.dag_id && reworkGate.node_id === normalized.node_id && reworkGate.task_id === normalized.task_id
      && assertAgentDagLeaseFence({ workspace_id: normalized.workspace_id, dag_id: normalized.dag_id,
        lease_id: reworkAuthority.lease_id, fencing_token: reworkAuthority.fencing_token }));
    // A stale Runner may finish after a newer attempt has already completed
    // the mirrored task. Preserve the durable successful task instead of
    // applying a late failed/cancelled write from the old Runner.
    if (!businessReworkPause && ["completed", "skipped"].includes(previous.status) &&
      ["failed", "cancelled", "blocked"].includes(normalized.status)) {
      return previous;
    }
    const repairFence = options.historicalReviewRepair;
    const repairDag = repairFence ? getAgentDag(normalized.workspace_id, normalized.dag_id) : null;
    const repairNode = repairDag?.nodes.find((node) => node.task_id === normalized.task_id) || null;
    const historicalReviewRepair = Boolean(repairFence && repairDag?.status === "completed" && repairNode?.role === "reviewer" && repairNode.status === "completed" && assertAgentDagLeaseFence({ workspace_id: normalized.workspace_id, dag_id: normalized.dag_id, ...repairFence }));
    const terminalEvidenceRepair = Boolean(
      options.recovery &&
      !["completed", "skipped", "failed", "cancelled"].includes(previous.status) &&
      ["completed", "skipped", "failed", "cancelled"].includes(normalized.status) &&
      matchesTerminalEvidence({ task: normalized, nodeId: normalized.node_id, evidence: options.terminalEvidence }),
    );
    if (!businessReworkPause && !terminalEvidenceRepair && !(options.fork && previous.status === "queued" && normalized.status === "completed") &&
      !(historicalReviewRepair && previous.status === "completed" && normalized.status === "queued")) {
      assertLifecycleTransition(AGENT_TASK_LIFECYCLE, previous.status, normalized.status, options);
    }
  }
  writePrimaryAgentTask(normalized);
  return write(targetFile, normalized);
}
export function getAgentTask(workspaceId: string, taskId: string): AgentTaskRecord | null { const relational = readPrimaryAgentTask(workspaceId, taskId); if (relational !== undefined) return relational ? normalizeAgentTask(relational) : null; const task = read<AgentTaskRecord>(scopedTarget(AGENT_TASKS_DIR, workspaceId, taskId)); return task ? normalizeAgentTask(task) : null; }
export function listAgentTasks(workspaceId: string, dagId?: string): AgentTaskRecord[] { const relational = listPrimaryAgentTasks(workspaceId, dagId); if (relational !== undefined) return relational.map(normalizeAgentTask); return storage().listJsonFiles(path.join(AGENT_TASKS_DIR, encodeURIComponent(workspaceId))).map((file) => normalizeAgentTask(storage().readJson<AgentTaskRecord>(file))).filter((item) => !dagId || item.dag_id === dagId); }

export function appendAgentMessage(input: { workspaceId: string; dagId: string; dagRunId?: string | null; taskId: string; messageType: AgentMessageType; fromAgentRunId?: string | null; toAgentRunId?: string | null; correlationId: string; causationId?: string | null; idempotencyKey: string; payload?: Record<string, unknown>; artifactRefs?: AgentArtifactReference[] }): AgentMessageEnvelope {
  const dir = path.join(AGENT_MESSAGES_DIR, encodeURIComponent(input.workspaceId), encodeURIComponent(input.dagId));
  const duplicate = storage().listJsonFiles(dir).map((file) => storage().readJson<AgentMessageEnvelope>(file)).find((item) => item.idempotency_key === input.idempotencyKey);
  if (duplicate) return duplicate;
  const message: AgentMessageEnvelope = { schema_version: 1, message_id: `agent_message_${randomUUID()}`, message_type: input.messageType, workspace_id: input.workspaceId, dag_id: input.dagId, dag_run_id: input.dagRunId || null, task_id: input.taskId, from_agent_run_id: input.fromAgentRunId || null, to_agent_run_id: input.toAgentRunId || null, correlation_id: input.correlationId, causation_id: input.causationId || null, idempotency_key: input.idempotencyKey, payload: input.payload || {}, artifact_refs: input.artifactRefs || [], created_at: nowIso() };
  const relational = writePrimaryAgentMessage(message);
  if (relational) return write(target(dir, message.message_id), relational);
  return write(target(dir, message.message_id), message);
}
export function listAgentMessages(workspaceId: string, dagId: string): AgentMessageEnvelope[] { const relational = listPrimaryAgentMessages(workspaceId, dagId); if (relational !== undefined) return relational; return storage().listJsonFiles(path.join(AGENT_MESSAGES_DIR, encodeURIComponent(workspaceId), encodeURIComponent(dagId))).map((file) => storage().readJson<AgentMessageEnvelope>(file)).sort((a, b) => a.created_at.localeCompare(b.created_at)); }

export function createAgentDagGate(input: {
  dag: AgentDagRecord;
  node: AgentDagNode;
  task: AgentTaskRecord;
  config?: AgentHumanGateConfig;
}): AgentDagGateRecord {
  const existing = listAgentDagGates(input.dag.workspace_id, input.dag.dag_id)
    .find((gate) => gate.node_id === input.node.node_id && gate.status === "pending");
  if (existing) return existing;
  const config = input.config || input.node.human_gate;
  if (!config) throw Object.assign(new Error("Human Gate configuration is missing."), { code: "agent_dag_gate_invalid" });
  const gate: AgentDagGateRecord = {
    gate_id: `agent_gate_${randomUUID()}`,
    workspace_id: input.dag.workspace_id,
    dag_id: input.dag.dag_id,
    node_id: input.node.node_id,
    task_id: input.task.task_id,
    gate_type: config.gate_type,
    status: "pending",
    category: config.category || null,
    prompt: config.prompt,
    input_schema: config.input_schema,
    response: null,
    auto_resume: config.auto_resume,
    created_at: nowIso(),
    resolved_at: null,
    resolved_by: null,
  };
  writePrimaryAgentDagGate(gate);
  write(scopedTarget(AGENT_DAG_GATES_DIR, gate.workspace_id, gate.gate_id), gate);
  appendAgentMessage({ workspaceId: gate.workspace_id, dagId: gate.dag_id, taskId: gate.task_id, messageType: "gate.requested", correlationId: gate.gate_id, idempotencyKey: `gate.requested:${gate.gate_id}`, payload: { gate_id: gate.gate_id, gate_type: gate.gate_type, category: gate.category || null, prompt: gate.prompt }, artifactRefs: [] });
  recordSessionLifecycleMarker(gate.workspace_id, input.dag.session_id, "my_mate.human_gate.opened", {
    "my_mate.dag_id": gate.dag_id, "my_mate.node_id": gate.node_id, "my_mate.gate_id": gate.gate_id, "my_mate.outcome": "pending",
  });
  return gate;
}

export function getAgentDagGate(workspaceId: string, gateId: string): AgentDagGateRecord | null {
  const relational = readPrimaryAgentDagGate(workspaceId, gateId);
  if (relational !== undefined) return relational;
  return read(scopedTarget(AGENT_DAG_GATES_DIR, workspaceId, gateId));
}

export function listAgentDagGates(workspaceId: string, dagId?: string): AgentDagGateRecord[] {
  const relational = listPrimaryAgentDagGates(workspaceId, dagId);
  const gates = relational ?? storage().listJsonFiles(path.join(AGENT_DAG_GATES_DIR, encodeURIComponent(workspaceId)))
    .map((file) => storage().readJson<AgentDagGateRecord>(file))
    .filter((gate) => !dagId || gate.dag_id === dagId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  // Idempotent read repair for historical capability decisions; this only
  // reoffers retry and never resolves a gate or executes an Agent.
  return gates.map(gate => {
    if (gate.status !== "pending" || gate.category !== "completion_contract") return gate;
    const dag = getAgentDag(workspaceId, gate.dag_id);
    const task = getAgentTask(workspaceId, gate.task_id);
    return dag && task ? refreshRestoredWebCompletionGate(gate, effectiveAgentTaskTools({ binding: task.binding_snapshot,
      orchestratorBinding: dag.orchestrator_binding, allowedTools: task.permission_ceiling.allowed_tools })) : gate;
  });
}

/** Reoffer retry after a historical capability gap is genuinely restored. */
export function refreshRestoredWebCompletionGate(gate: AgentDagGateRecord, tools: string[]): AgentDagGateRecord {
  if (gate.status !== "pending" || gate.category !== "completion_contract" ||
    !tools.some(tool => ["web_search", "web_fetch"].includes(tool))) return gate;
  const dag = getAgentDag(gate.workspace_id, gate.dag_id);
  const node = dag?.nodes.find(node => node.node_id === gate.node_id);
  if (node?.metadata.completion_limit_reason !== "missing_web_tools") return gate;
  const schema = isPlainObject(gate.input_schema) ? gate.input_schema : {};
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  const decision = isPlainObject(properties.decision) ? properties.decision : {};
  if (!Array.isArray(decision.enum) || decision.enum.includes("continue")) return gate;
  const refreshed = { ...gate, prompt: "Web tools are available again within this step's approved permissions. Retry to continue research, keep the partial result, or stop.",
    input_schema: { ...schema, properties: { ...properties, decision: { ...decision, enum: ["continue", ...decision.enum] } } } };
  writePrimaryAgentDagGate(refreshed);
  write(scopedTarget(AGENT_DAG_GATES_DIR, gate.workspace_id, gate.gate_id), refreshed);
  appendAgentMessage({ workspaceId: gate.workspace_id, dagId: gate.dag_id, taskId: gate.task_id, messageType: "task.progress", correlationId: gate.gate_id,
    idempotencyKey: `gate.web_tools_restored:${gate.gate_id}`, payload: { gate_id: gate.gate_id, state: "retry_available", tools }, artifactRefs: [] });
  return refreshed;
}

export function resolveAgentDagGate(input: {
  workspaceId: string;
  gateId: string;
  approved: boolean;
  response?: Record<string, unknown>;
  resolvedBy: string;
}): AgentDagGateRecord {
  const gate = getAgentDagGate(input.workspaceId, input.gateId);
  if (!gate) throw Object.assign(new Error("Agent DAG Gate not found."), { code: "agent_dag_gate_not_found" });
  if (gate.status !== "pending") throw Object.assign(new Error("Agent DAG Gate is not pending."), { code: "agent_dag_gate_not_pending" });
  // Dispatch-receipt gates have a deliberately narrow protocol. Validate the
  // abandon decision before generic input-schema validation so callers receive
  // the actionable receipt-review error, including for malformed responses.
  if (gate.category === "dispatch_receipt" && (!input.approved || input.response?.decision !== "abandon")) {
    throw Object.assign(new Error("A dispatch receipt Gate remains pending until the previous attempt is explicitly abandoned."), {
      code: "agent_dag_dispatch_receipt_decision_invalid",
    });
  }
  if (gate.category === "runtime_budget" && input.approved) {
    const meta = isPlainObject(gate.input_schema) && isPlainObject((gate.input_schema as Record<string, unknown>).runtime_budget)
      ? (gate.input_schema as Record<string, unknown>).runtime_budget as { options?: unknown } : {};
    const options = Array.isArray(meta.options) ? meta.options : ["extend", "retry"];
    const decision = input.response?.decision;
    if (typeof decision !== "string" || !options.includes(decision)) {
      throw Object.assign(new Error(`A runtime budget Gate requires decision to be one of: ${options.join(", ")}.`), { code: "agent_dag_gate_input_invalid" });
    }
    const extend = input.response?.extend_seconds;
    if (extend !== undefined && (typeof extend !== "number" || !Number.isFinite(extend) || extend <= 0)) {
      throw Object.assign(new Error("extend_seconds must be a positive number."), { code: "agent_dag_gate_input_invalid" });
    }
  }
  // Declining an input request must not require supplying the requested data.
  if (gate.gate_type === "input" && input.approved) {
    const schema = isPlainObject(gate.input_schema) ? gate.input_schema : {};
    const response = input.response || {};
    if (schema.type === "object" && !isPlainObject(response)) {
      throw Object.assign(new Error("Human Gate input must be an object."), { code: "agent_dag_gate_input_invalid" });
    }
    const required = Array.isArray(schema.required)
      ? schema.required.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
      : [];
    const missing = required.filter((name) => response[name] === undefined || response[name] === null || response[name] === "");
    if (missing.length) {
      throw Object.assign(new Error(`Human Gate input is missing required field(s): ${missing.join(", ")}.`), {
        code: "agent_dag_gate_input_invalid",
        missing_fields: missing,
      });
    }
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    for (const [name, definition] of Object.entries(properties)) {
      if (response[name] === undefined || !isPlainObject(definition)) continue;
      const expectedType = typeof definition.type === "string" ? definition.type : null;
      const actual = response[name];
      const validType = expectedType === null
        || (expectedType === "string" && typeof actual === "string")
        || (expectedType === "boolean" && typeof actual === "boolean")
        || (expectedType === "number" && typeof actual === "number")
        || (expectedType === "integer" && typeof actual === "number" && Number.isInteger(actual))
        || (expectedType === "array" && Array.isArray(actual))
        || (expectedType === "object" && isPlainObject(actual));
      const enumValues = Array.isArray(definition.enum) ? definition.enum : null;
      if (!validType || (enumValues && !enumValues.some((value) => JSON.stringify(value) === JSON.stringify(actual)))) {
        throw Object.assign(new Error(`Human Gate input field \"${name}\" does not satisfy its schema.`), {
          code: "agent_dag_gate_input_invalid",
          field: name,
        });
      }
    }
  }
  gate.status = input.approved ? (gate.gate_type === "input" ? "submitted" : "approved") : "rejected";
  gate.response = input.response || {};
  gate.resolved_at = nowIso();
  gate.resolved_by = input.resolvedBy;
  writePrimaryAgentDagGate(gate);
  write(scopedTarget(AGENT_DAG_GATES_DIR, gate.workspace_id, gate.gate_id), gate);
  appendAgentMessage({ workspaceId: gate.workspace_id, dagId: gate.dag_id, taskId: gate.task_id, messageType: "gate.resolved", correlationId: gate.gate_id, idempotencyKey: `gate.resolved:${gate.gate_id}`, payload: { gate_id: gate.gate_id, status: gate.status, response: gate.response || {} }, artifactRefs: [] });
  const dag = getAgentDag(gate.workspace_id, gate.dag_id);
  if (dag) recordSessionLifecycleMarker(gate.workspace_id, dag.session_id, "my_mate.human_gate.resolved", {
    "my_mate.dag_id": gate.dag_id, "my_mate.node_id": gate.node_id, "my_mate.gate_id": gate.gate_id, "my_mate.outcome": gate.status,
    "my_mate.wait_duration_ms": Math.max(0, Date.parse(gate.resolved_at) - Date.parse(gate.created_at)),
  });
  return gate;
}

export function saveAgentResult(input: Omit<AgentResultRecord, "result_id" | "created_at">): AgentResultRecord {
  const relational = listPrimaryAgentResults(input.task_id);
  if (relational !== undefined) {
    const current = relational.find((item) => item.agent_run_id === input.agent_run_id);
    if (current) return current;
  }
  const current = storage().listJsonFiles(path.join(AGENT_RESULTS_DIR, encodeURIComponent(input.task_id))).map((file) => storage().readJson<AgentResultRecord>(file)).find((item) => item.agent_run_id === input.agent_run_id);
  if (current) return current;
  const resultId = `agent_result_${randomUUID()}`;
  const generatedAt = input.generated_at || nowIso();
  const result: AgentResultRecord = {
    ...input,
    schema_version: 1,
    producer_node_id: input.producer_node_id ?? null,
    producer_task_id: input.producer_task_id ?? input.task_id,
    producer_result_id: input.producer_result_id ?? resultId,
    typed_output: input.typed_output ?? input.output,
    evidence_refs: input.evidence_refs || [],
    result_id: resultId,
    created_at: generatedAt,
    generated_at: generatedAt,
  };
  writePrimaryAgentResult(result);
  return write(path.join(AGENT_RESULTS_DIR, encodeURIComponent(input.task_id), `${encodeURIComponent(result.result_id)}.json`), result);
}
export function listAgentResults(taskId: string): AgentResultRecord[] {
  const relational = listPrimaryAgentResults(taskId);
  if (relational !== undefined) return relational;
  return storage().listJsonFiles(path.join(AGENT_RESULTS_DIR, encodeURIComponent(taskId)))
    .map((file) => storage().readJson<AgentResultRecord>(file))
    .sort((left, right) => left.created_at.localeCompare(right.created_at) || left.result_id.localeCompare(right.result_id));
}
export function verifyAgentTaskResult(taskId: string, reviewerAgentRunId: string, evidence: Record<string, unknown>, accepted = true, targetResultId?: string): AgentResultRecord | null {
  const result = targetResultId
    ? listAgentResults(taskId).find((candidate) => candidate.result_id === targetResultId) || null
    : listAgentResults(taskId).at(-1) || null;
  if (!result) return null;
  const verified: AgentResultRecord = {
    ...result,
    verification: {
      status: accepted ? "verified" : "rejected",
      reviewer_agent_run_id: reviewerAgentRunId,
      evidence: { ...(result.verification.evidence || {}), ...evidence },
    },
  };
  const relational = updatePrimaryAgentResultVerification(verified.result_id, verified.verification);
  if (relational === false) throw new Error(`Agent result verification target was not found: ${verified.result_id}`);
  return write(path.join(AGENT_RESULTS_DIR, encodeURIComponent(taskId), `${encodeURIComponent(verified.result_id)}.json`), verified);
}

export function cancelAgentDag(
  workspaceId: string,
  dagId: string,
  reason: string,
  options: { fenceForDag?: (dagId: string) => { lease_id: string; fencing_token: number } | undefined } = {},
): AgentDagRecord {
  return cancelAgentDagInternal(workspaceId, dagId, reason, new Set(), options);
}

/** Clear pins that would otherwise make a downstream join consume a prior revision. */
export function invalidateDependencyResultBindingsForRevision(
  dag: AgentDagRecord,
  revisionNodeIds: ReadonlySet<string>,
  timestamp = nowIso(),
): void {
  if (!revisionNodeIds.size) return;
  for (const node of dag.nodes) {
    let metadata = node.metadata;
    let changed = false;
    if (node.depends_on.some((dependencyId) => revisionNodeIds.has(dependencyId)) && isPlainObject(metadata.dependency_result_bindings)) {
      const bindings = { ...metadata.dependency_result_bindings } as Record<string, unknown>;
      for (const dependencyId of revisionNodeIds) {
        if (!(dependencyId in bindings)) continue;
        delete bindings[dependencyId];
        changed = true;
      }
      if (changed) metadata = { ...metadata, dependency_result_bindings: bindings, dependency_bindings_invalidated_for_revision: timestamp };
    }

    // A Reviewer pins the exact upstream result it inspected. When a
    // reviewer-driven rework creates a new result for one of its targets,
    // release only that target's pin so the next review binds the revised
    // result. Pins for unaffected parallel targets remain authoritative.
    if (node.role === "reviewer" && isPlainObject(metadata.review_result_bindings)) {
      const reviewBindings = { ...metadata.review_result_bindings } as Record<string, unknown>;
      let reviewBindingsChanged = false;
      for (const taskId of Object.keys(reviewBindings)) {
        const reviewedNode = dag.nodes.find((candidate) => candidate.task_id === taskId);
        if (!reviewedNode || !revisionNodeIds.has(reviewedNode.node_id)) continue;
        delete reviewBindings[taskId];
        reviewBindingsChanged = true;
      }
      if (reviewBindingsChanged) {
        metadata = {
          ...metadata,
          review_result_bindings: reviewBindings,
          review_bindings_invalidated_for_revision: timestamp,
        };
        changed = true;
      }
    }
    if (changed) node.metadata = metadata;
  }
}

/**
 * Stops active DAG work without discarding the durable graph, completed
 * outputs, or the unfinished frontier.  The runner aborts live turns after
 * this checkpoint has been saved; interrupted nodes are therefore queued for
 * the next explicit resume rather than being recorded as cancelled work.
 */
export function pauseAgentDag(
  workspaceId: string,
  dagId: string,
  reason: string,
  options: { fence?: { lease_id: string; fencing_token: number } } = {},
): AgentDagRecord {
  // A rejected DAG write must not leave task/run pause checkpoints committed.
  return runJsonStorageTransaction(() => {
  const dag = getAgentDag(workspaceId, dagId);
  if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
  if (["completed", "failed", "cancelled"].includes(dag.status)) {
    throw Object.assign(new Error("Completed, failed, or cancelled Agent DAGs cannot be paused."), { code: "agent_dag_not_pausable" });
  }
  if (dag.status === "paused") return dag;

  const timestamp = nowIso();
  for (const node of dag.nodes) {
    if (!["accepted", "running"].includes(node.status)) continue;
    node.status = "queued";
    node.metadata = {
      ...node.metadata,
      next_execution_origin: "revision",
      pause_reason: reason.slice(0, 2_000),
      paused_at: timestamp,
    };
    const task = getAgentTask(workspaceId, node.task_id);
    if (!task || ["completed", "failed", "cancelled"].includes(task.status)) continue;
    task.status = "queued";
    task.assigned_agent_run_id = null;
    task.context = {
      ...task.context,
      pause_checkpoint: {
        reason: reason.slice(0, 2_000),
        paused_at: timestamp,
        instruction: "Resume from the saved task state. Do not repeat completed work.",
      },
    };
      saveAgentTask(task, { recovery: true });
    appendAgentMessage({
      workspaceId,
      dagId,
      taskId: task.task_id,
      messageType: "task.progress",
      correlationId: task.task_id,
      idempotencyKey: `task.paused:${task.task_id}:${dag.revision + 1}`,
      payload: { state: "queued_after_pause", reason },
      artifactRefs: [],
    });
  }
  for (const run of listAgentRuns(workspaceId).filter((item) =>
    item.workflow_run_id === dagId && (item.status === "running" || item.status === "queued"),
  )) {
    run.status = "waiting_human";
    run.error_code = "agent_dag_paused";
    run.error_message = reason.slice(0, 2_000);
    run.finished_at = timestamp;
    run.metadata = {
      ...run.metadata,
      interruption: { kind: "manual_pause", reason: reason.slice(0, 2_000), paused_at: timestamp },
    };
    saveAgentRun(run);
  }
  dag.status = "paused";
  dag.revision += 1;
  dag.updated_at = timestamp;
  return saveAgentDag(dag, { recovery: true, fence: options.fence });
  });
}

export interface AgentDagBudgetExtension {
  max_total_agent_runs?: number;
  max_total_tool_rounds?: number;
  max_runtime_seconds?: number;
  max_total_tokens?: number;
  max_cost_usd?: number;
}

function applyAgentDagBudgetExtension(dag: AgentDagRecord, extension: AgentDagBudgetExtension | undefined): void {
  if (!extension || !Object.keys(extension).length) return;
  const fields = ["max_total_agent_runs", "max_total_tool_rounds", "max_runtime_seconds", "max_total_tokens", "max_cost_usd"] as const;
  const changes: Record<string, { before: number | null; after: number }> = {};
  for (const field of fields) {
    if (extension[field] === undefined) continue;
    const value = Number(extension[field]);
    const before = dag.policy[field] == null ? null : Number(dag.policy[field]);
    if (!Number.isFinite(value) || value <= 0 || (before !== null && value <= before)) {
      throw Object.assign(new Error(`Budget extension ${field} must be a finite value greater than the current ceiling.`), {
        code: "agent_dag_budget_extension_must_increase",
        field,
        current_limit: before,
        requested_limit: extension[field],
      });
    }
    (dag.policy as Record<string, unknown>)[field] = field === "max_cost_usd" ? value : Math.floor(value);
    changes[field] = { before, after: Number((dag.policy as Record<string, unknown>)[field]) };
  }
  if (!Object.keys(changes).length) return;
  const control = dag.state._control && typeof dag.state._control === "object" && !Array.isArray(dag.state._control)
    ? dag.state._control as Record<string, unknown>
    : {};
  const history = Array.isArray(control.budget_extensions) ? control.budget_extensions : [];
  dag.state = {
    ...dag.state,
    _control: {
      ...control,
      budget_extensions: [...history, { changes, recorded_at: nowIso(), source: "resume" }].slice(-32),
    },
  };
}

export function resumeAgentDag(workspaceId: string, dagId: string, reason: string, budgetExtension?: AgentDagBudgetExtension): AgentDagRecord {
  const dag = getAgentDag(workspaceId, dagId);
  if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
  const budgetBlocked = dag.status === "waiting_human" && dag.blocking_reason?.code === "budget_exhausted";
  if (dag.status !== "paused" && !budgetBlocked) {
    throw Object.assign(new Error("Only a paused Agent DAG or a budget-exhausted DAG can be resumed."), { code: "agent_dag_not_resumable" });
  }
  if (budgetBlocked && (!budgetExtension || !Object.keys(budgetExtension).length)) {
    throw Object.assign(new Error("A budget extension is required before resuming a budget-exhausted DAG."), { code: "agent_dag_budget_extension_required" });
  }
  applyAgentDagBudgetExtension(dag, budgetExtension);
  const timestamp = nowIso();
  for (const node of dag.nodes.filter((item) => item.status === "queued")) {
    const task = getAgentTask(workspaceId, node.task_id);
    if (!task || task.status === "completed" || task.status === "cancelled") continue;
    task.status = "queued";
    task.context = {
      ...task.context,
      pause_checkpoint: {
        ...(task.context.pause_checkpoint && typeof task.context.pause_checkpoint === "object" ? task.context.pause_checkpoint : {}),
        resumed_at: timestamp,
        resume_reason: reason.slice(0, 2_000),
      },
    };
    saveAgentTask(task, { recovery: true });
  }
  dag.status = "ready";
  dag.blocking_reason = null;
  dag.revision += 1;
  dag.updated_at = timestamp;
  return saveAgentDag(dag, { recovery: true });
}

function cancelAgentDagInternal(
  workspaceId: string,
  dagId: string,
  reason: string,
  visited: Set<string>,
  options: { fenceForDag?: (dagId: string) => { lease_id: string; fencing_token: number } | undefined },
): AgentDagRecord {
  const dag = getAgentDag(workspaceId, dagId);
  if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
  if (visited.has(dagId)) return dag;
  visited.add(dagId);
  const fence = options.fenceForDag?.(dagId);
  // A live runner owns the record, so cancellation has to travel through the
  // lease and be applied at a loop boundary.  Without an active lease there is
  // no owner to honour the request, so cancelling directly is both safe and
  // required -- otherwise an abandoned running DAG could never be cancelled.
  const cancellationRequested = dag.status === "running" && !fence && Boolean(requestAgentDagCancellation(workspaceId, dagId, reason));
  if (cancellationRequested) {
    // A remote owner will apply this DAG's request at its heartbeat. Propagate
    // now so active children do not wait for the parent owner's next tick.
    if (dag.policy.cancel_children_on_parent_cancel) {
      for (const child of listAgentDags(workspaceId).filter((item) => item.parent_dag_id === dagId && !["completed", "failed", "cancelled"].includes(item.status))) {
        cancelAgentDagInternal(workspaceId, child.dag_id, `Parent DAG ${dagId} was cancelled: ${reason}`, visited, options);
      }
    }
    return dag;
  }
  dag.status = "cancelled";
  dag.updated_at = nowIso();
  for (const node of dag.nodes) {
    if (["completed", "skipped", "failed", "cancelled"].includes(node.status)) continue;
    node.status = "cancelled";
    const task = getAgentTask(workspaceId, node.task_id);
    if (task && !["completed", "skipped", "failed", "cancelled"].includes(task.status)) {
      task.status = "cancelled";
      saveAgentTask(task);
      appendAgentMessage({ workspaceId, dagId, taskId: task.task_id, messageType: "task.cancel", correlationId: task.task_id, idempotencyKey: `task.cancel:${task.task_id}`, payload: { reason }, artifactRefs: [] });
    }
  }
  for (const run of listAgentRuns(workspaceId).filter((item) => item.workflow_run_id === dagId && !["completed", "failed", "cancelled"].includes(item.status))) {
    run.status = "cancelled";
    run.error_code = "agent_dag_cancelled";
    run.error_message = reason.slice(0, 2_000);
    run.finished_at = nowIso();
    saveAgentRun(run);
  }
  if (dag.policy.cancel_children_on_parent_cancel) {
    for (const child of listAgentDags(workspaceId).filter((item) => item.parent_dag_id === dagId && !["completed", "failed", "cancelled"].includes(item.status))) {
      cancelAgentDagInternal(workspaceId, child.dag_id, `Parent DAG ${dagId} was cancelled: ${reason}`, visited, options);
    }
  }
  return saveAgentDag(dag, { fence });
}

export function retryAgentDag(workspaceId: string, dagId: string, reason: string): AgentDagRecord {
  const dag = getAgentDag(workspaceId, dagId);
  if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
  if (dag.status !== "failed" && dag.status !== "waiting_human") {
    throw Object.assign(new Error("Only failed or waiting Agent DAGs can enter recovery."), { code: "agent_dag_not_retryable" });
  }
  const plan = getAgentDagRetryPlan(workspaceId, dagId);
  if (!plan.retryable) {
    throw Object.assign(new Error(plan.reason), { code: plan.reason_code || "agent_dag_not_retryable", retry_plan: plan });
  }
  const recoveryNodeIds = new Set(plan.recovery_node_ids);
  const revisionNodeIds = new Set(plan.revision_node_ids);
  const timestamp = nowIso();
  for (const reviewerNode of dag.nodes.filter((node) => plan.rejected_reviewer_node_ids.includes(node.node_id))) {
    const review = reviewerNode.metadata.review && typeof reviewerNode.metadata.review === "object"
      ? reviewerNode.metadata.review as Record<string, unknown>
      : {};
    const reviewFeedback = {
      issues: Array.isArray(review.issues) ? review.issues : [],
      required_revisions: Array.isArray(review.required_revisions) ? review.required_revisions : [],
      reviewer_node_id: reviewerNode.node_id,
      rework_node_ids: plan.revision_node_ids,
    };
    for (const nodeId of plan.revision_node_ids) {
      const candidate = dag.nodes.find((node) => node.node_id === nodeId);
      const candidateTask = candidate ? getAgentTask(workspaceId, candidate.task_id) : null;
      if (!candidateTask) continue;
      candidateTask.context = { ...candidateTask.context, review_feedback: reviewFeedback };
      saveAgentTask(candidateTask, { recovery: true });
    }
    reviewerNode.metadata = {
      ...reviewerNode.metadata,
      review_history: [
        ...(Array.isArray(reviewerNode.metadata.review_history) ? reviewerNode.metadata.review_history : []),
        { review: reviewerNode.metadata.review || null, recorded_at: timestamp },
      ],
      review_verdict: "rework",
    };
  }
  for (const node of dag.nodes.filter((item) => recoveryNodeIds.has(item.node_id))) {
    const dependencyRecovery = node.status === "skipped";
    node.status = "queued";
    const metadata = { ...node.metadata };
    delete metadata.skipped_reason;
    delete metadata.skipped_at;
    delete metadata.retry_not_before;
    if (dependencyRecovery) {
      delete metadata.route_failure;
      delete metadata.route_source_node_ids;
      delete metadata.route_event_ids;
    }
    node.metadata = {
      ...metadata,
      next_execution_origin: revisionNodeIds.has(node.node_id) ? "revision" : "retry",
      recovery_reason: reason,
      retried_at: timestamp,
      // Explicit recovery grants a fresh node attempt; prior usage remains
      // charged to the DAG and its durable Agent runs.
      completion_runtime_consumed_seconds: 0,
      ...(dependencyRecovery ? { recovered_downstream: true } : {}),
    };
    const task = getAgentTask(workspaceId, node.task_id);
    if (!task) continue;
    task.status = "queued";
    task.assigned_agent_run_id = null;
    saveAgentTask(task, { recovery: true });
    appendAgentMessage({ workspaceId, dagId, taskId: task.task_id, messageType: "task.progress", correlationId: task.task_id, idempotencyKey: `task.retry:${task.task_id}:${dag.revision + 1}`, payload: { state: dependencyRecovery ? "queued_after_dependency_recovery" : "queued_for_retry", reason }, artifactRefs: [] });
  }
  // A reviewer-driven revision explicitly re-runs upstream work. Downstream
  // join nodes must bind the revised result on their next execution; ordinary
  // retries deliberately retain their existing durable bindings.
  invalidateDependencyResultBindingsForRevision(dag, revisionNodeIds, timestamp);
  dag.status = "ready";
  dag.revision += 1;
  dag.updated_at = timestamp;
  return saveAgentDag(dag, { recovery: true });
}

export function planSkippedHumanApprovalEndRepair(dag: AgentDagRecord): {
  node_id: string; gate_id: string; condition_path: string; runtime_path: string;
} | null {
  if (dag.status !== "completed" || listAgentDagGates(dag.workspace_id, dag.dag_id).some(gate => gate.status === "pending")) return null;
  const candidates = dag.nodes.filter(node => node.kind === "end" && node.status === "skipped" && node.metadata.skipped_reason === "condition_false");
  if (candidates.length !== 1) return null;
  const node = candidates[0]!;
  if (dag.nodes.some(candidate => candidate.node_id !== node.node_id && candidate.status !== "completed") ||
    node.condition?.operator !== "equals" || node.condition.value !== "approved") return null;
  const runtimePath = runtimeNodeStatePath(dag, node.condition.path);
  if (runtimePath === node.condition.path) return null;
  const match = /^nodes\.([^.]+)\.output\.decision$/u.exec(runtimePath);
  const human = match && dag.nodes.find(candidate => candidate.node_id === match[1] && candidate.kind === "human_gate" && node.depends_on.includes(candidate.node_id));
  if (!human || typeof human.metadata.gate_id !== "string") return null;
  const gate = getAgentDagGate(dag.workspace_id, human.metadata.gate_id);
  if (!gate || gate.node_id !== human.node_id || gate.dag_id !== dag.dag_id || gate.status !== "approved" || !gate.resolved_by) return null;
  const readState = (statePath: string) => statePath.replace(/^\$\.?/u, "").split(".").reduce<unknown>((current, key) => isPlainObject(current) ? current[key] : undefined, dag.state);
  if (readState(node.condition.path) !== undefined || readState(runtimePath) !== "approved") return null;
  return { node_id: node.node_id, gate_id: gate.gate_id, condition_path: node.condition.path, runtime_path: runtimePath };
}

export function repairSkippedHumanApprovalEnd(input: { workspaceId: string; dagId: string; actor: string }): AgentDagRecord {
  const initial = getAgentDag(input.workspaceId, input.dagId);
  if (!initial || !planSkippedHumanApprovalEndRepair(initial)) throw new Error("No uniquely proven skipped human-approval End is eligible for repair.");
  const lease = acquireAgentDagLease({ workspaceId: input.workspaceId, dagId: input.dagId, ownerId: input.actor });
  if (!lease) throw new Error("The DAG still has an active execution lease.");
  try {
    const apply = () => runJsonStorageTransaction(() => {
      if (!assertAgentDagLeaseFence(lease)) throw new Error("The repair lease was fenced.");
      const dag = getAgentDag(input.workspaceId, input.dagId);
      const plan = dag && planSkippedHumanApprovalEndRepair(dag);
      if (!dag || !plan) throw new Error("No uniquely proven skipped human-approval End is eligible for repair.");
      const node = dag.nodes.find(candidate => candidate.node_id === plan.node_id)!;
      const task = getAgentTask(input.workspaceId, node.task_id);
      if (!task || task.status !== "skipped" || node.metadata.completed_result_id) throw new Error("The End task does not match the historical skipped state.");
      task.status = "queued";
      task.assigned_agent_run_id = null;
      saveAgentTask(task, { recovery: true });
      node.status = "queued";
      node.metadata = { ...node.metadata, skipped_reason: null, skipped_at: null,
        historical_condition_repair: { ...plan, previous_status: "skipped", actor: input.actor, at: nowIso() } };
      dag.status = "paused";
      dag.revision += 1;
      dag.updated_at = nowIso();
      const repaired = saveAgentDag(dag, { recovery: true, historicalConditionRepair: true, fence: lease });
      appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: task.task_id, messageType: "task.progress",
        correlationId: task.task_id, idempotencyKey: `human-end-condition-repair:${dag.dag_id}:${node.node_id}`,
        payload: { state: "paused_for_explicit_resume", repair: plan, actor: input.actor }, artifactRefs: [] });
      return repaired;
    });
    const repaired = withWorkflowRuntimeRelationalTransaction(apply) ?? apply();
    appendAuditEvent({ workspaceId: input.workspaceId, principalId: input.actor, action: "agent_dag.historical_human_end_repair.prepared",
      method: "CLI", path: "/internal/agent-dag-human-end-repair", resourceType: "agent_dag", resourceId: input.dagId,
      outcome: "allowed", statusCode: 200, metadata: { requires_explicit_resume: true } });
    return repaired;
  } finally { releaseAgentDagLease(lease); }
}

function agentDagNodeRequiresModel(node: AgentDagNode): boolean {
  return ["agent_task", "reviewer", "repeat_until", "review_loop", "subworkflow"].includes(node.kind);
}

function reviewedTaskIdsForRetry(task: AgentTaskRecord | null): string[] {
  if (!task) return [];
  const multiple = Array.isArray(task.context.review_task_ids)
    ? task.context.review_task_ids.filter((taskId): taskId is string => typeof taskId === "string" && Boolean(taskId.trim()))
    : [];
  const legacy = typeof task.context.review_task_id === "string" && task.context.review_task_id.trim()
    ? [task.context.review_task_id]
    : [];
  return [...new Set([...multiple, ...legacy])];
}

export function getAgentDagRetryPlan(workspaceId: string, dagId: string): AgentDagRetryPlan {
  const dag = getAgentDag(workspaceId, dagId);
  if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
  if (dag.status !== "failed" && dag.status !== "waiting_human") {
    return {
      retryable: false,
      reason_code: "agent_dag_not_retryable",
      reason: "Only failed or waiting Agent DAGs can enter recovery.",
      recovery_node_ids: [],
      revision_node_ids: [],
      rejected_reviewer_node_ids: [],
    };
  }
  if (listAgentDagGates(workspaceId, dagId).some((gate) => gate.status === "pending" && gate.category === "dispatch_receipt")) {
    return {
      retryable: false,
      reason_code: "agent_dag_dispatch_receipt_pending",
      reason: "Resolve the dispatch receipt review before retrying this DAG.",
      recovery_node_ids: [],
      revision_node_ids: [],
      rejected_reviewer_node_ids: [],
    };
  }

  const runs = listAgentRuns(workspaceId).filter((run) => run.workflow_run_id === dagId);
  const rejectedReviewers = dag.nodes.filter((node) =>
    node.role === "reviewer" && node.status === "blocked" && node.metadata.review_verdict === "rejected"
  );
  const rejectedReviewerIds = new Set(rejectedReviewers.map((node) => node.node_id));
  const recoveryNodeIds = new Set(
    dag.nodes
      .filter((node) => (node.status === "failed" || node.status === "blocked") && !rejectedReviewerIds.has(node.node_id))
      .map((node) => node.node_id),
  );
  const revisionNodeIds = new Set<string>();
  const retryableReviewerNodeIds: string[] = [];
  let budgetBlocked = false;

  for (const reviewerNode of rejectedReviewers) {
    if (reviewerNode.rework) continue;
    const reviewerTask = getAgentTask(workspaceId, reviewerNode.task_id);
    const reviewedNodes = reviewedTaskIdsForRetry(reviewerTask).flatMap((taskId) => {
      const reviewedTask = getAgentTask(workspaceId, taskId);
      const reviewedNode = reviewedTask ? dag.nodes.find((node) => node.task_id === reviewedTask.task_id) || null : null;
      return reviewedTask && reviewedNode ? [{ task: reviewedTask, node: reviewedNode }] : [];
    });
    const ancestorIds = new Set<string>();
    const pending = reviewedNodes.map(({ node }) => node.node_id);
    while (pending.length) {
      const nodeId = pending.pop()!;
      if (ancestorIds.has(nodeId)) continue;
      ancestorIds.add(nodeId);
      const candidate = dag.nodes.find((node) => node.node_id === nodeId);
      if (candidate) pending.push(...candidate.depends_on);
    }
    const reworkNodes = dag.nodes.filter((node) =>
      ancestorIds.has(node.node_id) && agentDagNodeRequiresModel(node) && node.role !== "reviewer"
    );
    const reworkTasks = reworkNodes.flatMap((node) => {
      const task = getAgentTask(workspaceId, node.task_id);
      return task ? [{ node, task }] : [];
    });
    const completedAttempts = reviewedNodes.length
      ? Math.max(...reviewedNodes.map(({ node }) => runs.filter((run) => run.node_run_id === node.node_id).length))
      : Number.POSITIVE_INFINITY;
    const maxAutoReworkRounds = Math.max(0, Math.min(3, Number(reviewerNode.metadata.max_auto_rework_rounds ?? 0)));
    const requiredRuns = reworkNodes.length + 1;
    const withinDagBudget = dag.budget_usage.agent_runs + requiredRuns <= dag.policy.max_total_agent_runs;
    const canRevise = Boolean(
      reviewerTask &&
      reviewedNodes.length &&
      reworkTasks.length === reworkNodes.length &&
      reworkTasks.length &&
      reworkTasks.every(({ task }) => task.permission_ceiling.autonomy_mode !== "review_first") &&
      completedAttempts <= maxAutoReworkRounds &&
      withinDagBudget
    );
    if (!withinDagBudget) budgetBlocked = true;
    if (!canRevise) continue;
    for (const { node } of reworkTasks) {
      revisionNodeIds.add(node.node_id);
      recoveryNodeIds.add(node.node_id);
    }
    recoveryNodeIds.add(reviewerNode.node_id);
    retryableReviewerNodeIds.push(reviewerNode.node_id);
  }

  let discoveredDownstream = true;
  while (discoveredDownstream) {
    discoveredDownstream = false;
    for (const node of dag.nodes) {
      const routeSourceIds = unique(node.metadata.route_source_node_ids);
      const failedRouteRecovery = node.metadata.skipped_reason === "upstream_route_not_selected"
        && node.metadata.route_failure === true && routeSourceIds.length > 0
        && routeSourceIds.every((sourceId) => node.depends_on.includes(sourceId) && recoveryNodeIds.has(sourceId)
          && dag.nodes.some((source) => source.node_id === sourceId && ["failed", "blocked", "skipped"].includes(source.status)));
      if (
        recoveryNodeIds.has(node.node_id) ||
        node.status !== "skipped" ||
        (node.metadata.skipped_reason !== "dependency_not_satisfied" && !failedRouteRecovery) ||
        !node.depends_on.some((dependency) => recoveryNodeIds.has(dependency))
      ) continue;
      recoveryNodeIds.add(node.node_id);
      discoveredDownstream = true;
    }
  }

  const retryable = recoveryNodeIds.size > 0;
  const reasonCode = retryable
    ? null
    : rejectedReviewers.length
      ? budgetBlocked ? "agent_dag_retry_budget_exhausted" : "agent_dag_retry_no_material_change"
      : "agent_dag_not_retryable";
  const reason = retryable
    ? revisionNodeIds.size
      ? `Retry will revise ${revisionNodeIds.size} upstream node${revisionNodeIds.size === 1 ? "" : "s"} before running the Reviewer again.`
      : `Retry will recover ${recoveryNodeIds.size} failed or blocked node${recoveryNodeIds.size === 1 ? "" : "s"}.`
    : reasonCode === "agent_dag_retry_budget_exhausted"
      ? "The DAG execution budget is exhausted, so upstream material cannot be revised before another review."
      : rejectedReviewers.length
        ? "Upstream work has reached its revision limit or cannot be revised, so another review would use unchanged material."
        : "Agent DAG has no recoverable failed or blocked nodes to retry.";
  return {
    retryable,
    reason_code: reasonCode,
    reason,
    recovery_node_ids: dag.nodes.filter((node) => recoveryNodeIds.has(node.node_id)).map((node) => node.node_id),
    revision_node_ids: dag.nodes.filter((node) => revisionNodeIds.has(node.node_id)).map((node) => node.node_id),
    rejected_reviewer_node_ids: retryableReviewerNodeIds,
  };
}

/**
 * Reconciles a DAG whose previous owner stopped mid-run: nodes still marked
 * running or accepted are settled from durable evidence, queued for a safe
 * replay or reattach, or blocked behind a dispatch-receipt Gate. The caller
 * holds the DAG lease, derives the DAG status and saves the DAG. Restart
 * recovery and a Runner that takes over an expired lease both use it, so a
 * takeover never mistakes an orphaned running node for a scheduler deadlock
 * (agent_dag_f96d1b42).
 */
export function reconcileInterruptedAgentDagNodes(input: {
  dag: AgentDagRecord;
  lease: { lease_id: string; fencing_token: number };
  reattachReservationIds: Set<string>;
  timestamp?: string;
}): { changed: boolean; requeued: boolean; waitingForReceiptReview: boolean; terminalEvidence: TerminalEvidence[] } {
  const { dag, reattachReservationIds } = input;
  const currentWorkspaceId = dag.workspace_id;
  const timestamp = input.timestamp || nowIso();
  let changed = false;
  let requeued = false;
  let waitingForReceiptReview = false;
  const terminalEvidence: TerminalEvidence[] = [];
    // A prior version recovered only the DAG's active projection and then
    // unconditionally requeued it.  That can overwrite a terminal task
    // mirror, or replay an attempt whose durable receipt is ambiguous.
    // Reconcile the projection with durable records for this generation
    // before deciding whether a node is safe to replay.
    const runs = listAgentRuns(currentWorkspaceId).filter((candidate) => candidate.workflow_run_id === dag.dag_id);
    for (const node of dag.nodes) {
      const task = getAgentTask(currentWorkspaceId, node.task_id);
      if (!task) continue;
      const generation = Number(node.metadata.execution_generation || 0);
      const nodeRuns = runs.filter((candidate) =>
        candidate.node_run_id === node.node_id && Number(candidate.metadata.execution_generation || 0) === generation,
      );
      const assignedRun = task.assigned_agent_run_id
        ? runs.find((candidate) => candidate.agent_run_id === task.assigned_agent_run_id) || null
        : null;
      const assignedGeneration = Number(assignedRun?.metadata.execution_generation || 0);
      if (assignedRun && assignedRun.node_run_id === node.node_id
        && ["running", "waiting_human"].includes(assignedRun.status)
        && (generation !== assignedGeneration || node.status !== task.status)) {
        node.status = task.status;
        node.metadata = {
          ...node.metadata,
          execution_generation: assignedGeneration,
          reconciled_after_restart: true,
          reconciled_at: timestamp,
        };
        changed = true;
        continue;
      }
      const terminalRun = nodeRuns.find((candidate) => {
        if (candidate.status === "failed" || candidate.status === "cancelled") return true;
        if (candidate.status !== "completed") return false;
        const result = listAgentResults(task.task_id).find((item) => item.agent_run_id === candidate.agent_run_id);
        return result?.status === "completed" && result.verification.status !== "rejected" &&
          isPlainObject(result.verification.evidence.completion_contract) &&
          result.verification.evidence.completion_contract.satisfied === true &&
          (task.status === "completed" || node.status === "completed" || node.metadata.completed_result_id === result.result_id);
      });
      const checkpoint = terminalRun?.session_id ? getLatestTaskCheckpoint(terminalRun.session_id, currentWorkspaceId) : null;
      const terminalStatus = checkpoint?.status === "failed"
        ? checkpoint.status
        : terminalRun?.status === "failed" || terminalRun?.status === "cancelled" || terminalRun?.status === "completed"
          ? terminalRun.status
          : null;
      const terminalEvidenceApplies = node.status === terminalStatus
        || node.status === "running"
        || node.status === "accepted"
        || task.assigned_agent_run_id === terminalRun?.agent_run_id;
      if (terminalStatus && terminalEvidenceApplies && (node.status !== terminalStatus || task.status !== terminalStatus)) {
        // Only a current-generation run or checkpoint establishes an
        // automatic terminal state. A task terminal state without that
        // evidence is handled as an ambiguous receipt below.
        const evidence: TerminalEvidence = {
          agent_run_id: terminalRun!.agent_run_id,
          node_id: node.node_id,
          execution_generation: generation,
        };
        terminalEvidence.push(evidence);
        if (task.status !== terminalStatus) {
          task.status = terminalStatus;
          saveAgentTask(task, { recovery: true, terminalEvidence: evidence });
        }
        node.status = terminalStatus;
        node.metadata = { ...node.metadata, reconciled_after_restart: true, reconciled_at: timestamp };
        changed = true;
        continue;
      }
      const activeRun = nodeRuns.find((candidate) => candidate.status === "running" || candidate.status === "waiting_human");
      if (activeRun && node.status !== task.status && ["queued", "accepted", "running", "blocked"].includes(task.status)) {
        node.status = task.status;
        node.metadata = { ...node.metadata, reconciled_after_restart: true, reconciled_at: timestamp };
        changed = true;
      }
    }
    for (const node of dag.nodes) {
      if (node.status !== "running" && node.status !== "accepted") continue;
      const generation = Number(node.metadata.execution_generation || 0);
      const nodeRuns = runs.filter((candidate) => candidate.node_run_id === node.node_id && Number(candidate.metadata.execution_generation || 0) === generation);
      const hasDurableReceipt = nodeRuns.some((candidate) => {
        const binding = candidate.metadata.dispatch_binding;
        return isReattachableRuntimeWorkerReceipt(dag, node, candidate) &&
          isPlainObject(binding) && reattachReservationIds.has(String(binding.reservation_id));
      });
      const inProcessRun = nodeRuns.find((candidate) => isReattachableInProcessCheckpoint(node, candidate, currentWorkspaceId));
      const hasInProcessCheckpoint = Boolean(inProcessRun);
      if (hasDurableReceipt || hasInProcessCheckpoint) {
        // The runner enters its reattach path from the queued frontier.
        // Preserve the AgentRun and immutable binding, then queue only the
        // projection; this cannot create a new Provider request.
        const task = getAgentTask(currentWorkspaceId, node.task_id);
        if (task && task.status !== "queued") {
          task.status = "queued";
          saveAgentTask(task, { recovery: true });
        }
        if (inProcessRun) {
          inProcessRun.error_code = "agent_dag_lease_lost";
          inProcessRun.error_message = "The in-process Control Plane owner exited; resume from the durable checkpoint.";
          saveAgentRun(inProcessRun, { recovery: true });
        }
        requeued = true;
        node.status = "queued";
        node.metadata = {
          ...node.metadata,
          next_execution_origin: hasInProcessCheckpoint ? "replay" : node.metadata.next_execution_origin,
          recovered_after_restart: true,
          recovered_after_lease_loss: true,
          recovered_at: timestamp,
        };
        appendAgentDagEvent({
          workspaceId: dag.workspace_id,
          dagId: dag.dag_id,
          nodeId: node.node_id,
          stateRevision: dag.state_revision,
          type: "run.resumed",
          payload: { recovery: "durable_in_process_checkpoint", checkpoint_status: getLatestTaskCheckpoint(inProcessRun?.session_id || "", currentWorkspaceId)?.status || null },
          idempotencyKey: `dag.recovery.in_process_checkpoint:${dag.dag_id}:${node.node_id}:${generation}`,
          fence: { lease_id: input.lease.lease_id, fencing_token: input.lease.fencing_token },
        });
        changed = true;
        continue;
      }
      const task = getAgentTask(currentWorkspaceId, node.task_id);
      if (nodeRuns.length || ["failed", "cancelled", "completed"].includes(task?.status || "")) {
        // A durable local run without a dispatch receipt cannot prove that
        // the Provider boundary was not crossed.  It requires explicit
        // review instead of a blind replay.
        const existingGate = typeof node.metadata.dispatch_receipt_gate_id === "string"
          ? getAgentDagGate(currentWorkspaceId, node.metadata.dispatch_receipt_gate_id)
          : null;
        const gate = existingGate?.status === "pending" ? existingGate : createAgentDagGate({
          dag,
          node,
          task: task!,
          config: {
            gate_type: "input",
            category: "dispatch_receipt",
            prompt: `The previous dispatch for "${node.name}" has no verifiable Runtime Worker receipt. Explicitly abandon it before retrying.`,
            input_schema: { type: "object", properties: { decision: { enum: ["abandon"] } }, required: ["decision"] },
            auto_resume: true,
          },
        });
        if (task && task.status !== "blocked") {
          task.status = "blocked";
          saveAgentTask(task, { recovery: true });
        }
        node.status = "blocked";
        node.metadata = { ...node.metadata, recovery_receipt_review_required: true, dispatch_receipt_gate_id: gate.gate_id, dispatch_reservation_id: typeof nodeRuns[0]?.metadata.dispatch_binding === "object" && nodeRuns[0].metadata.dispatch_binding ? String((nodeRuns[0].metadata.dispatch_binding as Record<string, unknown>).reservation_id || "") : null, error_code: "agent_dag_recovery_dispatch_receipt_required", recovered_at: timestamp };
        waitingForReceiptReview = true;
        changed = true;
        continue;
      }
      requeued = true;
      node.status = "queued";
      node.metadata = {
        ...node.metadata,
        next_execution_origin: "replay",
        recovered_after_restart: true,
        recovered_after_lease_loss: true,
        recovered_at: timestamp,
      };
      if (task) {
        task.status = "queued";
        task.assigned_agent_run_id = null;
        saveAgentTask(task, { recovery: true });
        appendAgentMessage({ workspaceId: currentWorkspaceId, dagId: dag.dag_id, taskId: task.task_id, messageType: "task.progress", correlationId: task.task_id, idempotencyKey: `task.restart-recovery:${task.task_id}:${dag.revision + 1}`, payload: { state: "queued_after_restart" }, artifactRefs: [] });
      }
      changed = true;
    }
  return { changed, requeued, waitingForReceiptReview, terminalEvidence };
}

export function recoverInterruptedAgentDags(workspaceId?: string): AgentDagRecord[] {
  const dags = workspaceId ? listAgentDags(workspaceId) : listAllAgentDags();
  const workspaceIds = [...new Set(dags.map(dag => dag.workspace_id))];
  const recovered: AgentDagRecord[] = [];
  for (const currentWorkspaceId of [...new Set(workspaceIds)]) {
    const activeRuns = listAgentRuns(currentWorkspaceId, "running");
    const activeWorkflowIds = new Set(activeRuns.filter((run) => run.node_run_id).map((run) => run.workflow_run_id));
    for (const dag of dags.filter((item) => item.workspace_id === currentWorkspaceId && (item.status === "running" ||
      ["completed", "failed", "cancelled"].includes(item.status) && activeWorkflowIds.has(item.dag_id) ||
      item.status === "waiting_human" && item.nodes.some((node) => node.status === "running" || node.status === "accepted")))) {
      const lease = getAgentDagLease(currentWorkspaceId, dag.dag_id);
      if (lease && Date.parse(lease.expires_at) > Date.now() && lease.status === "active") continue;
      reclaimExpiredAgentDagLease(currentWorkspaceId, dag.dag_id);
      const recoveryLease = acquireAgentDagLease({
        workspaceId: currentWorkspaceId,
        dagId: dag.dag_id,
        ownerId: `agent-dag-recovery:${process.pid}`,
      });
      if (!recoveryLease) continue;
      try {
        const timestamp = nowIso();
        if (["completed", "failed", "cancelled"].includes(dag.status)) {
          let reconciled = false;
          for (const run of activeRuns.filter((candidate) => candidate.workflow_run_id === dag.dag_id)) {
            const node = dag.nodes.find((candidate) => candidate.node_id === run.node_run_id);
            const task = node ? getAgentTask(currentWorkspaceId, node.task_id) : null;
            if (!node || !task || node.status !== task.status || !["completed", "failed"].includes(node.status)
              || Number(run.metadata.execution_generation || 0) !== Number(node.metadata.execution_generation || 0)
              || task.assigned_agent_run_id !== run.agent_run_id
              || run.session_id && isConversationTurnLeaseActive(getConversationTurnLease(currentWorkspaceId, run.session_id))) continue;
            const receipt = listAgentResults(task.task_id).find((result) => result.agent_run_id === run.agent_run_id && result.status === node.status
              && (result.status !== "completed" || result.verification.status === "verified"));
            if (!receipt) continue;
            run.status = receipt.status === "completed" ? "completed" : "failed";
            run.finished_at = receipt.created_at;
            run.error_code = receipt.error_code;
            if (run.status === "completed") run.error_message = null;
            run.metadata = { ...run.metadata, lifecycle_reconciliation: { result_id: receipt.result_id, reconciled_at: timestamp } };
            saveAgentRun(run, { recovery: true });
            reconciled = true;
          }
          if (reconciled) recovered.push(dag);
          continue;
        }
        const receiptRecovery = reconcileDispatchedAgentDagBudgetReservations({
          workspaceId: currentWorkspaceId,
          dagId: dag.dag_id,
          ownerId: `agent-dag-recovery:${process.pid}`,
          leaseId: recoveryLease.lease_id,
          fencingToken: recoveryLease.fencing_token,
        });
        const reattachReservationIds = new Set(receiptRecovery?.reattach_reservation_ids || []);
        const interruptedWhileRunning = dag.status === "running";
        const { changed, requeued, waitingForReceiptReview, terminalEvidence } = reconcileInterruptedAgentDagNodes({
          dag, lease: recoveryLease, reattachReservationIds, timestamp,
        });
        const pendingGate = listAgentDagGates(currentWorkspaceId, dag.dag_id).some((gate) => gate.status === "pending");
        // A DAG is terminal only when nothing is left to run. A failed node next
        // to queued or blocked work used to end the whole DAG here. A DAG that
        // was executing when its owner died also resumes the work recovery just
        // requeued: parked as waiting_human behind an unrelated pending Gate it
        // was never executed again (agent_dag_bfa24edf). The Runner derives
        // waiting_human or the terminal status once it has run. A DAG that was
        // already waiting on a person stays parked.
        const openWork = dag.nodes.some((node) => ["queued", "accepted", "running", "blocked"].includes(node.status));
        const unroutedFailure = dag.nodes.some((node) => node.status === "failed" && node.metadata.failure_routed !== true);
        const terminalNodeStatuses = dag.nodes.map((node) => node.status);
        dag.status = requeued && interruptedWhileRunning
          ? "ready"
          : pendingGate || waitingForReceiptReview
            ? "waiting_human"
            : openWork
              ? "ready"
              : unroutedFailure
                ? "failed"
                : terminalNodeStatuses.length > 0 && terminalNodeStatuses.every((status) => status === "cancelled")
                  ? "cancelled"
                  : terminalNodeStatuses.length > 0 && terminalNodeStatuses.every((status) => status === "completed" || status === "skipped")
                    ? "completed"
                    : "ready";
        if (changed) dag.revision += 1;
        dag.updated_at = timestamp;
        recovered.push(saveAgentDag(dag, {
          recovery: true,
          terminalEvidence,
          fence: { lease_id: recoveryLease.lease_id, fencing_token: recoveryLease.fencing_token },
        }));
      } finally {
        releaseAgentDagLease(recoveryLease);
      }
    }
  }
  return recovered;
}

export interface AggregationFailureRecoveryCandidate {
  workspace_id: string;
  dag_id: string;
  node_ids: string[];
  reason: string;
}

/**
 * Finds historical failed DAGs stranded by the pre dependency-consumer
 * completion gate. The operation is deliberately narrow and idempotent:
 * only failed DAGs with an all-join agent node whose persisted completion
 * issue mentions the old Web-evidence gate are returned.
 */
export function planAggregationFailureRecovery(workspaceId?: string): AggregationFailureRecoveryCandidate[] {
  const dags = workspaceId ? listAgentDags(workspaceId) : listAllAgentDags();
  const candidates: AggregationFailureRecoveryCandidate[] = [];
  for (const dag of dags) {
    if (dag.status !== "failed") continue;
    const nodeIds = dag.nodes.filter((node) => {
      if (node.status !== "failed" && node.status !== "blocked") return false;
      if (node.kind !== "agent_task" || node.join_policy !== "all" || !node.depends_on.length) return false;
      const task = getAgentTask(dag.workspace_id, node.task_id);
      const requestedTools = Array.isArray(task?.context.requested_allowed_tools)
        ? task!.context.requested_allowed_tools.filter((tool): tool is string => typeof tool === "string")
        : [];
      if (node.metadata.requires_live_verification === true || node.metadata.evidence_mode === "live_verified" || requestedTools.some((tool) => ["web_search", "web_fetch", "browser_navigate", "browser_snapshot"].includes(tool))) return false;
      const upstreamComplete = node.depends_on.every((dependencyId) => {
        const dependency = dag.nodes.find((candidate) => candidate.node_id === dependencyId);
        const result = dependency ? listAgentResults(dependency.task_id).at(-1) : null;
        return dependency?.status === "completed" && isConsumableAgentResult(result, node);
      });
      if (!upstreamComplete) return false;
      const result = task ? listAgentResults(task.task_id).at(-1) : null;
      const issues = result?.verification?.evidence?.completion_contract;
      const text = JSON.stringify(issues || node.metadata.completion_contract_issues || "");
      return /(?:requires web research|requires Web evidence|no successful web evidence)/iu.test(text);
    }).map((node) => node.node_id);
    const unresolvedNodeIds = dag.nodes
      .filter((node) => node.status === "failed" || node.status === "blocked")
      .map((node) => node.node_id);
    if (unresolvedNodeIds.some((nodeId) => !nodeIds.includes(nodeId))) continue;
    const hasOtherPendingGate = listAgentDagGates(dag.workspace_id, dag.dag_id).some((gate) =>
      gate.status === "pending" && !(gate.category === "completion_contract" && dag.nodes.some((node) =>
        nodeIds.includes(node.node_id) &&
        node.metadata.completion_limit_gate_id === gate.gate_id &&
        gate.node_id === node.node_id && gate.task_id === node.task_id
      ))
    );
    if (hasOtherPendingGate) continue;
    if (nodeIds.length) candidates.push({
      workspace_id: dag.workspace_id,
      dag_id: dag.dag_id,
      node_ids: nodeIds,
      reason: "legacy_aggregation_web_evidence_gate",
    });
  }
  return candidates;
}

/** Applies a planned repair, or returns the same plan in dry-run mode. */
export function repairAggregationFailureDags(input: { workspaceId?: string; dagId?: string; dryRun?: boolean; actor?: string }): AggregationFailureRecoveryCandidate[] {
  const plan = planAggregationFailureRecovery(input.workspaceId).filter((candidate) => !input.dagId || candidate.dag_id === input.dagId);
  if (input.dryRun !== false) return plan;
  const actor = input.actor || "system:aggregation-recovery";
  const repaired: AggregationFailureRecoveryCandidate[] = [];
  for (const candidate of plan) {
    const lease = acquireAgentDagLease({ workspaceId: candidate.workspace_id, dagId: candidate.dag_id, ownerId: `agent-dag-aggregation-repair:${process.pid}` });
    if (!lease) continue;
    try {
      const repair = () => runJsonStorageTransaction(() => {
        // Re-plan under the lease so a concurrent retry or state edit cannot
        // turn a formerly eligible historical DAG into a repair target.
        const current = planAggregationFailureRecovery(candidate.workspace_id)
          .find((item) => item.dag_id === candidate.dag_id);
        const dag = getAgentDag(candidate.workspace_id, candidate.dag_id);
        if (!current || !dag || dag.status !== "failed") return false;
        // Pin every upstream result before the repaired join can be queued.
        // Existing pins are authoritative: a dangling or non-completed pin is
        // evidence loss, not an invitation to silently adopt a newer result.
        for (const nodeId of current.node_ids) {
          const node = dag.nodes.find((item) => item.node_id === nodeId);
          if (!node) return false;
          const bindings = isPlainObject(node.metadata.dependency_result_bindings)
            ? { ...node.metadata.dependency_result_bindings } as Record<string, unknown>
            : {};
          for (const dependencyId of node.depends_on) {
            const dependency = dag.nodes.find((item) => item.node_id === dependencyId);
            if (!dependency) return false;
            const results = listAgentResults(dependency.task_id);
            const existing = isPlainObject(bindings[dependencyId]) ? bindings[dependencyId] as Record<string, unknown> : null;
            const pinnedResultId = typeof existing?.result_id === "string" ? existing.result_id : null;
            const result = pinnedResultId
              ? results.find((item) => item.result_id === pinnedResultId)
              : results.at(-1);
            if (!result || !isConsumableAgentResult(result, node) || (existing && !pinnedResultId)) return false;
            if (!existing) bindings[dependencyId] = {
              result_id: result.result_id,
              state_revision: result.state_revision ?? null,
              generated_at: result.generated_at ?? result.created_at,
              bound_at: nowIso(),
            };
          }
          node.metadata = { ...node.metadata, dependency_result_bindings: bindings };
        }
        let changed = false;
        const cancelledGateIds: string[] = [];
        for (const nodeId of current.node_ids) {
          const node = dag.nodes.find((item) => item.node_id === nodeId);
          const task = node ? getAgentTask(dag.workspace_id, node.task_id) : null;
          if (!node || !task || !["failed", "blocked"].includes(node.status)) continue;
          const legacyGateId = typeof node.metadata.completion_limit_gate_id === "string"
            ? node.metadata.completion_limit_gate_id
            : null;
          const legacyGate = legacyGateId ? getAgentDagGate(dag.workspace_id, legacyGateId) : null;
          if (legacyGate && legacyGate.status === "pending" && legacyGate.category === "completion_contract" && legacyGate.dag_id === dag.dag_id && legacyGate.node_id === node.node_id && legacyGate.task_id === task.task_id) {
            legacyGate.status = "cancelled";
            legacyGate.response = { reason: "obsolete_legacy_aggregation_web_evidence_gate" };
            legacyGate.resolved_at = nowIso();
            legacyGate.resolved_by = actor;
            writePrimaryAgentDagGate(legacyGate);
            write(scopedTarget(AGENT_DAG_GATES_DIR, legacyGate.workspace_id, legacyGate.gate_id), legacyGate);
            appendAgentMessage({ workspaceId: legacyGate.workspace_id, dagId: legacyGate.dag_id, taskId: legacyGate.task_id, messageType: "gate.resolved", correlationId: legacyGate.gate_id, idempotencyKey: `gate.cancelled:legacy-aggregation:${legacyGate.gate_id}`, payload: { gate_id: legacyGate.gate_id, status: "cancelled", reason: "obsolete_legacy_aggregation_web_evidence_gate" }, artifactRefs: [] });
            cancelledGateIds.push(legacyGate.gate_id);
          }
          node.status = "queued";
          const metadata = { ...node.metadata };
          for (const key of ["completion_attempts", "completion_no_progress_count", "completion_last_progress_key", "completion_contract_issues", "completion_limit_reason", "completion_limit_gate_id"]) delete metadata[key];
          node.metadata = { ...metadata, recovery_reason: current.reason, recovery_actor: actor, recovery_repaired_at: nowIso(), next_execution_origin: "recovery" };
          task.status = "queued";
          task.assigned_agent_run_id = null;
          saveAgentTask(task, { recovery: true });
          changed = true;
        }
        if (!changed) return false;
        dag.status = "ready";
        dag.revision += 1;
        dag.updated_at = nowIso();
        saveAgentDag(dag, { recovery: true, fence: { lease_id: lease.lease_id, fencing_token: lease.fencing_token } });
        appendAgentDagEvent({ workspaceId: dag.workspace_id, dagId: dag.dag_id, nodeId: dag.dag_id, stateRevision: dag.state_revision, type: "run.resumed", payload: { recovery: "legacy_aggregation_web_evidence_gate", actor, node_ids: current.node_ids, cancelled_gate_ids: cancelledGateIds }, idempotencyKey: `dag.recovery.aggregation:${dag.dag_id}:${dag.revision}` });
        return true;
      });
      const changed = withWorkflowRuntimeRelationalTransaction(repair) ?? repair();
      if (changed) repaired.push(candidate);
    } finally {
      releaseAgentDagLease(lease);
    }
  }
  return repaired;
}
