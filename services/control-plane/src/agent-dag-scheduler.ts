// Dependency readiness and node execution helpers for scheduling.
import { getAgentTask, listAgentResults } from "./agent-orchestration-store.js";
import { appendAgentDagEvent } from "./agent-dag-event-store.js";
import { captureAgentDagEvidence } from "./agent-dag-evidence-store.js";
import type { AgentDagEventRecord, AgentDagEventType, AgentDagNode, AgentDagRecord, AgentDependencyResultBundle, AgentTaskRecord } from "./types.js";
import { isPlainObject } from "./utils.js";
import { dependencyResultContentDigest, dependencyResultFieldDigest, dependencySummaryDuplicatePath } from "./dependency-result-content.js";
import { runtimeNodeStatePath } from "./dag-definition-runtime-adapter.js";
import { type AgentTurnDispatcher } from "./agent-turn-dispatcher.js";
import { activeLeaseFence } from "./agent-dag-runtime-shared.js";
import { valueAtPath } from "./agent-dag-paths.js";
import { successfulDependencyStatus } from "./agent-dag-completion.js";
import { dependencyResultManifestBundle } from "./agent-dag-dependencies.js";
import { requiresAgentExecution } from "./agent-dag-node-kind.js";
export { requiresAgentExecution } from "./agent-dag-node-kind.js";

export function appendDagNodeEvent(input: {
  dag: AgentDagRecord;
  node: AgentDagNode;
  type: AgentDagEventType;
  payload?: Record<string, unknown>;
  idempotencySuffix?: string;
}): AgentDagEventRecord {
  const generation = Number(input.node.metadata.execution_generation || 0);
  return appendAgentDagEvent({
    workspaceId: input.dag.workspace_id,
    dagId: input.dag.dag_id,
    nodeId: input.node.node_id,
    stateRevision: input.dag.state_revision,
    type: input.type,
    payload: { execution_generation: generation, ...(input.payload || {}) },
    idempotencyKey: `${input.type}:${input.node.node_id}:${generation}${input.idempotencySuffix ? `:${input.idempotencySuffix}` : ""}`,
    fence: activeLeaseFence(input.dag.dag_id),
  });
}

export function nodeExecutionInput(dag: AgentDagRecord, node: AgentDagNode, task: AgentTaskRecord): Record<string, unknown> {
  return {
    state_revision: dag.state_revision,
    state_input: Object.fromEntries(Object.entries(node.state_input).map(([name, statePath]) => [name, valueAtPath(dag.state, runtimeNodeStatePath(dag, statePath))])),
    mission_inputs: isPlainObject(task.context.mission_inputs) ? task.context.mission_inputs : {},
    dependency_results: node.depends_on.length ? dependencyResultManifestBundle(dag, node) : { dag_id: dag.dag_id, state_revision: dag.state_revision, dependencies: [] },
    human_gate_response: valueAtPath(dag.state, `human_gates.${node.node_id}`) ?? null,
  };
}

export function captureDagNodeEvidence(input: {
  dag: AgentDagRecord;
  node: AgentDagNode;
  kind: "input" | "output";
  value: unknown;
}): AgentDagEventRecord {
  const evidence = captureAgentDagEvidence({
    workspaceId: input.dag.workspace_id,
    dagId: input.dag.dag_id,
    nodeId: input.node.node_id,
    kind: input.kind,
    value: input.value,
  });
  return appendDagNodeEvent({
    dag: input.dag,
    node: input.node,
    type: input.kind === "input" ? "node.input.captured" : "node.output.captured",
    payload: { evidence },
  });
}

export function resolvedDependencyStatus(status: AgentDagNode["status"]): boolean {
  // An unrouted blocked node is still waiting for intervention and must not
  // resolve ordinary dependency joins. Explicit blocked/outcome edges are
  // resolved through explicitRouteState instead.
  return status === "completed" || status === "skipped" || status === "failed" || status === "cancelled";
}

export function dependenciesSatisfied(dag: AgentDagRecord, node: AgentDagNode): boolean {
  if (!node.depends_on.length) return true;
  const dependencies = node.depends_on.map((dependency) => dag.nodes.find((candidate) => candidate.node_id === dependency)).filter(Boolean) as AgentDagNode[];
  const completed = dependencies.filter((dependency) => successfulDependencyStatus(dependency.status)).length;
  if (node.join_policy === "any") return completed >= 1;
  if (node.join_policy === "quorum") return completed >= (node.join_quorum || dependencies.length);
  return completed === dependencies.length;
}

export function dependenciesResolved(dag: AgentDagRecord, node: AgentDagNode): boolean {
  if (!node.depends_on.length) return true;
  const dependencies = node.depends_on
    .map((dependency) => dag.nodes.find((candidate) => candidate.node_id === dependency))
    .filter(Boolean) as AgentDagNode[];
  return dependencies.length === node.depends_on.length
    && dependencies.every((dependency) => resolvedDependencyStatus(dependency.status));
}

export function unsupportedDependencyReaderNodeIds(dag: AgentDagRecord, dispatcher: AgentTurnDispatcher): string[] {
  if (dispatcher.capabilities.dependency_result_reader === true || dispatcher.capabilities.dependency_result_inline === true) return [];
  return dag.nodes
    .filter((node) => {
      if (!requiresAgentExecution(node) || !node.depends_on.length) return false;
      const task = getAgentTask(dag.workspace_id, node.task_id);
      return Boolean(task && !task.binding_snapshot.tool_policy.denied_tools.includes("agent_dependency_result_read"));
    })
    .map((node) => node.node_id);
}

/**
 * Worker turns receive immutable dependency records in their dispatch input.
 * A compacted field instead points at the Control Plane page reader, which is
 * intentionally unavailable across this execution boundary.
 */
export function workerDependencyBundleValidationError(
  bundle: AgentDependencyResultBundle,
  dag?: AgentDagRecord,
  consumerNode?: AgentDagNode,
): string | null {
  if (bundle.schema_version !== 1 || !bundle.dag_id || !Number.isInteger(bundle.state_revision) || !Array.isArray(bundle.dependencies)) {
    return "invalid_bundle";
  }
  const permitsPartialBranches = consumerNode?.join_policy === "quorum" || consumerNode?.join_policy === "any";
  for (const dependency of bundle.dependencies) {
    if (dependency.result === null || dependency.result === undefined) {
      if (dependency.node_status === "skipped" && dependency.result_binding == null) continue;
      if (
        permitsPartialBranches &&
        dependency.result_binding == null &&
        (dependency.node_status === "failed" || dependency.node_status === "cancelled" || dependency.node_status === "blocked" || dependency.node_status === "queued" || dependency.node_status === "running")
      ) {
        continue;
      }
      return "malformed_dependency";
    }
    if (typeof dependency.node_id !== "string" || !dependency.node_id) return "malformed_dependency";
    let result = dependency.result;
    const producer = dag?.dag_id === bundle.dag_id ? dag.nodes.find(node => node.node_id === dependency.node_id) : undefined;
    // Control nodes hand off DAG-owned values. Compare the exact frozen
    // payload before accepting an entry without an Agent result binding.
    if (producer && !requiresAgentExecution(producer) && !dependency.result_binding && producer.status === dependency.node_status) {
      const expected = producer.kind === "human_gate" && producer.metadata.gate_status
        ? { status: producer.status, typed_output: { gate_id: producer.metadata.gate_id, gate_status: producer.metadata.gate_status, response: producer.metadata.gate_response || {} }, artifact_refs: [], evidence_refs: [`agent-dag-gate:${producer.metadata.gate_id}`] }
        : producer.metadata.control_output ? { status: producer.status, typed_output: producer.metadata.control_output, artifact_refs: [], evidence_refs: [] } : null;
      if (expected && dependencyResultFieldDigest(result) === dependencyResultFieldDigest(expected)) continue;
    }
    // Validate a duplicate marker against the original result, keeping the
    // bounded representation sent to the model unchanged.
    if (producer && dependency.result_binding && isPlainObject(result.summary) && isPlainObject(result.summary.duplicate_of)) {
      const marker = result.summary;
      const original = listAgentResults(producer.task_id).find(item => item.result_id === dependency.result_binding!.result_id);
      const duplicatePath = original && dependencySummaryDuplicatePath(original.summary, result.typed_output);
      if (original && duplicatePath && marker.content_digest === dependencyResultFieldDigest(original.summary) &&
          dependencyResultFieldDigest(marker.duplicate_of) === dependencyResultFieldDigest({ field: "typed_output", path: duplicatePath })) {
        result = { ...result, summary: original.summary };
      }
    }
    if (typeof result === "object" && !Array.isArray(result) && [result.summary, result.typed_output].some((field) =>
      Boolean(field && typeof field === "object" && !Array.isArray(field) &&
        ((field as Record<string, unknown>).truncated === true || typeof (field as Record<string, unknown>).content_ref === "string")))) {
      return "unresolved_page_reference";
    }
    if (typeof result !== "object" || Array.isArray(result) ||
      result.schema_version !== 1 ||
      typeof result.result_id !== "string" || !result.result_id ||
      typeof result.agent_run_id !== "string" || !result.agent_run_id ||
      typeof result.producer_node_id !== "string" || result.producer_node_id !== dependency.node_id ||
      typeof result.producer_task_id !== "string" || !result.producer_task_id ||
      typeof result.producer_result_id !== "string" || result.producer_result_id !== result.result_id ||
      typeof result.summary !== "string" || !result.typed_output || typeof result.typed_output !== "object" || Array.isArray(result.typed_output) ||
      !(typeof result.state_revision === "number" || result.state_revision === null) ||
      typeof result.generated_at !== "string" || !result.generated_at) {
      return "malformed_result";
    }
    const resultRecord = result as Record<string, unknown>;
    const binding = dependency.result_binding;
    if (!binding || binding.result_id !== result.result_id || binding.producer_node_id !== result.producer_node_id ||
      binding.producer_task_id !== result.producer_task_id || !binding.result_digest || binding.result_digest !== resultRecord.result_digest ||
      binding.state_revision !== result.state_revision || binding.generated_at !== result.generated_at ||
      binding.agent_run_id !== result.agent_run_id ||
      resultRecord.content_digest !== dependencyResultContentDigest(result.summary, result.typed_output)) {
      return "binding_mismatch";
    }
    if (result.evidence_refs_truncated === true || resultRecord.artifact_refs_manifest !== undefined || resultRecord.sources_manifest !== undefined ||
      !Array.isArray(result.artifact_refs) || !Array.isArray(result.evidence_refs) ||
      result.artifact_refs.some((artifact) => isPlainObject(artifact) && isPlainObject(artifact.metadata) && artifact.metadata.truncated === true)) {
      return "unresolved_compacted_reference";
    }
  }
  return null;
}

