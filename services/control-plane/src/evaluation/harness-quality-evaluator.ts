import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { dependencyResultBundle } from "../agent-dag-runner.js";
import { getAgentDag, getAgentTask, listAgentResults } from "../agent-orchestration-store.js";
import { expectedContractArtifacts } from "../dag-state-contract.js";
import { validateDependencyResultBinding } from "../dependency-result-content.js";
import { resolvePublishedArtifactPath } from "../durable-artifact-publisher.js";
import { evaluateMemoryFunnel } from "../memory-funnel-evaluator.js";
import { searchMemoryRetrieval, type MemoryRetrievalSearchInput } from "../memory-retrieval-index.js";
import type { AgentRole } from "../types.js";

const MAX_DELIVERABLE_BYTES = 64 * 1024 * 1024;

export interface HarnessQualityFinding {
  id: string;
  passed: boolean;
  detail: string;
}

export interface LongTaskQualityCase {
  workspace_id: string;
  dag_id: string;
  required_roles: readonly AgentRole[];
  all_join_node_id: string;
  expected_parallel_branches: readonly string[];
  required_references?: readonly string[];
  /** Deterministic semantic assertions, bound to the exact dependency result consumed by the join. */
  required_facts?: readonly { reference: string; source_node_id: string; source_path: readonly string[]; final_path: readonly string[]; expected: unknown }[];
  final_result_node_id?: string;
  required_final_text?: readonly string[];
  forbidden_final_text?: readonly string[];
  required_writer_tools?: Readonly<Record<string, readonly string[]>>;
  required_deliverables?: Readonly<Record<string, readonly (string | RequiredDeliverableExpectation)[]>>;
}

export interface RequiredDeliverableExpectation {
  path: string;
  sha256?: string;
  size_bytes?: number;
  required_text?: readonly string[];
  forbidden_text?: readonly string[];
}

export interface LongTaskQualityEvaluation {
  findings: HarnessQualityFinding[];
  passed: boolean;
  semantic_status?: "not_evaluated" | "facts_verified" | "failed";
}

function factAt(value: unknown, fields: readonly string[]): unknown {
  if (!fields.length) return undefined;
  for (const field of fields) {
    if (["__proto__", "prototype", "constructor"].includes(field) || !value || typeof value !== "object" || !Object.hasOwn(value, field)) return undefined;
    value = (value as Record<string, unknown>)[field];
  }
  return value;
}

function dependsOn(dag: NonNullable<ReturnType<typeof getAgentDag>>, nodeId: string, targetId: string, seen = new Set<string>()): boolean {
  if (seen.has(nodeId)) return false;
  seen.add(nodeId);
  const node = dag.nodes.find((candidate) => candidate.node_id === nodeId);
  return Boolean(node?.depends_on.some((dependency) => dependency === targetId || dependsOn(dag, dependency, targetId, seen)));
}

function resultText(result: unknown): string {
  const record = result && typeof result === "object" ? result as Record<string, unknown> : {};
  return `${String(record.summary || "")}\n${JSON.stringify(record.output ?? record.typed_output ?? {})}`;
}

function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function isTextArtifact(filePath: string, mimeType: string | null): boolean {
  return mimeType?.startsWith("text/") === true || [".csv", ".html", ".json", ".md", ".txt", ".xml", ".yaml", ".yml"].includes(path.extname(filePath).toLowerCase());
}

function normalizeDeliverable(value: string | RequiredDeliverableExpectation): RequiredDeliverableExpectation {
  return typeof value === "string" ? { path: value } : value;
}

function contentChecks(input: { content: Buffer; artifactPath: string; mimeType: string | null; required: readonly string[]; forbidden: readonly string[] }): boolean {
  if (!input.required.length && !input.forbidden.length) return true;
  if (!isTextArtifact(input.artifactPath, input.mimeType) || input.content.length > 8 * 1024 * 1024 || input.content.includes(0)) return false;
  const text = input.content.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(input.content)) return false;
  return input.required.every((value) => text.includes(value)) && input.forbidden.every((value) => !text.includes(value));
}

/** Evaluates canonical DAG records; it never asks a Provider to judge its own output. */
export function evaluateLongTaskQuality(input: LongTaskQualityCase): LongTaskQualityEvaluation {
  const dag = getAgentDag(input.workspace_id, input.dag_id);
  if (!dag) return { passed: false, findings: [{ id: "dag.exists", passed: false, detail: "Canonical DAG is unavailable." }] };
  const roles = new Set<AgentRole>(dag.nodes.map((node) => node.role));
  const findings: HarnessQualityFinding[] = [{
    id: "roles", passed: input.required_roles.every((role) => roles.has(role)),
    detail: `roles=${[...roles].sort().join(",")}`,
  }];
  const join = dag.nodes.find((node) => node.node_id === input.all_join_node_id);
  const branches = input.expected_parallel_branches;
  const independent = branches.every((branch, index) => branches.every((other, otherIndex) => index === otherIndex || !dependsOn(dag, branch, other)));
  findings.push({
    id: "parallel_all_join",
    passed: Boolean(join && join.join_policy === "all" && branches.length > 1 && independent && branches.every((branch) => join.depends_on.includes(branch))),
    detail: join ? `policy=${join.join_policy}; branches=${branches.join(",")}; independent=${independent}` : "Join node is unavailable.",
  });
  let bundle: ReturnType<typeof dependencyResultBundle> | null = null;
  try { bundle = join ? dependencyResultBundle(dag, join) : null; } catch { /* reported below as canonical upstream failure */ }
  const upstream = bundle?.dependencies || [];
  const bindings = join?.metadata.dependency_result_bindings;
  const persistedBindings = bindings && typeof bindings === "object" && !Array.isArray(bindings) ? bindings as Record<string, Record<string, unknown>> : {};
  const bindingValid = Boolean(join && branches.every((nodeId) => {
    const node = dag.nodes.find((candidate) => candidate.node_id === nodeId);
    const binding = persistedBindings[nodeId];
    const result = node && typeof binding?.result_id === "string" ? listAgentResults(node.task_id).find((candidate) => candidate.result_id === binding.result_id) : null;
    if (!node || !binding || !result || typeof binding.result_digest !== "string" || typeof binding.state_revision !== "number") return false;
    try { validateDependencyResultBinding({ binding, result, expectedNode: node, expectedTaskId: node.task_id, context: "dependency" }); return true; } catch { return false; }
  }));
  findings.push({
    id: "canonical_upstream",
    passed: bindingValid && Boolean(join && bundle && upstream.length === join.depends_on.length && upstream.every((item) =>
      item.result && item.result.producer_node_id === item.node_id &&
      "result_digest" in item.result && typeof item.result.result_digest === "string")),
    detail: `bound_dependencies=${upstream.filter((item) => item.result).length}/${join?.depends_on.length || 0}; persisted_bindings=${bindingValid}`,
  });
  const canonicalText = upstream.map((item) => item.result ? resultText(item.result) : "").join("\n");
  const finalNode = dag.nodes.find((node) => node.node_id === (input.final_result_node_id || join?.node_id));
  const finalResult = finalNode ? listAgentResults(finalNode.task_id).at(-1) : null;
  const finalResultValid = Boolean(finalNode && finalNode.status === "completed" && finalResult && finalResult.status === "completed" &&
    finalResult.producer_node_id === finalNode.node_id && finalResult.producer_task_id === finalNode.task_id && finalResult.verification.status === "verified");
  const finalText = finalResultValid && finalResult ? resultText(finalResult) : "";
  findings.push({
    id: "final_result",
    passed: finalResultValid,
    detail: finalResult ? `node_status=${finalNode?.status}; node=${finalResult.producer_node_id}; task=${finalResult.producer_task_id}; status=${finalResult.status}` : "Final result is unavailable.",
  });
  for (const reference of input.required_references || []) findings.push({
    id: `reference:${reference}`,
    passed: canonicalText.includes(reference) && finalText.includes(reference),
    detail: `reference=${reference}; upstream=${canonicalText.includes(reference)}; final=${finalText.includes(reference)}`,
  });
  const factFindings = (input.required_facts || []).map(fact => {
    const sourceNode = dag.nodes.find(node => node.node_id === fact.source_node_id);
    const binding = persistedBindings[fact.source_node_id];
    const source = sourceNode && binding ? listAgentResults(sourceNode.task_id).find(result => result.result_id === binding.result_id) : undefined;
    let sourceBound = false;
    try { if (source && binding && sourceNode) { validateDependencyResultBinding({ binding, result: source, expectedNode: sourceNode, expectedTaskId: sourceNode.task_id, context: "dependency" }); sourceBound = true; } } catch { /* emitted as a failed fact assertion */ }
    const sourceValue = factAt(source?.typed_output ?? source?.output, fact.source_path);
    const finalValue = factAt(finalResult?.typed_output ?? finalResult?.output, fact.final_path);
    return {
      id: `fact:${fact.reference}`,
      passed: sourceBound && bindingValid && finalResultValid && fact.expected !== undefined && source?.verification.status === "verified" &&
        source.evidence_refs?.includes(fact.reference) === true && finalResult?.evidence_refs?.includes(fact.reference) === true &&
        isDeepStrictEqual(sourceValue, fact.expected) && isDeepStrictEqual(finalValue, fact.expected),
      detail: `source=${fact.source_node_id}; reference=${fact.reference}; pinned_result=${source?.result_id || "missing"}`,
    };
  });
  findings.push(...factFindings);
  for (const expected of input.required_final_text || []) findings.push({
    id: `final_required:${expected}`,
    passed: finalText.includes(expected),
    detail: `expected=${expected}; final_result=${finalResult?.result_id || "missing"}`,
  });
  for (const forbidden of input.forbidden_final_text || []) findings.push({
    id: `final_forbidden:${forbidden}`,
    passed: !finalText.includes(forbidden),
    detail: `forbidden=${forbidden}; final_result=${finalResult?.result_id || "missing"}`,
  });
  for (const [nodeId, tools] of Object.entries(input.required_writer_tools || {})) {
    const node = dag.nodes.find((candidate) => candidate.node_id === nodeId);
    const task = node && getAgentTask(input.workspace_id, node.task_id);
    findings.push({
      id: `capability:${nodeId}`,
      passed: Boolean(task && task.permission_ceiling.workspace_write && tools.every((tool) => task.permission_ceiling.allowed_tools.includes(tool))),
      detail: task ? `workspace_write=${task.permission_ceiling.workspace_write}; tools=${task.permission_ceiling.allowed_tools.join(",")}` : "Task is unavailable.",
    });
  }
  for (const nodeId of Object.keys(input.required_deliverables || {})) {
    if (!dag.nodes.some((node) => node.node_id === nodeId)) findings.push({
      id: `deliverable_node:${nodeId}`,
      passed: false,
      detail: "Configured deliverable node is unavailable.",
    });
  }
  const deliverableFindings = dag.nodes.flatMap((node) => {
    const task = getAgentTask(input.workspace_id, node.task_id);
    const result = listAgentResults(node.task_id).at(-1);
    const expected = [
      ...(task ? expectedContractArtifacts(task.expected_output) : []),
      ...(input.required_deliverables?.[node.node_id] || []),
    ].map(normalizeDeliverable);
    return expected.map((expectedArtifact) => {
      const artifact = result?.artifact_refs.find((candidate) =>
        (candidate.metadata?.published_relative_path || candidate.metadata?.workspace_relative_path) === expectedArtifact.path);
      const publishedPath = artifact?.metadata?.published_relative_path || artifact?.metadata?.workspace_relative_path;
      const filePath = artifact ? resolvePublishedArtifactPath({ sessionId: dag.session_id, publishedRelativePath: publishedPath }) : null;
      let content: Buffer | null = null;
      try {
        if (filePath) {
          const stat = fs.statSync(filePath);
          content = stat.isFile() && stat.size <= MAX_DELIVERABLE_BYTES ? fs.readFileSync(filePath) : null;
        }
      } catch { content = null; }
      const resultValid = Boolean(result && result.status === "completed" && result.verification.status === "verified" && result.producer_node_id === node.node_id && result.producer_task_id === node.task_id);
      const hashMatches = Boolean(content && artifact && typeof artifact.sha256 === "string" && /^[a-f0-9]{64}$/iu.test(artifact.sha256) && artifact.sha256 === sha256(content) &&
        (!expectedArtifact.sha256 || expectedArtifact.sha256 === artifact.sha256));
      const sizeMatches = Boolean(content && artifact && typeof artifact.size_bytes === "number" && artifact.size_bytes === content.byteLength &&
        (expectedArtifact.size_bytes === undefined || expectedArtifact.size_bytes === content.byteLength));
      const textMatches = Boolean(content && artifact && filePath && contentChecks({
        content, artifactPath: filePath, mimeType: artifact.mime_type,
        required: expectedArtifact.required_text || [], forbidden: expectedArtifact.forbidden_text || [],
      }));
      return {
        id: `deliverable:${node.node_id}:${expectedArtifact.path}`,
        passed: node.status === "completed" && resultValid && hashMatches && sizeMatches && textMatches,
        detail: `expected=${expectedArtifact.path}; file=${filePath || "missing"}; result=${resultValid}; hash=${hashMatches}; size=${sizeMatches}; text=${textMatches}`,
      };
    });
  });
  findings.push(...deliverableFindings);
  findings.push({ id: "dag.completed", passed: dag.status === "completed", detail: `status=${dag.status}` });
  return { findings, passed: findings.every((finding) => finding.passed), semantic_status: !factFindings.length ? "not_evaluated" : factFindings.every(finding => finding.passed) ? "facts_verified" : "failed" };
}

export interface MemoryRetrievalQualityCase {
  name: string;
  search: MemoryRetrievalSearchInput;
  expected_memory_ids: readonly string[];
  forbidden_memory_ids?: readonly string[];
  /** Assert that a recalled canonical record was not served from an old index version. */
  expected_memory_versions?: Readonly<Record<string, number>>;
}

export async function evaluateMemoryRetrievalQuality(input: {
  cases: readonly MemoryRetrievalQualityCase[];
  thresholds?: { precision?: number; recall?: number };
}): Promise<{ findings: HarnessQualityFinding[]; precision: number; recall: number; passed: boolean }> {
  const results = await Promise.all(input.cases.map(async (item) => ({ item, result: await searchMemoryRetrieval(item.search) })));
  const funnel = evaluateMemoryFunnel(results.map(({ item, result }) => ({
    expected_memory_ids: item.expected_memory_ids,
    retrieved_memory_ids: result.hits.map((hit) => hit.memory.memory_id),
    retrieved_records: result.hits.map((hit) => hit.memory),
    workspace_id: item.search.workspaceId,
    scope_kind: item.search.scopeKind,
    scope_id: item.search.scopeId,
  })), { ...input.thresholds, minCases: 1, minExpectedMemories: 1 });
  const findings: HarnessQualityFinding[] = [
    { id: "corpus", passed: funnel.checks.case_count && funnel.checks.expected_count, detail: `cases=${input.cases.length}; requires at least one case and expected memory` },
    { id: "precision", passed: funnel.checks.precision, detail: `precision=${funnel.precision}` },
    { id: "recall", passed: funnel.checks.recall, detail: `recall=${funnel.recall}` },
    { id: "expiry", passed: funnel.checks.expiry, detail: `expiry_leak_rate=${funnel.expiry_leak_rate}` },
    { id: "scope", passed: funnel.checks.scope, detail: `scope_violation_rate=${funnel.scope_violation_rate}` },
    { id: "eligibility", passed: funnel.checks.eligibility, detail: `ineligible_retrieval_rate=${funnel.ineligible_retrieval_rate}` },
    { id: "metadata", passed: funnel.checks.metadata, detail: `metadata_missing_rate=${funnel.metadata_missing_rate}` },
  ];
  for (const { item, result } of results) {
    const actual = new Set(result.hits.map((hit) => hit.memory.memory_id));
    for (const forbidden of item.forbidden_memory_ids || []) findings.push({
      id: `forbidden:${item.name}:${forbidden}`,
      passed: !actual.has(forbidden),
      detail: `retrieved=${[...actual].join(",")}`,
    });
    for (const [memoryId, version] of Object.entries(item.expected_memory_versions || {})) findings.push({
      id: `version:${item.name}:${memoryId}`,
      passed: result.hits.some((hit) => hit.memory.memory_id === memoryId && hit.memory.version === version),
      detail: `expected_version=${version}`,
    });
  }
  return { findings, precision: funnel.precision, recall: funnel.recall, passed: funnel.passed && findings.every((finding) => finding.passed) };
}
