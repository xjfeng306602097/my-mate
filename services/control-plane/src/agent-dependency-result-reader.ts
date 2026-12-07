import { getAgentDag, getAgentTask, listAgentResults } from "./agent-orchestration-store.js";
import type { AgentDagRecord, AgentDagNode, AgentTaskRecord, SessionRecord } from "./types.js";
import {
  dependencyResultContentDigest,
  DEPENDENCY_RESULT_FIELDS,
  dependencyResultFieldDigest,
  dependencyResultFieldPage,
  validateDependencyResultBinding,
  type DependencyResultFieldName,
} from "./dependency-result-content.js";
import { getSession } from "./session-store.js";
import { dependencyWebSources, rootSessionFor } from "./web-source-store.js";
import { getAgentRun } from "./agent-runtime-store.js";
import { listConversationActions } from "./conversation-action-store.js";
import { publicConversationActionValue } from "./conversation-action-presentation.js";
import type { AgentResultRecord } from "./types.js";

/** Only successful workspace receipts from the pinned producer's own run are shareable. */
export function dependencyWorkspaceReceipts(dag: AgentDagRecord, consumer: AgentTaskRecord | null, producer: AgentDagNode, result: AgentResultRecord) {
  if (!consumer?.permission_ceiling.allowed_tools.includes("agent_dependency_result_read") ||
    consumer.binding_snapshot.tool_policy.denied_tools.includes("agent_dependency_result_read") ||
    dag.orchestrator_binding.tool_policy.denied_tools.includes("agent_dependency_result_read")) return [];
  const run = getAgentRun(result.agent_run_id);
  const sessionId = run?.session_id;
  const child = sessionId ? getSession(sessionId) : null;
  if (!run || !child || run.workspace_id !== dag.workspace_id || run.workflow_run_id !== dag.dag_id || run.node_run_id !== producer.node_id ||
    (child.workspace_id || "default") !== dag.workspace_id || child.metadata?.agent_dag_id !== dag.dag_id || child.metadata?.agent_task_id !== producer.task_id ||
    child.metadata?.parent_agent_run_id !== run.agent_run_id) return [];
  const scope = consumer.permission_ceiling;
  const project = child.metadata?.local_project_id || getSession(dag.session_id)?.metadata?.local_project_id;
  // Command output can refer to any producer input path. Share it only when
  // the consumer's path restrictions are already enforced on that producer.
  const producerTask = getAgentTask(dag.workspace_id, producer.task_id);
  if (!producerTask?.permission_ceiling.workspace_read) return [];
  const producerScopes = [dag.orchestrator_binding.workspace_policy, producerTask.permission_ceiling];
  const alreadyEnforced = (restriction: { read_globs?: string[]; deny_globs?: string[] }) => {
    const read = restriction.read_globs || [];
    return (!read.length || read.includes("**/*") || producerScopes.some(scope =>
      scope.read_globs?.length === read.length && read.every(glob => scope.read_globs!.includes(glob)))) &&
      (restriction.deny_globs || []).every(glob => producerScopes.some(scope => scope.deny_globs?.includes(glob)));
  };
  const policies = [dag.orchestrator_binding.workspace_policy, consumer.binding_snapshot.workspace_policy];
  if (!scope.workspace_read || !alreadyEnforced(scope) ||
    policies.some(policy => !policy.read || !alreadyEnforced(policy) ||
      policy.allowed_project_ids.length && (typeof project !== "string" || !policy.allowed_project_ids.includes(project)))) return [];
  const visited = new Set([consumer.task_id]);
  for (let parentId = consumer.parent_task_id; parentId;) {
    if (visited.has(parentId)) return [];
    visited.add(parentId);
    const parent = getAgentTask(dag.workspace_id, parentId);
    if (!parent || parent.dag_id !== dag.dag_id || !parent.permission_ceiling.workspace_read || !alreadyEnforced(parent.permission_ceiling)) return [];
    parentId = parent.parent_task_id;
  }
  const refs = new Set(result.evidence_refs || []);
  return listConversationActions(child.session_id).filter(action => refs.has(action.action_id) && action.workspace_id === dag.workspace_id &&
    action.session_id === child.session_id && action.status === "succeeded" && action.result?.ok === true &&
    (action.tool_name === "workspace_diff" && action.result.transaction || action.tool_name === "workspace_run_command" &&
      action.result.network === "disabled" && typeof action.result.exit_code === "number"))
    .map(action => ({ action_id: action.action_id, tool_name: action.tool_name, created_at: action.created_at,
      result: publicConversationActionValue(action.result) }));
}

export class AgentDependencyResultReadError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** Direct inputs or explicitly assigned upstream targets, within this DAG. */
export function isAuthorizedAgentReviewTarget(dag: AgentDagRecord, consumer: AgentDagNode, producer: AgentDagNode, task: AgentTaskRecord | null): boolean {
  if (consumer.role !== "reviewer") return false;
  if (consumer.depends_on.includes(producer.node_id)) return true;
  const explicit = task?.context.review_task_id === producer.task_id
    || Array.isArray(task?.context.review_task_ids) && task.context.review_task_ids.includes(producer.task_id);
  if (!explicit && producer.reviewer_node_id !== consumer.node_id) return false;
  const pending = [...consumer.depends_on];
  const seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (id === producer.node_id) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(dag.nodes.find(node => node.node_id === id)?.depends_on || []));
  }
  return false;
}

function taskIdentity(session: SessionRecord): { dagId: string; taskId: string } {
  const dagId = typeof session.metadata?.agent_dag_id === "string" ? session.metadata.agent_dag_id : "";
  const taskId = typeof session.metadata?.agent_task_id === "string" ? session.metadata.agent_task_id : "";
  if (!dagId || !taskId) {
    throw new AgentDependencyResultReadError("agent_dependency_result_not_authorized", "Dependency result pages are only available to an executing DAG task.");
  }
  return { dagId, taskId };
}

function fieldName(value: unknown): DependencyResultFieldName {
  const field = DEPENDENCY_RESULT_FIELDS.find(candidate => candidate === value);
  if (field) return field;
  throw new AgentDependencyResultReadError("agent_dependency_result_invalid_field", `field must be one of: ${DEPENDENCY_RESULT_FIELDS.join(", ")}.`);
}

/**
 * Resolves a short dependency reference without granting arbitrary Result
 * reads: the current task must directly depend on the producer node in the
 * same workspace and DAG, or be its explicitly assigned Reviewer with a
 * pinned review result. Callers must present the exact field digest.
 */
export function resolveAgentDependencyResultField(input: {
  session: SessionRecord;
  resultId: string;
  field: unknown;
  digest: unknown;
}): { resultId: string; field: DependencyResultFieldName; digest: string; value: unknown } {
  const workspaceId = input.session.workspace_id || "default";
  const { dagId, taskId } = taskIdentity(input.session);
  const dag = getAgentDag(workspaceId, dagId);
  const task = getAgentTask(workspaceId, taskId);
  if (!dag || !task || task.dag_id !== dag.dag_id) {
    throw new AgentDependencyResultReadError("agent_dependency_result_not_authorized", "The current DAG task is not available in this workspace.");
  }
  if (task.assigned_agent_run_id && task.assigned_agent_run_id !== input.session.metadata?.parent_agent_run_id) {
    throw new AgentDependencyResultReadError("agent_dependency_result_not_authorized", "Dependency reads require the current assigned task run.");
  }
  const consumer = dag.nodes.find((node) => node.task_id === taskId);
  if (!consumer) throw new AgentDependencyResultReadError("agent_dependency_result_not_authorized", "The current task is not part of the requested DAG.");
  if (task.binding_snapshot.tool_policy.denied_tools.includes("agent_dependency_result_read") ||
    dag.orchestrator_binding.tool_policy.denied_tools.includes("agent_dependency_result_read")) {
    throw new AgentDependencyResultReadError("agent_dependency_result_not_authorized", "Dependency reads are denied by the frozen task or parent policy.");
  }
  const resultId = typeof input.resultId === "string" ? input.resultId.trim() : "";
  const digest = typeof input.digest === "string" ? input.digest.trim() : "";
  if (!resultId || !digest) throw new AgentDependencyResultReadError("agent_dependency_result_invalid_request", "result_id and digest are required.");
  const field = fieldName(input.field);
  if (field === "workspace_receipts" && !task.assigned_agent_run_id) {
    throw new AgentDependencyResultReadError("agent_dependency_result_not_authorized", "Workspace receipts require the current assigned task run.");
  }
  const bindings = consumer.metadata.dependency_result_bindings;
  const pinnedBindings = bindings && typeof bindings === "object" && !Array.isArray(bindings)
    ? bindings as Record<string, unknown>
    : {};
  let source: ReturnType<typeof listAgentResults>[number] | null = null;
  let expectedNode: typeof consumer | null = null;
  let binding: Record<string, unknown> | null = null;
  for (const dependencyId of consumer.depends_on) {
    const upstream = dag.nodes.find((node) => node.node_id === dependencyId);
    const candidateBinding = pinnedBindings[dependencyId];
    if (!upstream || !candidateBinding || typeof candidateBinding !== "object" || Array.isArray(candidateBinding)) continue;
    const candidate = listAgentResults(upstream.task_id).find((result) => result.result_id === resultId) || null;
    if (candidate) {
      source = candidate;
      expectedNode = upstream;
      binding = candidateBinding as Record<string, unknown>;
      break;
    }
  }
  // Assigned review targets can be upstream through a synthesis node. Grant
  // only this Reviewer's frozen result pin, never arbitrary ancestor reads.
  if (!source && consumer.role === "reviewer") {
    const reviewBindings = consumer.metadata.review_result_bindings as Record<string, unknown> | undefined;
    for (const upstream of dag.nodes.filter((node) => isAuthorizedAgentReviewTarget(dag, consumer, node, task))) {
      const reviewBinding = reviewBindings?.[upstream.task_id];
      if (!reviewBinding || typeof reviewBinding !== "object" || Array.isArray(reviewBinding)) continue;
      const candidate = listAgentResults(upstream.task_id).find((result) => result.result_id === resultId);
      if (!candidate) continue;
      source = candidate;
      expectedNode = upstream;
      binding = reviewBinding as Record<string, unknown>;
      break;
    }
  }
  if (!source || !expectedNode || !binding) {
    throw new AgentDependencyResultReadError("agent_dependency_result_not_authorized", "The result is not a pinned direct dependency or an explicitly assigned review target of this task.");
  }
  try {
    validateDependencyResultBinding({ binding, result: source, expectedNode, expectedTaskId: expectedNode.task_id, context: "dependency" });
  } catch (error) {
    throw new AgentDependencyResultReadError(
      typeof (error as { code?: unknown })?.code === "string" ? String((error as { code: string }).code) : "agent_dependency_result_binding_mismatch",
      error instanceof Error ? error.message : "The dependency result binding is invalid.",
    );
  }
  const dagSession = field === "sources" ? getSession(dag.session_id) : null;
  const receipts = field === "workspace_receipts" ? dependencyWorkspaceReceipts(dag, task, expectedNode, source) : undefined;
  if (receipts && !receipts.length) {
    throw new AgentDependencyResultReadError("agent_dependency_result_not_authorized", "No workspace receipts are available within this dependency's review permissions.");
  }
  const value = receipts ?? (field === "sources" ? dependencyWebSources(dagSession ? rootSessionFor(dagSession) : dag.session_id, source.evidence_refs || [])
    : field === "artifact_refs" ? source.artifact_refs : field === "summary" ? source.summary : source.typed_output ?? source.output);
  const actualDigest = dependencyResultFieldDigest(value);
  if (digest !== actualDigest && !((field === "summary" || field === "typed_output") &&
    digest === dependencyResultContentDigest(source.summary, source.typed_output ?? source.output))) {
    throw new AgentDependencyResultReadError("agent_dependency_result_digest_mismatch", "The dependency result digest does not match the persisted field or complete content.");
  }
  return { resultId: source.result_id, field, digest: actualDigest, value };
}

export function readAgentDependencyResultPage(input: {
  session: SessionRecord; resultId: string; field: unknown; digest: unknown; page: unknown; pageBytes?: unknown;
}): Record<string, unknown> {
  const { resultId, field, digest, value } = resolveAgentDependencyResultField(input);
  const page = typeof input.page === "number" ? input.page : Number(input.page);
  const pageBytes = typeof input.pageBytes === "number" ? input.pageBytes : Number(input.pageBytes || 8 * 1024);
  const slice = dependencyResultFieldPage(value, page, pageBytes);
  if (!slice) throw new AgentDependencyResultReadError("agent_dependency_result_page_out_of_range", "The requested dependency result page does not exist.");
  return {
    ok: true,
    result_id: resultId,
    field,
    digest,
    encoding: "canonical-json",
    ...slice,
    has_more: slice.next_offset_bytes !== null,
    next_page: slice.next_offset_bytes !== null ? slice.page + 1 : null,
    continuation: slice.next_offset_bytes !== null ? {
      tool_name: "agent_dependency_result_read",
      arguments: { result_id: resultId, field, digest, page: slice.page + 1 },
    } : null,
    continuation_instruction: slice.next_offset_bytes !== null
      ? "This is only one page of the dependency field, not a truncated source record. Call agent_dependency_result_read with continuation.arguments for the next page. For the complete field, concatenate content from every page in order, then parse canonical JSON. tool_result_read does not advance dependency pages."
      : "This is the last page of the dependency field. For the complete field, concatenate content from every page in order, then parse canonical JSON.",
  };
}
