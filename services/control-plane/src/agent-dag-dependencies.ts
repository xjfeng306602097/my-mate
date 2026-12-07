// Dependency result bundles and reviewer input binding.
import { getAgentDagGate, getAgentTask, listAgentResults, saveAgentDag, saveAgentResult } from "./agent-orchestration-store.js";
import { createAgentRun, listAgentRuns, saveAgentRun } from "./agent-runtime-store.js";
import { dependencyWebSources, rootSessionFor } from "./web-source-store.js";
import { getSession } from "./session-store.js";
import { runJsonStorageTransaction } from "./storage-backend.js";
import type { AgentArtifactReference, AgentDagNode, AgentDagRecord, AgentDependencyResult, AgentDependencyResultBinding, AgentDependencyResultBundle, AgentDependencyTruncation, AgentResultRecord, AgentTaskRecord } from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";
import { dependencyWorkspaceReceipts, isAuthorizedAgentReviewTarget } from "./agent-dependency-result-reader.js";
import { dependencyResultContentDigest, dependencyResultFieldDigest, dependencyResultDigest, dependencySummaryDuplicatePath, dependencyTextPaths, validateDependencyResultBinding } from "./dependency-result-content.js";
import { isConsumableAgentResult, partialResultPolicy } from "./agent-result-contract.js";
import { activeLeaseFence } from "./agent-dag-runtime-shared.js";
import { nodeEvidenceRefs, compactEvidenceValue, executionEvidenceForSession } from "./agent-dag-completion.js";
import { requiresAgentExecution } from "./agent-dag-node-kind.js";
import { dependencyBindingMigrationEnabled, jsonByteLength, dependencyFieldDigest } from "./agent-dag-binding-util.js";
export { dependencyBindingMigrationEnabled, jsonByteLength, dependencyFieldDigest } from "./agent-dag-binding-util.js";

export function upstreamNodes(dag: AgentDagRecord, node: AgentDagNode): AgentDagNode[] {
  const collected = new Map<string, AgentDagNode>();
  const visit = (candidate: AgentDagNode): void => {
    for (const dependencyId of candidate.depends_on) {
      const dependency = dag.nodes.find((item) => item.node_id === dependencyId);
      if (!dependency || collected.has(dependency.node_id)) continue;
      visit(dependency);
      collected.set(dependency.node_id, dependency);
    }
  };
  visit(node);
  return [...collected.values()];
}

export const MAX_REVIEWER_EXECUTION_ACTIONS = 24;
export const MAX_REVIEWER_EXECUTION_EVIDENCE_BYTES = 16 * 1024;
export const MAX_REVIEWER_EVIDENCE_BYTES = 32 * 1024 + MAX_REVIEWER_EXECUTION_EVIDENCE_BYTES;

export interface ReviewerInputSelection {
  task_id: string;
  node_id: string;
  result_id: string;
  state_revision: number | null;
  producer_node_id: string | null;
  producer_task_id: string;
  result_digest: string;
}

export function resultBindingError(message: string, code = "agent_dependency_result_binding_mismatch"): Error {
  return Object.assign(new Error(message), { code });
}

export function materializeResultBinding(input: {
  result: AgentResultRecord;
  expectedNode: AgentDagNode;
  expectedTaskId: string;
  boundAt?: string;
}): AgentDependencyResultBinding {
  const identity = validateDependencyResultBinding({
    binding: { result_id: input.result.result_id },
    result: input.result,
    expectedNode: input.expectedNode,
    expectedTaskId: input.expectedTaskId,
    context: "dependency",
  });
  return {
    result_id: input.result.result_id,
    state_revision: identity.state_revision,
    generated_at: input.result.generated_at ?? input.result.created_at,
    producer_node_id: identity.producer_node_id,
    producer_task_id: identity.producer_task_id,
    result_digest: identity.result_digest,
    agent_run_id: input.result.agent_run_id,
    ...(input.boundAt ? { bound_at: input.boundAt } : {}),
  };
}

export function completedResultIdForPin(node: AgentDagNode): string | null {
  if (node.status !== "completed") return null;
  return typeof node.metadata.completed_result_id === "string" && node.metadata.completed_result_id
    ? node.metadata.completed_result_id
    : null;
}

export function materializeAcceptedPartialResult(input: {
  dag: AgentDagRecord;
  node: AgentDagNode;
  task: AgentTaskRecord;
  source: AgentResultRecord;
  gateId: string;
  reason: "completion_contract" | "loop_limit" | "runtime_budget";
}): AgentResultRecord {
  const existing = listAgentResults(input.task.task_id).find((candidate) => {
    if (candidate.status !== "partial") return false;
    const run = listAgentRuns(input.dag.workspace_id).find((item) => item.agent_run_id === candidate.agent_run_id);
    return run?.node_run_id === input.node.node_id
      && run.metadata.partial_handoff === true
      && run.metadata.source_result_id === input.source.result_id
      && run.metadata.gate_id === input.gateId
      && run.metadata.partial_handoff_reason === input.reason;
  });
  if (existing) return existing;

  const handoffRun = createAgentRun({
    workspaceId: input.dag.workspace_id,
    kind: "workflow_node",
    bindingSnapshot: input.task.binding_snapshot,
    workflowRunId: input.dag.dag_id,
    nodeRunId: input.node.node_id,
    attempt: Math.max(
      1,
      ...listAgentRuns(input.dag.workspace_id)
        .filter((run) => run.workflow_run_id === input.dag.dag_id && run.node_run_id === input.node.node_id)
        .map((run) => run.attempt + 1),
    ),
    executionOrigin: "revision",
    parentAgentRunId: input.source.agent_run_id,
    metadata: {
      agent_task_id: input.task.task_id,
      dag_id: input.dag.dag_id,
      node_id: input.node.node_id,
      partial_handoff: true,
      partial_handoff_reason: input.reason,
      source_result_id: input.source.result_id,
      gate_id: input.gateId,
      provider_invocation: false,
      budgeted: false,
      execution_boundary: "control-plane-in-process",
    },
  });
  handoffRun.status = "completed";
  handoffRun.finished_at = nowIso();
  saveAgentRun(handoffRun);
  return saveAgentResult({
    task_id: input.task.task_id,
    agent_run_id: handoffRun.agent_run_id,
    producer_node_id: input.node.node_id,
    producer_task_id: input.task.task_id,
    producer_result_id: undefined,
    status: "partial",
    summary: input.source.summary,
    output: input.source.output,
    typed_output: input.source.typed_output,
    artifact_refs: input.source.artifact_refs,
    evidence_refs: input.source.evidence_refs || [],
    verification: {
      status: input.node.reviewer_node_id ? "unverified" : "verified",
      reviewer_agent_run_id: null,
      evidence: {
        ...(input.source.verification.evidence || {}),
        partial_acceptance: {
          gate_id: input.gateId,
          source_result_id: input.source.result_id,
          reason: input.reason,
          accepted_at: nowIso(),
          downstream_policy: partialResultPolicy(input.node),
        },
      },
    },
    error_code: null,
    state_revision: input.dag.state_revision,
  });
}

export function bindReviewerResults(dag: AgentDagRecord, node: AgentDagNode, reviewedIds: string[]): ReviewerInputSelection[] {
  if (!reviewedIds.length) {
    throw Object.assign(new Error(`Reviewer ${node.node_id} has no upstream review targets. Add dependencies or explicit review_task_ids before running it.`), { code: "agent_review_targets_missing" });
  }
  const existing = isPlainObject(node.metadata.review_result_bindings)
    ? node.metadata.review_result_bindings as Record<string, unknown>
    : {};
  const bindings: Record<string, unknown> = { ...existing };
  const selected: ReviewerInputSelection[] = [];
  const reviewerTask = getAgentTask(dag.workspace_id, node.task_id);
  let changed = false;
  for (const taskId of reviewedIds) {
    const reviewedNode = dag.nodes.find((candidate) => candidate.task_id === taskId);
    const existingBinding = isPlainObject(bindings[taskId]) ? bindings[taskId] as Record<string, unknown> : null;
    const resultId = typeof existingBinding?.result_id === "string" ? existingBinding.result_id : null;
    const results = listAgentResults(taskId);
    const completedResultId = reviewedNode ? completedResultIdForPin(reviewedNode) : null;
    const selectedResultId = resultId || completedResultId;
    const result = selectedResultId
      ? results.find((candidate) => candidate.result_id === selectedResultId) || null
      : dependencyBindingMigrationEnabled(node)
        ? results.at(-1) || null
        : null;
    if (!reviewedNode || !result) {
      throw Object.assign(new Error(`Pinned review target is unavailable for task ${taskId}.`), { code: "agent_review_result_unavailable" });
    }
    if (!isAuthorizedAgentReviewTarget(dag, node, reviewedNode, reviewerTask)) {
      throw Object.assign(new Error(`Review target ${taskId} is not an authorized upstream target of ${node.node_id}. Add the dependency and explicit review assignment before dispatching.`), { code: "agent_review_target_not_dependency" });
    }
    if (result.status === "partial" && !isConsumableAgentResult(result, node)) {
      throw Object.assign(new Error(`Reviewer ${node.node_id} does not allow a partial result from ${reviewedNode.node_id}.`), {
        code: "agent_partial_result_not_allowed",
        producer_node_id: reviewedNode.node_id,
        consumer_node_id: node.node_id,
        partial_result_policy: partialResultPolicy(node),
      });
    }
    const identity = validateDependencyResultBinding({
      binding: existingBinding || { result_id: result.result_id },
      result,
      expectedNode: reviewedNode,
      expectedTaskId: taskId,
      context: "review",
    });
    const materialized: AgentDependencyResultBinding = {
      result_id: result.result_id,
      state_revision: identity.state_revision,
      generated_at: result.generated_at ?? result.created_at,
      producer_node_id: identity.producer_node_id,
      producer_task_id: identity.producer_task_id,
      result_digest: identity.result_digest,
      agent_run_id: result.agent_run_id,
      bound_at: typeof existingBinding?.bound_at === "string" ? existingBinding.bound_at : nowIso(),
    };
    if (JSON.stringify(existingBinding || {}) !== JSON.stringify(materialized)) {
      bindings[taskId] = materialized;
      changed = true;
    }
    selected.push({ task_id: taskId, node_id: reviewedNode.node_id, result_id: result.result_id, state_revision: identity.state_revision, producer_node_id: identity.producer_node_id, producer_task_id: identity.producer_task_id, result_digest: identity.result_digest });
  }
  if (changed) {
    node.metadata = { ...node.metadata, review_result_bindings: bindings };
    dag.revision += 1;
    dag.updated_at = nowIso();
    saveAgentDag(dag, { recovery: true, fence: activeLeaseFence(dag.dag_id) });
  }
  return selected;
}

export function reviewerEvidenceBundle(dag: AgentDagRecord, node: AgentDagNode, selections: ReviewerInputSelection[],
  projectTargets: (bundle: AgentDependencyResultBundle) => unknown = limitDependencyResultBundle,
): Record<string, unknown> {
  const reviewTargets: AgentDependencyResultBundle = {
    schema_version: 1,
    dag_id: dag.dag_id,
    state_revision: dag.state_revision,
    generated_at: nowIso(),
    dependencies: selections.map((selection) => {
      const upstream = dag.nodes.find((candidate) => candidate.node_id === selection.node_id)!;
      const task = getAgentTask(dag.workspace_id, selection.task_id)!;
      const result = listAgentResults(selection.task_id).find((candidate) => candidate.result_id === selection.result_id)!;
      return {
        node_id: upstream.node_id,
        node_name: upstream.name,
        node_status: upstream.status,
        result_binding: {
          result_id: selection.result_id,
          state_revision: selection.state_revision,
          producer_node_id: selection.producer_node_id,
          producer_task_id: selection.producer_task_id,
          result_digest: selection.result_digest,
          agent_run_id: result.agent_run_id,
          generated_at: result.generated_at ?? result.created_at,
        },
        verification: {
          status: result.verification.status,
          control_plane_verified: true,
        },
        result: { ...typedDependencyResult(result, upstream, task.task_id), ...workspaceReceiptsManifest(dag, node, upstream, result), state_revision: result.state_revision ?? null },
      };
    }),
  };
  const boundedTargets = projectTargets(reviewTargets);
  const execution = selections.map((selection) => {
    const result = listAgentResults(selection.task_id).find((candidate) => candidate.result_id === selection.result_id)!;
    const sessionId = typeof result.output.session_id === "string" ? result.output.session_id : null;
    return {
      task_id: selection.task_id,
      result_id: selection.result_id,
      execution: sessionId ? executionEvidenceForSession(sessionId, 0) : null,
    };
  });
  const evidence = {
    dag_id: dag.dag_id,
    evidence_snapshot_revision: dag.state_revision,
    review_targets: boundedTargets,
    execution,
  };
  let remainingBytes = MAX_REVIEWER_EVIDENCE_BYTES - jsonByteLength(evidence);
  let remainingSessions = execution.filter((item) => item.execution !== null).length;
  for (const item of execution) {
    if (!item.execution) continue;
    const baselineBytes = jsonByteLength(item.execution);
    const sessionBudget = Math.min(MAX_REVIEWER_EXECUTION_EVIDENCE_BYTES, baselineBytes + Math.floor(Math.max(0, remainingBytes) / remainingSessions));
    item.execution = executionEvidenceForSession(String(item.execution.session_id), MAX_REVIEWER_EXECUTION_ACTIONS, sessionBudget);
    remainingBytes -= jsonByteLength(item.execution) - baselineBytes;
    remainingSessions -= 1;
  }
  if (jsonByteLength(evidence) > MAX_REVIEWER_EVIDENCE_BYTES) {
    throw Object.assign(new Error("Reviewer evidence exceeds its bounded input budget."), { code: "input_budget_exceeded" });
  }
  return evidence;
}

function workspaceReceiptsManifest(dag: AgentDagRecord, node: AgentDagNode, producer: AgentDagNode, result: AgentResultRecord): Pick<AgentDependencyResult, "workspace_receipts_manifest"> {
  const receipts = dependencyWorkspaceReceipts(dag, getAgentTask(dag.workspace_id, node.task_id), producer, result);
  return receipts.length ? { workspace_receipts_manifest: { content_digest: dependencyResultFieldDigest(receipts), receipt_count: receipts.length } } : {};
}

export function typedDependencyResult(result: AgentResultRecord, node: AgentDagNode, taskId: string, sourceRootSessionId?: string): AgentDependencyResult {
  const typedOutput = result.typed_output ?? result.output;
  return {
    schema_version: result.schema_version === 1 ? 1 : 0,
    producer_node_id: result.producer_node_id ?? node.node_id,
    producer_task_id: result.producer_task_id ?? taskId,
    producer_result_id: result.producer_result_id ?? result.result_id,
    result_id: result.result_id,
    agent_run_id: result.agent_run_id,
    result_digest: dependencyResultDigest(result),
    content_digest: dependencyContentDigest(result.summary, typedOutput),
    status: result.status,
    summary: result.summary,
    typed_output: typedOutput,
    artifact_refs: result.artifact_refs as AgentArtifactReference[],
    evidence_refs: Array.isArray(result.evidence_refs) ? result.evidence_refs.filter((ref): ref is string => typeof ref === "string") : [],
    sources: dependencyWebSources(sourceRootSessionId, result.evidence_refs),
    generated_at: result.generated_at ?? result.created_at,
  };
}

export const MAX_DEPENDENCY_RESULT_BUNDLE_BYTES = 32 * 1024;
export const DEPENDENCY_RESULT_FIELD_BYTES = 8 * 1024;
// The shortest complete pin/ref marker is larger than 128 bytes. Keep enough
// room for its identity; lower budgets fail explicitly instead of producing an
// unreadable truncated value.
export const DEPENDENCY_RESULT_MIN_FIELD_BYTES = 512;

export interface DependencyResultField {
  container: Record<string, unknown>;
  key: "summary" | "typed_output";
  original: unknown;
  duplicatePath?: string[];
}

export interface DependencyArtifactField {
  container: Record<string, unknown>;
  original: unknown;
  manifest?: AgentDependencyTruncation & { artifact_count: number };
}

export interface DependencyEvidenceField {
  container: Record<string, unknown>;
  original: unknown;
}

export function dependencyContentDigest(summary: unknown, typedOutput: unknown): string {
  return dependencyResultContentDigest(summary, typedOutput);
}

export function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let end = Math.max(0, Math.min(value.length, maxBytes));
  while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) end -= 1;
  return value.slice(0, end);
}

export function deterministicDependencySummary(value: unknown, originalBytes: number): string {
  if (typeof value === "string") return `UTF-8 text payload (${originalBytes} bytes).`;
  if (Array.isArray(value)) return `Array payload with ${value.length} items (${originalBytes} bytes).`;
  if (value && typeof value === "object") return `Object payload with ${Object.keys(value as Record<string, unknown>).length} keys (${originalBytes} bytes).`;
  return `${typeof value} payload (${originalBytes} bytes).`;
}

export function dependencyResultIdForField(field: DependencyResultField): string {
  const candidate = field.container.result_id;
  return typeof candidate === "string" && candidate ? candidate : "unknown-result";
}

export function boundedDependencyField(field: DependencyResultField, maxBytes: number): unknown {
  const value = field.original;
  if (isPlainObject(value) && value.truncated === true && typeof value.content_ref === "string" && typeof value.content_digest === "string") {
    if (jsonByteLength(value) <= maxBytes) return value;
    const reference = { schema_version: 1, truncated: true, original_bytes: value.original_bytes,
      content_ref: value.content_ref, content_digest: value.content_digest,
      ...(value.duplicate_of ? { duplicate_of: value.duplicate_of } : {}) };
    if (jsonByteLength(reference) > maxBytes) inputBudgetExceeded();
    return reference;
  }
  const compacted = compactEvidenceValue(value);
  const originalSerialized = JSON.stringify(value) ?? "null";
  const compactedSerialized = JSON.stringify(compacted) ?? "null";
  if (!field.duplicatePath && Buffer.byteLength(compactedSerialized, "utf8") <= maxBytes && compactedSerialized === originalSerialized) return compacted;
  const originalBytes = Buffer.byteLength(originalSerialized, "utf8");
  const contentDigest = dependencyFieldDigest(value);
  const resultId = dependencyResultIdForField(field);
  const contentRef = `agent-dependency-result:${encodeURIComponent(resultId)}/${field.key}?digest=${encodeURIComponent(contentDigest)}`;
  const marker = {
    schema_version: 1 as const,
    value: "",
    truncated: true as const,
    original_bytes: originalBytes,
    content_digest: contentDigest,
    content_ref: contentRef,
    summary: field.duplicatePath ? "Duplicate of typed_output; use that source for analysis." : deterministicDependencySummary(value, originalBytes),
    ...(field.duplicatePath ? { duplicate_of: { field: "typed_output", path: field.duplicatePath } } : {}),
  };
  if (jsonByteLength(marker) > maxBytes) inputBudgetExceeded();
  const withPaths = { ...marker, ...dependencyTextPaths(value) };
  return jsonByteLength(withPaths) <= maxBytes ? withPaths : marker;
}

export function compactArtifactText(value: unknown, maxBytes: number): string | null {
  if (typeof value !== "string") return null;
  if (maxBytes <= 0) return null;
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  return `${truncateUtf8(value, Math.max(0, maxBytes - 14))}...[truncated]`;
}

export function compactDependencyArtifactRefs(value: unknown, detailBytes: number): AgentArtifactReference[] {
  if (!Array.isArray(value)) return [];
  return value.map((artifact) => {
    const record = isPlainObject(artifact) ? artifact : {};
    const originalBytes = jsonByteLength(artifact);
    const metadata = compactEvidenceValue(record.metadata || {});
    const metadataFits = jsonByteLength(metadata) <= detailBytes;
    const uri = compactArtifactText(record.uri, detailBytes);
    const truncated = uri !== record.uri || !metadataFits;
    return {
      artifact_id: typeof record.artifact_id === "string" ? record.artifact_id : "",
      kind: typeof record.kind === "string" ? record.kind : "",
      name: typeof record.name === "string" ? record.name : "",
      uri,
      mime_type: typeof record.mime_type === "string" ? record.mime_type : null,
      sha256: typeof record.sha256 === "string" ? record.sha256 : null,
      size_bytes: typeof record.size_bytes === "number" ? record.size_bytes : null,
      producer_agent_run_id: typeof record.producer_agent_run_id === "string" ? record.producer_agent_run_id : null,
      metadata: metadataFits
        ? { ...(metadata as Record<string, unknown>), ...(truncated ? { truncated: true, original_bytes: originalBytes } : {}) }
        : { truncated: true, original_bytes: originalBytes },
    };
  });
}

export function compactDependencyEvidenceRefs(value: unknown, maxRefs: number, maxRefBytes: number): { refs: string[]; truncated: boolean; originalBytes: number } {
  const original = Array.isArray(value) ? value.filter((ref): ref is string => typeof ref === "string") : [];
  const refs = original.slice(0, maxRefs).map((ref) => compactArtifactText(ref, maxRefBytes) || "");
  return { refs, truncated: refs.length !== original.length || refs.some((ref, index) => ref !== original[index]), originalBytes: jsonByteLength(original) };
}

export function applyDependencyEvidenceRefs(field: DependencyEvidenceField, maxRefs: number, maxRefBytes: number): void {
  const compacted = compactDependencyEvidenceRefs(field.original, maxRefs, maxRefBytes);
  field.container.evidence_refs = compacted.refs;
  if (compacted.truncated) {
    field.container.evidence_refs_truncated = true;
    field.container.evidence_refs_original_bytes = compacted.originalBytes;
  }
}

export function inputBudgetExceeded(): never {
  throw Object.assign(new Error("Dependency result input exceeds the 32 KiB budget after preserving dependency identities."), { code: "input_budget_exceeded" });
}

export function capDependencyResultBundle(
  bundle: AgentDependencyResultBundle,
  fields: DependencyResultField[],
  artifacts: DependencyArtifactField[],
  evidenceRefs: DependencyEvidenceField[],
): AgentDependencyResultBundle {
  for (const field of fields) field.container[field.key] = boundedDependencyField(field, DEPENDENCY_RESULT_FIELD_BYTES);
  for (const field of artifacts) field.container.artifact_refs = compactDependencyArtifactRefs(field.original, 512);
  for (const field of evidenceRefs) applyDependencyEvidenceRefs(field, 24, 256);
  for (const field of fields) {
    if (jsonByteLength(bundle) <= MAX_DEPENDENCY_RESULT_BUNDLE_BYTES) break;
    field.container[field.key] = boundedDependencyField(field, DEPENDENCY_RESULT_MIN_FIELD_BYTES);
  }
  for (const field of evidenceRefs) {
    if (jsonByteLength(bundle) <= MAX_DEPENDENCY_RESULT_BUNDLE_BYTES) break;
    applyDependencyEvidenceRefs(field, 4, 64);
  }
  for (const field of artifacts) {
    if (jsonByteLength(bundle) <= MAX_DEPENDENCY_RESULT_BUNDLE_BYTES) break;
    field.container.artifact_refs = compactDependencyArtifactRefs(field.original, 0);
  }
  for (const field of [...artifacts].sort((left, right) => jsonByteLength(right.original) - jsonByteLength(left.original))) {
    if (jsonByteLength(bundle) <= MAX_DEPENDENCY_RESULT_BUNDLE_BYTES) break;
    if (!Array.isArray(field.original) || !field.original.length) continue;
    field.container.artifact_refs = [];
    field.container.artifact_refs_manifest = field.manifest;
  }
  // Citation metadata is also pageable. Keep the full list inline when it fits.
  if (jsonByteLength(bundle) > MAX_DEPENDENCY_RESULT_BUNDLE_BYTES) {
    for (const { result } of bundle.dependencies) {
      if (jsonByteLength(bundle) <= MAX_DEPENDENCY_RESULT_BUNDLE_BYTES) break;
      if (!result || !("sources" in result) || !result.sources?.length || !result.result_id) continue;
      const contentDigest = dependencyResultFieldDigest(result.sources);
      const manifest = {
        schema_version: 1 as const,
        truncated: true as const,
        original_bytes: jsonByteLength(result.sources),
        source_count: result.sources.length,
        content_digest: contentDigest,
        content_ref: `agent-dependency-result:${encodeURIComponent(result.result_id)}/sources?digest=${encodeURIComponent(contentDigest)}`,
      };
      if (jsonByteLength(manifest) >= manifest.original_bytes) continue;
      result.sources = [];
      result.sources_manifest = manifest;
    }
  }
  // A wide join's minimal reference list can exceed the inline target. Keep
  // its pins and let the normal model context budget bound the actual prompt.
  if (bundle.input_mode !== "manifest" && jsonByteLength(bundle) > MAX_DEPENDENCY_RESULT_BUNDLE_BYTES) inputBudgetExceeded();
  return bundle;
}

export function limitDependencyResultBundle(bundle: AgentDependencyResultBundle): AgentDependencyResultBundle {
  const fields: DependencyResultField[] = [];
  const artifacts: DependencyArtifactField[] = [];
  const evidenceRefs: DependencyEvidenceField[] = [];
  for (const dependency of bundle.dependencies) {
    const result = dependency.result;
    if (!result || typeof result !== "object") continue;
    const record = result as unknown as Record<string, unknown>;
    for (const key of ["summary", "typed_output"] as const) {
      if (key in record) {
        const duplicatePath = key === "summary" ? dependencySummaryDuplicatePath(record.summary, record.typed_output) : null;
        fields.push({ container: record, key, original: record[key], ...(duplicatePath ? { duplicatePath } : {}) });
      }
    }
    if ("artifact_refs" in record) {
      const digest = dependencyFieldDigest(record.artifact_refs);
      const manifest = record.artifact_refs_manifest as DependencyArtifactField["manifest"] || {
        schema_version: 1 as const, truncated: true as const, original_bytes: jsonByteLength(record.artifact_refs),
        artifact_count: Array.isArray(record.artifact_refs) ? record.artifact_refs.length : 0, content_digest: digest,
        content_ref: `agent-dependency-result:${encodeURIComponent(String(record.result_id || "unknown-result"))}/artifact_refs?digest=${encodeURIComponent(digest)}`,
        summary: "Complete artifact inventory remains in the pinned result. Read field=artifact_refs with agent_dependency_result_read; no artifacts were removed from the producer result.",
      };
      artifacts.push({ container: record, original: record.artifact_refs, manifest });
    }
    if ("evidence_refs" in record) evidenceRefs.push({ container: record, original: record.evidence_refs });
  }
  return capDependencyResultBundle(bundle, fields, artifacts, evidenceRefs);
}

export function unboundedDependencyResultBundle(dag: AgentDagRecord, node: AgentDagNode): AgentDependencyResultBundle {
  const dagSession = getSession(dag.session_id);
  const sourceRootSessionId = dagSession ? rootSessionFor(dagSession) : dag.session_id;
  const bundle: AgentDependencyResultBundle = {
    schema_version: 1,
    dag_id: dag.dag_id,
    state_revision: dag.state_revision,
    generated_at: nowIso(),
    dependencies: node.depends_on.map((dependencyId) => {
      const dependency = dag.nodes.find((candidate) => candidate.node_id === dependencyId) || null;
      const task = dependency ? getAgentTask(dag.workspace_id, dependency.task_id) : null;
      const binding = isPlainObject(node.metadata.dependency_result_bindings)
        && isPlainObject(node.metadata.dependency_result_bindings[dependencyId])
        ? node.metadata.dependency_result_bindings[dependencyId] as Record<string, unknown>
        : null;
      const results = task ? listAgentResults(task.task_id) : [];
      const boundResultId = typeof binding?.result_id === "string" ? binding.result_id : null;
      const legacyFallback = !boundResultId && dependencyBindingMigrationEnabled(node);
      // Local control nodes intentionally hand off their state/control_output
      // rather than an AgentResult. Immutable result pins apply only to
      // producer nodes that execute an Agent turn.
      // A skipped branch, a routed blocked/failed outcome, or a local control
      // node has no successful producer payload to pin. Such dependencies are
      // valid graph-control inputs. A completed Agent producer, however, must
      // always supply a durable immutable result binding.
      const requiresResultBinding = Boolean(
        dependency && requiresAgentExecution(dependency) && dependency.status === "completed",
      );
      if (task && requiresResultBinding && !boundResultId && !legacyFallback) {
        throw resultBindingError(`Dependency ${dependencyId} has no immutable result binding.`, "agent_dependency_result_binding_required");
      }
      const result = boundResultId
        ? results.find((candidate) => candidate.result_id === boundResultId) || null
        : legacyFallback
          ? results.at(-1) || null
          : null;
      if (boundResultId && !result) {
        throw Object.assign(new Error(`Pinned upstream result ${boundResultId} is unavailable for dependency ${dependencyId}.`), {
          code: "agent_dependency_result_unavailable",
        });
      }
      if (result?.status === "partial" && dependency && !isConsumableAgentResult(result, node)) {
        throw Object.assign(new Error(`Node ${node.node_id} does not allow the partial result from dependency ${dependencyId}.`), {
          code: "agent_partial_result_not_allowed",
          producer_node_id: dependency.node_id,
          consumer_node_id: node.node_id,
          partial_result_policy: partialResultPolicy(node),
        });
      }
      if (result && dependency && task) {
        validateDependencyResultBinding({
          binding: binding || { result_id: result.result_id },
          result,
          expectedNode: dependency,
          expectedTaskId: task.task_id,
          context: "dependency",
        });
      }
      const entry = {
        node_id: dependencyId,
        node_name: dependency?.name || null,
        node_status: dependency?.status || null,
        result_binding: result && dependency && task ? {
          result_id: result.result_id,
          state_revision: result.state_revision ?? null,
          producer_node_id: result.producer_node_id ?? dependency.node_id,
          producer_task_id: result.producer_task_id ?? task.task_id,
          result_digest: dependencyResultDigest(result),
          agent_run_id: result.agent_run_id,
          generated_at: typeof binding?.generated_at === "string" ? binding.generated_at : result.generated_at ?? result.created_at,
          ...(typeof binding?.bound_at === "string" ? { bound_at: binding.bound_at } : {}),
          ...(legacyFallback ? { legacy_fallback: true } : {}),
        } : null,
        result: result ? {
          ...typedDependencyResult(result, dependency || ({ node_id: dependencyId } as AgentDagNode), task?.task_id || result.task_id, sourceRootSessionId),
          ...(dependency ? workspaceReceiptsManifest(dag, node, dependency, result) : {}),
          state_revision: result.state_revision ?? null,
        } : dependency?.kind === "human_gate" && dependency.metadata.gate_status
          ? { status: dependency.status, typed_output: { gate_id: dependency.metadata.gate_id, gate_status: dependency.metadata.gate_status, response: dependency.metadata.gate_response || {} }, artifact_refs: [], evidence_refs: [`agent-dag-gate:${dependency.metadata.gate_id}`] }
          : dependency?.metadata.control_output
          ? { status: dependency.status, typed_output: dependency.metadata.control_output as Record<string, unknown>, artifact_refs: [], evidence_refs: [] }
          : null,
      };
      return entry;
    }),
  };
  return bundle;
}

export function dependencyResultBundle(dag: AgentDagRecord, node: AgentDagNode): AgentDependencyResultBundle {
  return limitDependencyResultBundle(unboundedDependencyResultBundle(dag, node));
}

/** Prompt projection of validated full results for a harness without a reader. */
export function projectNativeDependencyResults(bundle: AgentDependencyResultBundle) {
  const projection = {
    dag_id: bundle.dag_id,
    state_revision: bundle.state_revision,
    dependencies: bundle.dependencies.map(dependency => {
      const { node_id, node_name, node_status, result } = dependency;
      const verification = "verification" in dependency ? dependency.verification : undefined;
      if (!result || !("content_digest" in result)) return { node_id, node_name, node_status, result };
      const { result_id, status, summary, typed_output, content_digest, result_digest, sources, evidence_refs, artifact_refs } = result;
      const duplicate = dependencySummaryDuplicatePath(summary, typed_output);
      return { node_id, node_name, node_status, ...(verification ? { verification } : {}), result: {
        result_id, status, result_digest, content_digest,
        ...(duplicate?.length ? { summary_path: duplicate } : { summary }), typed_output,
        ...(sources?.length ? { sources } : {}),
        ...(evidence_refs.length ? { evidence_refs } : {}),
        ...(artifact_refs.length ? { artifact_refs } : {}),
      } };
    }),
  };
  if (jsonByteLength(projection) > MAX_DEPENDENCY_RESULT_BUNDLE_BYTES) {
    throw Object.assign(new Error("Complete pinned results exceed the 32 KiB native handoff budget. Route this step to an Agent with the scoped dependency reader."), { code: "agent_native_dependency_budget_exceeded" });
  }
  return projection;
}

export function dependencyManifestField(
  resultId: string,
  field: "summary" | "typed_output",
  value: unknown,
  duplicatePath?: string[] | null,
): unknown {
  // Tiny structured control data is cheaper and safer to consume inline. Do
  // not inline prose or large nested strings; those remain immutable refs.
  if (field === "typed_output" && isPlainObject(value) && jsonByteLength(value) <= 2048 &&
    !Object.values(value).some((item) => typeof item === "string" && Buffer.byteLength(item, "utf8") > 512)) {
    return value;
  }
  if (isPlainObject(value) && value.truncated === true && typeof value.content_digest === "string") {
    return value as unknown as AgentDependencyTruncation;
  }
  const serialized = JSON.stringify(value) ?? "null";
  const originalBytes = Buffer.byteLength(serialized, "utf8");
  const contentDigest = dependencyResultFieldDigest(value);
  return {
    schema_version: 1,
    value: "",
    truncated: true,
    original_bytes: originalBytes,
    content_digest: contentDigest,
    content_ref: `agent-dependency-result:${encodeURIComponent(resultId)}/${field}?digest=${encodeURIComponent(contentDigest)}`,
    summary: duplicatePath
      ? "Duplicate of typed_output; read that source once for semantic analysis."
      : deterministicDependencySummary(value, originalBytes),
    ...(duplicatePath ? { duplicate_of: { field: "typed_output", path: duplicatePath } } : {}),
    ...dependencyTextPaths(value),
  };
}

/**
 * Prompt-facing dependency projection. Immutable pins, digests, paths and
 * artifact locators remain inline; source bodies are read on demand. This is
 * not a lossy result: the pinned field can still be fetched completely or by
 * stable pages through agent_dependency_result_read.
 */
export function dependencyResultManifestBundle(dag: AgentDagRecord, node: AgentDagNode): AgentDependencyResultBundle {
  const bundle = unboundedDependencyResultBundle(dag, node);
  bundle.input_mode = "manifest";
  for (const dependency of bundle.dependencies) {
    const result = dependency.result;
    if (!result || !isPlainObject(result)) continue;
    const resultRecord = result as unknown as Record<string, unknown>;
    const resultId = typeof resultRecord.result_id === "string" ? resultRecord.result_id : "unknown-result";
    const duplicatePath = dependencySummaryDuplicatePath(resultRecord.summary, resultRecord.typed_output);
    resultRecord.summary = dependencyManifestField(resultId, "summary", resultRecord.summary, duplicatePath);
    resultRecord.typed_output = dependencyManifestField(resultId, "typed_output", resultRecord.typed_output);
  }
  return limitDependencyResultBundle(bundle);
}

export function materializeHumanGateResult(dag: AgentDagRecord, node: AgentDagNode): void {
  if (node.kind !== "human_gate" || node.status !== "completed" || completedResultIdForPin(node)) return;
  const gate = typeof node.metadata.gate_id === "string" ? getAgentDagGate(dag.workspace_id, node.metadata.gate_id) : null;
  if (!gate || gate.dag_id !== dag.dag_id || gate.node_id !== node.node_id ||
    (!["approved", "submitted"].includes(gate.status) && !(gate.status === "rejected" && node.rework))) {
    throw Object.assign(new Error("The completed Human Gate has no matching durable decision."), { code: "agent_dependency_result_unavailable" });
  }
  const task = getAgentTask(dag.workspace_id, node.task_id);
  if (!task) throw Object.assign(new Error("The Human Gate task is unavailable."), { code: "agent_dependency_result_unavailable" });
  runJsonStorageTransaction(() => {
    const parent = listAgentRuns(dag.workspace_id).find(run => run.workflow_run_id === dag.dag_id && run.metadata.root_orchestrator === true);
    const run = createAgentRun({ workspaceId: dag.workspace_id, kind: "workflow_node", bindingSnapshot: task.binding_snapshot,
      workflowRunId: dag.dag_id, nodeRunId: node.node_id, parentAgentRunId: parent?.agent_run_id || null,
      metadata: { agent_task_id: task.task_id, dag_id: dag.dag_id, node_id: node.node_id,
        execution_generation: node.metadata.execution_generation, control_execution: true, control_node_kind: "human_gate",
        provider_invocation: false, budgeted: false, execution_boundary: "control-plane-in-process" } });
    run.status = "completed";
    run.finished_at = nowIso();
    saveAgentRun(run);
    const output = { gate_id: gate.gate_id, gate_status: gate.status, response: gate.response || {} };
    const result = saveAgentResult({ task_id: task.task_id, agent_run_id: run.agent_run_id,
      producer_node_id: node.node_id, producer_task_id: task.task_id, status: "completed",
      summary: JSON.stringify(output), output, artifact_refs: [], evidence_refs: [`agent-dag-gate:${gate.gate_id}`, ...nodeEvidenceRefs(dag, node)],
      verification: { status: "verified", reviewer_agent_run_id: null, evidence: { control_output: true, gate_id: gate.gate_id } },
      error_code: null, state_revision: dag.state_revision });
    node.metadata = { ...node.metadata, completed_result_id: result.result_id };
    dag.revision += 1;
    dag.updated_at = nowIso();
    saveAgentDag(dag, { recovery: true, fence: activeLeaseFence(dag.dag_id) });
  });
}

export function bindDependencyResults(dag: AgentDagRecord, node: AgentDagNode): void {
  if (!node.depends_on.length) return;
  const existing = isPlainObject(node.metadata.dependency_result_bindings)
    ? node.metadata.dependency_result_bindings as Record<string, unknown>
    : {};
  const bindings: Record<string, unknown> = { ...existing };
  let changed = false;
  for (const dependencyId of node.depends_on) {
    const dependency = dag.nodes.find((candidate) => candidate.node_id === dependencyId);
    if (!dependency) continue;
    materializeHumanGateResult(dag, dependency);
    const existingBinding = isPlainObject(bindings[dependencyId]) ? bindings[dependencyId] as Record<string, unknown> : null;
    const resultId = typeof existingBinding?.result_id === "string" ? existingBinding.result_id : null;
    const results = listAgentResults(dependency.task_id);
    const completedResultId = completedResultIdForPin(dependency);
    const selectedResultId = resultId || completedResultId;
    const result = selectedResultId
      ? results.find((candidate) => candidate.result_id === selectedResultId) || null
      : dependencyBindingMigrationEnabled(node)
        ? results.at(-1) || null
        : null;
    if (selectedResultId && !result) {
      throw Object.assign(new Error(`Pinned upstream result ${selectedResultId} is unavailable for dependency ${dependencyId}.`), { code: "agent_dependency_result_unavailable" });
    }
    if (!result) continue;
    if (result.status === "partial" && !isConsumableAgentResult(result, node)) {
      throw Object.assign(new Error(`Node ${node.node_id} does not allow the partial result from dependency ${dependencyId}.`), {
        code: "agent_partial_result_not_allowed",
        producer_node_id: dependency.node_id,
        consumer_node_id: node.node_id,
        partial_result_policy: partialResultPolicy(node),
      });
    }
    // Existing pins are immutable admission facts. Validate them before any
    // dispatch and preserve their exact persisted shape; re-materializing
    // here used to overwrite a bad digest/revision with current values and
    // let a tampered dependency start one Agent turn.
    if (existingBinding) {
      validateDependencyResultBinding({
        binding: existingBinding,
        result,
        expectedNode: dependency,
        expectedTaskId: dependency.task_id,
        context: "dependency",
      });
      continue;
    }
    const materialized = materializeResultBinding({ result, expectedNode: dependency, expectedTaskId: dependency.task_id, boundAt: nowIso() });
    if (JSON.stringify(existingBinding || {}) !== JSON.stringify(materialized)) {
      bindings[dependencyId] = materialized;
      changed = true;
    }
  }
  if (changed) {
    node.metadata = { ...node.metadata, dependency_result_bindings: bindings };
    dag.revision += 1;
    dag.updated_at = nowIso();
    saveAgentDag(dag, { recovery: true, fence: activeLeaseFence(dag.dag_id) });
  }
}

export function reviewedTaskIds(task: AgentTaskRecord | null | undefined, dag: AgentDagRecord, node: AgentDagNode): string[] {
  if (!task) return [];
  const multiple = Array.isArray(task.context.review_task_ids)
    ? task.context.review_task_ids.filter((taskId): taskId is string => typeof taskId === "string" && Boolean(taskId.trim()))
    : [];
  const legacy = typeof task.context.review_task_id === "string" && task.context.review_task_id.trim()
    ? [task.context.review_task_id]
    : [];
  const explicit = [...new Set([...multiple, ...legacy])];
  if (explicit.length || Object.hasOwn(task.context, "review_task_ids") || Object.hasOwn(task.context, "review_task_id")) return explicit;
  // Legacy batch synthesis stored upstream_task_ids. Resolve only actual direct
  // dependencies, whose immutable results are pinned before model dispatch.
  return dag.nodes.filter((candidate) => node.depends_on.includes(candidate.node_id)).map((candidate) => candidate.task_id);
}

