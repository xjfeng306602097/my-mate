import { getAgentDag, getAgentTask, listAgentResults } from "./agent-orchestration-store.js";
import type { SessionRecord } from "./types.js";
import {
  dependencyResultFieldDigest,
  dependencyResultFieldPage,
  validateDependencyResultBinding,
  type DependencyResultFieldName,
} from "./dependency-result-content.js";

export class AgentDependencyResultReadError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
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
  if (value === "summary" || value === "typed_output") return value;
  throw new AgentDependencyResultReadError("agent_dependency_result_invalid_field", "field must be summary or typed_output.");
}

/**
 * Resolves a short dependency reference without granting arbitrary Result
 * reads: the current task must directly depend on the producer node in the
 * same workspace and DAG, and callers must present the exact field digest.
 */
export function readAgentDependencyResultPage(input: {
  session: SessionRecord;
  resultId: string;
  field: unknown;
  digest: unknown;
  page: unknown;
  pageBytes?: unknown;
}): Record<string, unknown> {
  const workspaceId = input.session.workspace_id || "default";
  const { dagId, taskId } = taskIdentity(input.session);
  const dag = getAgentDag(workspaceId, dagId);
  const task = getAgentTask(workspaceId, taskId);
  if (!dag || !task || task.dag_id !== dag.dag_id) {
    throw new AgentDependencyResultReadError("agent_dependency_result_not_authorized", "The current DAG task is not available in this workspace.");
  }
  const consumer = dag.nodes.find((node) => node.task_id === taskId);
  if (!consumer) throw new AgentDependencyResultReadError("agent_dependency_result_not_authorized", "The current task is not part of the requested DAG.");
  const resultId = typeof input.resultId === "string" ? input.resultId.trim() : "";
  const digest = typeof input.digest === "string" ? input.digest.trim() : "";
  if (!resultId || !digest) throw new AgentDependencyResultReadError("agent_dependency_result_invalid_request", "result_id and digest are required.");
  const field = fieldName(input.field);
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
  if (!source || !expectedNode || !binding) {
    throw new AgentDependencyResultReadError("agent_dependency_result_not_authorized", "The result is not the pinned direct dependency of this task.");
  }
  try {
    validateDependencyResultBinding({ binding, result: source, expectedNode, expectedTaskId: expectedNode.task_id, context: "dependency" });
  } catch (error) {
    throw new AgentDependencyResultReadError(
      typeof (error as { code?: unknown })?.code === "string" ? String((error as { code: string }).code) : "agent_dependency_result_binding_mismatch",
      error instanceof Error ? error.message : "The dependency result binding is invalid.",
    );
  }
  const value = field === "summary" ? source.summary : source.typed_output ?? source.output;
  const actualDigest = dependencyResultFieldDigest(value);
  if (digest !== actualDigest) throw new AgentDependencyResultReadError("agent_dependency_result_digest_mismatch", "The dependency result field digest does not match the persisted content.");
  const page = typeof input.page === "number" ? input.page : Number(input.page);
  const pageBytes = typeof input.pageBytes === "number" ? input.pageBytes : Number(input.pageBytes || 8 * 1024);
  const slice = dependencyResultFieldPage(value, page, pageBytes);
  if (!slice) throw new AgentDependencyResultReadError("agent_dependency_result_page_out_of_range", "The requested dependency result page does not exist.");
  return {
    ok: true,
    result_id: source.result_id,
    field,
    digest: actualDigest,
    encoding: "canonical-json",
    ...slice,
  };
}
