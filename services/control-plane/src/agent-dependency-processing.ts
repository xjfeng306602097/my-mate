import { createHash } from "node:crypto";
import { AgentDependencyResultReadError, readAgentDependencyResultPage, resolveAgentDependencyResultField } from "./agent-dependency-result-reader.js";
import { canonicalDependencyJson, DEPENDENCY_RESULT_FIELDS, validateDependencyResultBinding } from "./dependency-result-content.js";
import { getAgentDag, getAgentTask, listAgentResults } from "./agent-orchestration-store.js";
import { dependencySelections, type AgentDependencySelection } from "./agent-dependency-contract.js";
import { dependencyResultFieldDigest } from "./dependency-result-content.js";
import { researchRequirements, type ResearchFinding } from "./research-findings.js";
import { isPlainObject } from "./utils.js";
import type { AgentArtifactReference, AgentDagNode, AgentDagRecord, AgentTaskRecord, SessionRecord } from "./types.js";

export function pinnedResearchFindings(dag: AgentDagRecord, consumer: AgentDagNode): ResearchFinding[] {
  const bindings = isPlainObject(consumer.metadata.dependency_result_bindings) ? consumer.metadata.dependency_result_bindings : {};
  return consumer.depends_on.flatMap(id => {
    const producer = dag.nodes.find(node => node.node_id === id);
    if (!producer) return [];
    const requirements = researchRequirements(producer.output_contract);
    if (!requirements.length) return [];
    const binding = isPlainObject(bindings[id]) ? bindings[id] : null;
    const result = binding && listAgentResults(producer.task_id).find(row => row.result_id === binding.result_id);
    if (!result || !binding) return requirements.map(row => ({ ...row, status: "pending" as const }));
    validateDependencyResultBinding({ binding, result, expectedNode: producer, expectedTaskId: producer.task_id, context: "dependency" });
    const contract = result.verification.evidence?.completion_contract;
    const research = isPlainObject(contract) && isPlainObject(contract.research) ? contract.research.findings : null;
    const rows = Array.isArray(research) ? research as ResearchFinding[] : [];
    return requirements.map(requirement => rows.find(row => row.id === requirement.id) ?? { ...requirement, status: "pending" as const });
  });
}

export const DEPENDENCY_REFERENCE_SCHEMA = {
  type: "object", properties: {
    result_id: { type: "string", minLength: 1, maxLength: 200 },
    field: { type: "string", enum: DEPENDENCY_RESULT_FIELDS },
    digest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
    start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 0 },
    sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
    path: { type: "array", minItems: 1, maxItems: 16, items: { type: "string", minLength: 1, maxLength: 200 } },
  }, required: ["result_id", "field", "digest", "start", "end", "sha256"], additionalProperties: false,
} as const;

const sourceProperties = {
  result_id: DEPENDENCY_REFERENCE_SCHEMA.properties.result_id,
  field: DEPENDENCY_REFERENCE_SCHEMA.properties.field,
  digest: DEPENDENCY_REFERENCE_SCHEMA.properties.digest,
  path: DEPENDENCY_REFERENCE_SCHEMA.properties.path,
};
const sourceRequired = ["result_id", "field", "digest"];
const pageSchema = { type: "object", properties: { ...sourceProperties,
  mode: { type: "string", enum: ["page"] }, page: { type: "integer", minimum: 1, maximum: 100000 },
  page_bytes: { type: "integer", minimum: 128, maximum: 65536, description: "Legacy hint; fixed 16 KiB encoded page boundaries." },
}, required: [...sourceRequired, "page"], not: { required: ["path"] }, additionalProperties: false };
const inspectionProperties = {
  excerpts: { type: "array", minItems: 1, maxItems: 32, items: { type: "object", properties: {
    start_marker: { type: "string", minLength: 1, maxLength: 1000 }, end_marker: { type: "string", minLength: 1, maxLength: 1000 },
    occurrence: { type: "integer", minimum: 1, maximum: 1000 }, include_content: { type: "boolean" },
  }, required: ["start_marker"], additionalProperties: false } },
  numbered_sections: { type: "object", properties: { prefix: { type: "string", minLength: 1, maxLength: 80 },
    first: { type: "integer", minimum: 0 }, last: { type: "integer", minimum: 0 }, width: { type: "integer", minimum: 1, maximum: 6 },
    stop_marker: { type: "string", minLength: 1, maxLength: 1000 },
  }, required: ["prefix", "first", "last"], additionalProperties: false },
};
const completeSchema = { type: "object", properties: { ...sourceProperties, ...inspectionProperties, mode: { type: "string", enum: ["complete"] } },
  required: [...sourceRequired, "mode"], additionalProperties: false };
const inspectSchema = { type: "object", properties: { ...sourceProperties, ...inspectionProperties, mode: { type: "string", enum: ["inspect"] } },
  required: [...sourceRequired, "mode"], additionalProperties: false };
export const DEPENDENCY_READ_SCHEMA = { type: "object", oneOf: [pageSchema, completeSchema, inspectSchema, {
  type: "object", properties: { mode: { type: "string", enum: ["batch"] },
    requests: { type: "array", minItems: 1, maxItems: 8, items: { oneOf: [pageSchema, completeSchema, inspectSchema] } },
  }, required: ["mode", "requests"], additionalProperties: false,
}] };

function boundedResponse(result: Record<string, unknown>): Record<string, unknown> {
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > 128 * 1024) {
    fail("agent_dependency_result_requires_pages", "Response exceeds the 128 KiB transport limit. Split the batch or read original pages; no source content was removed.");
  }
  return result;
}

function fail(code: string, message: string): never {
  throw new AgentDependencyResultReadError(code, message);
}

function activeTask(session: SessionRecord): void {
  const task = getAgentTask(session.workspace_id || "default", String(session.metadata?.agent_task_id || ""));
  if (!task?.assigned_agent_run_id || task.assigned_agent_run_id !== session.metadata?.parent_agent_run_id) {
    fail("agent_dependency_result_not_authorized", "Dependency processing requires the current assigned task run.");
  }
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value : canonicalDependencyJson(value);
}

function selectedValue(value: unknown, path: unknown): unknown {
  if (path === undefined) return value;
  if (!Array.isArray(path) || !path.length || path.length > 16 || path.some((key) => typeof key !== "string" || !key ||
    ["__proto__", "prototype", "constructor"].includes(key))) fail("agent_dependency_selection_missing", "Invalid explicit source field path.");
  let selected = value;
  for (const key of path) {
    if (!selected || typeof selected !== "object" || !Object.prototype.hasOwnProperty.call(selected, key)) {
      fail("agent_dependency_selection_missing", "The explicit source field path does not exist. For structured reports use typed_output and its exact text property path.");
    }
    selected = (selected as Record<string, unknown>)[key];
  }
  if (typeof selected !== "string") fail("agent_dependency_selection_missing", "The selected source field must be a string; structured values are not silently flattened.");
  return selected;
}

function textDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function validBoundary(text: string, offset: number): boolean {
  return offset === 0 || offset === text.length || !(text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff &&
    text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff);
}

export function dependencyReferenceText(session: SessionRecord, reference: Record<string, unknown>): string {
  activeTask(session);
  const resolved = resolveAgentDependencyResultField({ session, resultId: String(reference.result_id || ""), field: reference.field, digest: reference.digest });
  const text = textValue(selectedValue(resolved.value, reference.path));
  const start = reference.start, end = reference.end;
  if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > text.length ||
    !validBoundary(text, start) || !validBoundary(text, end)) fail("agent_dependency_reference_invalid", "Invalid UTF-16 source range.");
  const selected = text.slice(start, end);
  if (textDigest(selected) !== reference.sha256) fail("agent_dependency_reference_digest_mismatch", "The selected source range digest does not match.");
  return selected;
}

export function dependencySelectionSource(session: SessionRecord, selection: AgentDependencySelection): {
  source: AgentDependencySelection; content: string; source_ref: Record<string, unknown>;
} {
  activeTask(session);
  const dag = getAgentDag(session.workspace_id || "default", String(session.metadata?.agent_dag_id || ""));
  const consumer = dag?.nodes.find((node) => node.task_id === session.metadata?.agent_task_id);
  const upstream = dag?.nodes.find((node) => consumer?.depends_on.includes(node.node_id) &&
    (node.node_id === selection.node_id || node.definition_node_id === selection.node_id));
  const binding = upstream ? (consumer?.metadata.dependency_result_bindings as Record<string, { result_id?: string }> | undefined)?.[upstream.node_id] : null;
  const result = upstream ? listAgentResults(upstream.task_id).find((candidate) => candidate.result_id === binding?.result_id) : null;
  if (!result) fail("agent_dependency_result_not_authorized", `Source ${selection.node_id} is not a pinned direct dependency.`);
  const value = selection.field === "summary" ? result.summary : result.typed_output ?? result.output;
  const resolved = resolveAgentDependencyResultField({ session, resultId: result.result_id, field: selection.field, digest: dependencyResultFieldDigest(value) });
  const content = textValue(selectedValue(resolved.value, selection.path));
  return { source: selection, content, source_ref: { result_id: resolved.resultId, field: resolved.field, digest: resolved.digest,
    ...(selection.path ? { path: selection.path } : {}), start: 0, end: content.length, sha256: textDigest(content) } };
}

export function requiredSourceInclusionIssues(session: SessionRecord, task: AgentTaskRecord, contents: string[]): string[] {
  const sources = dependencySelections(task.expected_output.required_source_inclusions).map((selection) => dependencySelectionSource(session, selection));
  if (!sources.length || contents.some((content) => sources.every((source) => content.includes(source.content)))) return [];
  return [`Required full sources must appear unchanged together in one deliverable: ${sources.map((source) =>
    `${source.source.node_id}:${source.source.field}${source.source.path ? `.${source.source.path.join(".")}` : ""}`).join(", ")}. Use full source_ref; partial quotations and manually changed tails do not satisfy this contract.`];
}

export function sourceArtifactContractIssues(session: SessionRecord, task: AgentTaskRecord, artifacts: AgentArtifactReference[]): string[] {
  return requiredSourceInclusionIssues(session, task, artifacts.filter((artifact) => artifact.kind === "generated_output" &&
    typeof artifact.uri === "string" && artifact.uri.startsWith("/api/sessions/") && typeof artifact.metadata?.generated_text_content === "string")
    .map((artifact) => String(artifact.metadata!.generated_text_content)));
}

export function readAgentDependencyResult(session: SessionRecord, args: Record<string, unknown>): Record<string, unknown> {
  if (args.mode === "batch") {
    activeTask(session);
    if (!Array.isArray(args.requests) || !args.requests.length || args.requests.length > 8 || args.requests.some((request) =>
      !request || typeof request !== "object" || Array.isArray(request) || request.mode === "batch")) fail("invalid_arguments", "A batch requires 1 to 8 non-batch source requests.");
    return boundedResponse({ ok: true, mode: "batch", results: args.requests.map((request) => readAgentDependencyResult(session, request)) });
  }
  if (!args.mode || args.mode === "page") return readAgentDependencyResultPage({ session, resultId: String(args.result_id || ""),
    field: args.field, digest: args.digest, page: args.page, pageBytes: args.page_bytes });
  activeTask(session);
  const resolved = resolveAgentDependencyResultField({ session, resultId: String(args.result_id || ""), field: args.field, digest: args.digest });
  const selected = selectedValue(resolved.value, args.path);
  const text = textValue(selected);
  const base = { ok: true, result_id: resolved.resultId, field: resolved.field, digest: resolved.digest,
    ...(args.path === undefined ? {} : { path: args.path }),
    source_chars: text.length, source_bytes: Buffer.byteLength(text, "utf8"), range_encoding: "utf-16", source_materialized_complete: true,
    source_ref: { result_id: resolved.resultId, field: resolved.field, digest: resolved.digest,
      ...(args.path === undefined ? {} : { path: args.path }), start: 0, end: text.length, sha256: textDigest(text) } };
  const complete = args.mode === "complete";
  if (complete) {
    if (Buffer.byteLength(JSON.stringify(text), "utf8") > 128 * 1024) {
      fail("agent_dependency_result_requires_pages", "Full result exceeds one response's 128 KiB transport limit. Read the original pages; no source content was removed.");
    }
    if (args.excerpts === undefined && args.numbered_sections === undefined) {
      return boundedResponse({ ...base, content: text, encoding: typeof selected === "string" ? "utf-8-text" : "canonical-json", complete: true });
    }
  }
  if (!complete && args.mode !== "inspect") fail("invalid_arguments", "mode must be page, complete or inspect.");
  const selectors = Array.isArray(args.excerpts) ? args.excerpts as Array<Record<string, unknown>> : [];
  if (selectors.length > 32) fail("invalid_arguments", "At most 32 excerpts may be selected per request.");
  const excerpts = selectors.map((selector) => {
    const marker = String(selector.start_marker || "");
    const occurrence = Number(selector.occurrence ?? 1);
    if (!marker || !Number.isSafeInteger(occurrence) || occurrence < 1 || occurrence > 1000) fail("invalid_arguments", "An excerpt requires a literal start_marker and a positive occurrence.");
    let start = -1;
    for (let index = 0; index < occurrence; index += 1) {
      start = text.indexOf(marker, start < 0 ? 0 : start + marker.length);
      if (start < 0) fail("agent_dependency_selection_missing", "The requested source marker occurrence does not exist.");
    }
    const endMarker = typeof selector.end_marker === "string" ? selector.end_marker : "";
    const end = endMarker ? text.indexOf(endMarker, start + marker.length) : text.length;
    if (end < 0) fail("agent_dependency_selection_missing", "The requested end marker does not exist after the start marker.");
    const content = text.slice(start, end);
    if (selector.include_content === true && Buffer.byteLength(JSON.stringify(content), "utf8") > 16 * 1024) {
      fail("agent_dependency_selection_requires_pages", "Selected text exceeds one excerpt's transport limit. Use its source pages or request references without content.");
    }
    return { source_ref: { result_id: resolved.resultId, field: resolved.field, digest: resolved.digest,
      ...(args.path === undefined ? {} : { path: args.path }), start, end, sha256: textDigest(content) },
      size_bytes: Buffer.byteLength(content, "utf8"), ...(selector.include_content === true ? { content } : {}) };
  });
  let sequence: Record<string, unknown> | null = null;
  if (args.numbered_sections && typeof args.numbered_sections === "object") {
    const spec = args.numbered_sections as Record<string, unknown>;
    const prefix = String(spec.prefix || "");
    const first = Number(spec.first), last = Number(spec.last), width = Number(spec.width ?? 3);
    if (!prefix || prefix.length > 80 || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last < first || last - first >= 1000 ||
      !Number.isSafeInteger(width) || width < 1 || width > 6 || String(last).length > width) fail("invalid_arguments", "Invalid numbered section range.");
    const stopMarker = typeof spec.stop_marker === "string" ? spec.stop_marker : "";
    const stop = stopMarker ? text.indexOf(stopMarker) : text.length;
    if (stop < 0) fail("agent_dependency_selection_missing", "Sequence stop marker is absent.");
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const headings = [...text.slice(0, stop).matchAll(new RegExp(`^[\\t ]*(?:#{1,6}[\\t ]+)?(?:\\*\\*)?${escaped}(\\d{${width}})(?!\\d)`, "gmu"))];
    const observed = headings.map((match) => Number(match[1]));
    if (observed.length > 1000) fail("agent_dependency_inspection_too_large", "More than 1000 numbered headings; narrow the inspected section.");
    const counts = new Map<number, number>();
    observed.forEach((number) => counts.set(number, (counts.get(number) || 0) + 1));
    const missing = Array.from({ length: last - first + 1 }, (_, index) => first + index).filter((number) => !counts.has(number));
    const duplicates = [...counts].filter(([, count]) => count > 1).map(([number]) => number);
    const unexpected = [...counts.keys()].filter((number) => number < first || number > last);
    sequence = { prefix, first, last, expected_count: last - first + 1, observed_count: observed.length, missing, duplicates, unexpected,
      ordered: observed.every((number, index) => number === first + index),
      passed: missing.length === 0 && duplicates.length === 0 && unexpected.length === 0 && observed.length === last - first + 1 && observed.every((number, index) => number === first + index),
      stop_marker_found: Boolean(stopMarker), stop_offset: stop,
      evidence_scope: "Literal numbered headings in the requested source span, not semantic coverage or real-world test execution." };
  }
  return boundedResponse({ ...base, sequence, excerpts,
    ...(complete ? { content: text, encoding: typeof selected === "string" ? "utf-8-text" : "canonical-json", complete: true } : {}),
    instruction: complete
      ? "Full source is provided for semantic analysis. Sequence checks are mechanical, not semantic coverage. Pass source_ref to text_file_create.parts to quote unchanged source without retyping it."
      : "Only requested deterministic checks and selections are returned. This is not a semantic summary or evidence that the model read the whole source. Use mode=complete or page for semantic analysis; pass source_ref to text_file_create.parts to quote unchanged source without retyping it." });
}

export function assembleDependencyText(session: SessionRecord, args: Record<string, unknown>, allowedToolNames?: Iterable<string>): { content: string; sourceRefs: Record<string, unknown>[] } {
  const sourceRefs: Record<string, unknown>[] = [];
  const content = Array.isArray(args.parts) ? args.parts.map((part: { text?: string; source_ref?: Record<string, unknown> }) => {
    if (!part.source_ref) return part.text || "";
    if (allowedToolNames && !new Set(allowedToolNames).has("agent_dependency_result_read")) {
      fail("agent_dependency_result_not_authorized", "Source assembly requires dependency reader permission in the current capability projection.");
    }
    const text = dependencyReferenceText(session, part.source_ref);
    sourceRefs.push(part.source_ref);
    return text;
  }).join("") : String(args.content);
  if (!content.trim() || content.length > 200000) fail("invalid_arguments", "Assembled text must be non-empty and at most 200000 characters. No content was truncated.");
  const task = getAgentTask(session.workspace_id || "default", String(session.metadata?.agent_task_id || ""));
  if (task?.expected_output.required_source_inclusions !== undefined) {
    if (allowedToolNames && !new Set(allowedToolNames).has("agent_dependency_result_read")) {
      fail("agent_dependency_result_not_authorized", "Full-source validation requires the current dependency reader permission.");
    }
    const issues = requiredSourceInclusionIssues(session, task, [content]);
    if (issues.length) fail("agent_dependency_source_coverage_incomplete", issues.join(" "));
  }
  return { content, sourceRefs };
}
