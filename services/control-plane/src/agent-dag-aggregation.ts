import { createHash } from "node:crypto";
import type { AgentDagRecord, AgentResultRecord } from "./types.js";
import { researchRequirements } from "./research-findings.js";
import { isPlainObject } from "./utils.js";
import { quorumAbsorbedNodeIds } from "./agent-dag-quorum-policy.js";

export const MAX_AGENT_DAG_AGGREGATION_PROMPT_BYTES = 64 * 1024;
const MAX_AGENT_DAG_NODE_SNAPSHOT_BYTES = 48 * 1024;
const BULKY_RESULT_KEYS = new Set(["verification", "evidence", "sources", "execution", "logs", "tool_results", "trace"]);

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
}

function utf8Prefix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let end = Math.min(value.length, maxBytes);
  while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) end -= 1;
  return value.slice(0, end);
}

function boundedText(value: string, maxBytes: number, contentRef: string): {
  text: string;
  truncated: boolean;
  original_bytes: number;
  content_digest: string;
  content_ref: string;
} {
  const originalBytes = Buffer.byteLength(value, "utf8");
  const digest = createHash("sha256").update(value, "utf8").digest("hex");
  if (originalBytes <= maxBytes) {
    return { text: value, truncated: false, original_bytes: originalBytes, content_digest: digest, content_ref: contentRef };
  }
  const marker = `...[truncated; original_bytes=${originalBytes}; sha256=${digest}]`;
  const prefix = utf8Prefix(value, Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8")));
  return { text: `${prefix}${marker}`, truncated: true, original_bytes: originalBytes, content_digest: digest, content_ref: contentRef };
}

function compactStructuredValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value;
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 3) return "[nested value omitted]";
  if (Array.isArray(value)) return value.slice(0, 24).map((item) => compactStructuredValue(item, depth + 1));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !BULKY_RESULT_KEYS.has(key))
      .slice(0, 64)
      .map(([key, item]) => [key, compactStructuredValue(item, depth + 1)]));
  }
  return String(value);
}

function boundedOutput(value: unknown, maxBytes: number, contentRef: string): { value: unknown; truncated: boolean; original_bytes: number; content_digest: string; content_ref: string } {
  const original = JSON.stringify(value) ?? "null";
  const originalBytes = Buffer.byteLength(original, "utf8");
  const digest = createHash("sha256").update(original, "utf8").digest("hex");
  const compacted = compactStructuredValue(value);
  if (jsonByteLength(compacted) <= maxBytes) {
    return { value: compacted, truncated: false, original_bytes: originalBytes, content_digest: digest, content_ref: contentRef };
  }
  const marker = { truncated: true, original_bytes: originalBytes, content_digest: digest, content_ref: contentRef, preview: "" };
  const fixedBytes = jsonByteLength(marker);
  const preview = utf8Prefix(original, Math.max(0, maxBytes - fixedBytes));
  return { value: { ...marker, preview }, truncated: true, original_bytes: originalBytes, content_digest: digest, content_ref: contentRef };
}

function compactArtifactRefs(value: unknown, options: { maxUriBytes?: number; maxFieldBytes?: number } = {}): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  const maxUriBytes = options.maxUriBytes ?? Number.POSITIVE_INFINITY;
  const maxFieldBytes = options.maxFieldBytes ?? Number.POSITIVE_INFINITY;
  return value.map((artifact) => {
    const record = artifact && typeof artifact === "object" && !Array.isArray(artifact)
      ? artifact as Record<string, unknown>
      : {};
    const uri = typeof record.uri === "string" ? record.uri : null;
    const boundedUri = uri === null || !Number.isFinite(maxUriBytes)
      ? { text: uri, truncated: false, original_bytes: uri === null ? 0 : Buffer.byteLength(uri, "utf8"), content_digest: null, content_ref: null }
      : boundedText(uri, maxUriBytes, `artifact-uri:${typeof record.artifact_id === "string" ? encodeURIComponent(record.artifact_id) : "unknown"}`);
    return {
      artifact_id: typeof record.artifact_id === "string" ? utf8Prefix(record.artifact_id, maxFieldBytes) : null,
      name: typeof record.name === "string" ? utf8Prefix(record.name, 256) : null,
      // Artifact URIs are locators, not prose. Keep the complete URI at the
      // normal levels; only pathological URIs are bounded at the hard cap.
      uri: boundedUri.text,
      mime_type: typeof record.mime_type === "string" ? utf8Prefix(record.mime_type, maxFieldBytes) : null,
      sha256: typeof record.sha256 === "string" ? utf8Prefix(record.sha256, 64) : null,
      size_bytes: typeof record.size_bytes === "number" ? record.size_bytes : null,
      ...(boundedUri.truncated ? {
        uri_truncated: true,
        uri_original_bytes: boundedUri.original_bytes,
        uri_digest: boundedUri.content_digest,
        uri_ref: boundedUri.content_ref,
      } : {}),
    };
  });
}

function outputDuplicatesSummary(output: unknown, summary: string): boolean {
  if (!summary || output === summary) return output === summary;
  if (!output || typeof output !== "object" || Array.isArray(output)) return false;
  const record = output as Record<string, unknown>;
  return record.text === summary || record.summary === summary;
}

function projectNode(item: object, limits: { objective: number; summary: number; output: number; maxUriBytes?: number; maxFieldBytes?: number }): Record<string, unknown> {
  const record = item as Record<string, unknown>;
  const maxFieldBytes = limits.maxFieldBytes ?? Number.POSITIVE_INFINITY;
  const originalNodeId = typeof record.node_id === "string" ? record.node_id : "unknown-node";
  const nodeId = utf8Prefix(originalNodeId, maxFieldBytes);
  const sourceArtifacts = Array.isArray(record.artifacts) ? record.artifacts : [];
  const artifacts = compactArtifactRefs(sourceArtifacts, limits);
  const boundedField = (value: unknown) => typeof value === "string" ? utf8Prefix(value, maxFieldBytes) : value ?? null;
  const projection: Record<string, unknown> = {
    node_id: nodeId,
    ...(nodeId !== originalNodeId ? { node_id_truncated: true } : {}),
    task_id: boundedField(record.task_id),
    result_id: boundedField(record.result_id),
    child_session_id: boundedField(record.child_session_id),
    agent_run_id: boundedField(record.latest_agent_run_id),
    name: boundedField(record.name),
    kind: boundedField(record.kind),
    role: boundedField(record.role),
    status: boundedField(record.status),
    result_status: boundedField(record.result_status),
    review_verdict: boundedField(record.review_verdict),
    error_code: boundedField(record.error_code),
    artifacts,
    verification: record.verification && typeof record.verification === "object"
      ? {
          status: boundedField((record.verification as Record<string, unknown>).status),
          reviewer_agent_run_id: boundedField((record.verification as Record<string, unknown>).reviewer_agent_run_id),
        }
      : null,
  };
  let summary = "";
  for (const [field, limit] of [["objective", limits.objective], ["summary", limits.summary]] as const) {
    const value = typeof record[field] === "string" ? record[field] as string : "";
    const bounded = boundedText(value, limit, `agent-result:${encodeURIComponent(nodeId)}/${field}`);
    projection[field] = bounded.text;
    if (field === "summary") summary = value;
    if (bounded.truncated) {
      projection[`${field}_truncated`] = true;
      projection[`${field}_original_bytes`] = bounded.original_bytes;
      projection[`${field}_digest`] = bounded.content_digest;
      projection[`${field}_ref`] = bounded.content_ref;
    }
  }
  if (outputDuplicatesSummary(record.output, summary)) {
    projection.output = null;
    projection.output_omitted = true;
    projection.output_alias = "summary";
  } else if (limits.output === 0) {
    projection.output = null;
    if (record.output !== undefined && record.output !== null) projection.output_omitted = true;
  } else {
    const output = boundedOutput(record.output ?? null, limits.output, `agent-result:${encodeURIComponent(nodeId)}/output`);
    projection.output = output.value;
    if (output.truncated) {
      projection.output_truncated = true;
      projection.output_original_bytes = output.original_bytes;
      projection.output_digest = output.content_digest;
      projection.output_ref = output.content_ref;
    }
  }
  return projection;
}

function projectAtLevel(items: readonly object[], level: number): Array<Record<string, unknown>> {
  const limits = [
    { objective: 2_048, summary: 8_192, output: 8_192 },
    { objective: 1_024, summary: 4_096, output: 4_096 },
    { objective: 512, summary: 2_048, output: 1_024 },
    { objective: 256, summary: 1_024, output: 256 },
    { objective: 128, summary: 512, output: 0 },
    { objective: 64, summary: 256, output: 0, maxUriBytes: 512, maxFieldBytes: 128 },
  ][Math.min(level, 5)]!;
  return items.map((item) => projectNode(item, limits));
}

/**
 * Detect only explicit claims that the accepted Reviewer record is absent.
 * Keep this vocabulary narrow so unrelated negative facts in a summary do not
 * get associated with a later reviewer-positive statement.
 */
export function summaryContradictsAcceptedReviewer(summaryText: string): boolean {
  const text = String(summaryText || "").replace(/\s+/gu, " ").trim();
  if (!text) return false;

  return [
    /\bno\s+(?:independent\s+)?reviewer\b/iu,
    /\bwithout\s+(?:an?\s+)?(?:independent\s+)?reviewer\b/iu,
    /\b(?:an?\s+)?(?:independent\s+)?reviewer\s+(?:is|was)\s+(?:missing|absent|not\s+(?:present|recorded|available))\b/iu,
    /\breview(?:er)?[_ ]verdict\s*:\s*(?:null|none|missing)\b/iu,
    /(?:没有|不存在|未记录|缺少)(?:\s*记录)?\s*(?:独立的?\s*)?(?:reviewer|审查员|审核员|审阅者|评审员)/iu,
    /(?:reviewer|审查员|审核员|审阅者|评审员)\s*(?:缺失|不存在|未记录|没有)/iu,
    /(?:review(?:er)?[_ ]verdict)\s*[:：]\s*(?:null|none|missing|未记录)/iu,
  ].some((pattern) => pattern.test(text));
}

/**
 * Build the reducer input without applying one global character slice. A
 * global slice can keep the first node and silently discard every later node
 * (and can leave invalid JSON). Every node remains represented, while bulky
 * execution evidence is replaced with a digest and durable lookup reference.
 */
export function aggregationNodeResultsForPrompt<T extends object>(items: readonly T[]): Array<Record<string, unknown>> {
  for (let level = 0; level <= 5; level += 1) {
    const projected = projectAtLevel(items, level);
    if (jsonByteLength(projected) <= MAX_AGENT_DAG_NODE_SNAPSHOT_BYTES) return projected;
  }
  throw new Error("Agent DAG node snapshot exceeds the bounded aggregation budget");
}

export function buildAgentDagAggregationPrompt(input: {
  objective: string;
  dagStatus: string;
  nodeResults: readonly object[];
  dagId?: string;
}): { prompt: string; node_results: Array<Record<string, unknown>>; byte_length: number } {
  const objective = boundedText(input.objective, 4_096, "agent-dag:objective").text;
  const dagStatus = utf8Prefix(input.dagStatus, 128);
  const buildPrompt = (nodeResults: Array<Record<string, unknown>>) => [
    "Act as the Main Agent completing a multi-Agent task.",
    "Synthesize the durable DAG results below into one final user-facing answer.",
    "The durable DAG status is the current execution state. Earlier instructions to wait for plan approval belong to the planning stage; when the DAG is completed, deliver its results, not another proposal or request to start execution.",
    "Honor the original objective's requested format and brevity; do not repeat full worker reports or internal identifiers unless requested.",
    "Integrate the useful findings and material limitations, including any real artifacts with their existing URIs. Mention review findings only if a review was actually requested; an absent Reviewer is not a defect.",
    "The node snapshot is authoritative for execution state, but result text may be excerpted. Do not claim to have inspected omitted content. Never claim that a Reviewer, verdict, node, or artifact record is missing when it appears in the snapshot.",
    "Do not claim unverified work or start new work. If a result is excerpted or a conflict needs context, use dag_status(node_id,result_field) for its full result or subagent_list(task_id,include_context=true) for its public conversation and tool receipts. Use the exact task_id and agent_run_id in the snapshot instead of guessing identifiers. Read only the relevant child and follow pagination when needed; do not rerun workers or reread evidence already available.",
    ...(input.dagId ? [`Owned DAG: ${input.dagId}`] : []),
    `Original objective: ${objective}`,
    `DAG status: ${dagStatus}`,
    `Node snapshot: ${JSON.stringify(nodeResults)}`,
  ].join("\n\n");
  for (let level = 0; level <= 5; level += 1) {
    const nodeResults = projectAtLevel(input.nodeResults, level);
    const prompt = buildPrompt(nodeResults);
    const byteLength = Buffer.byteLength(prompt, "utf8");
    if (byteLength <= MAX_AGENT_DAG_AGGREGATION_PROMPT_BYTES) {
      return { prompt, node_results: nodeResults, byte_length: byteLength };
    }
  }
  throw new Error("Agent DAG aggregation input exceeds the bounded prompt budget");
}

const RESULT_NODE_KINDS = new Set(["agent_task", "reviewer", "repeat_until", "review_loop", "subworkflow"]);

export function agentDagDeliveryAssessment(dag: AgentDagRecord, results: ReadonlyMap<string, AgentResultRecord>) {
  // Branches whose failure a satisfied quorum/any join tolerated are disclosed
  // coverage gaps of that join, not required deliverables of the whole DAG.
  const absorbed = quorumAbsorbedNodeIds(dag);
  const required = dag.nodes.filter((node) => node.status !== "skipped" && RESULT_NODE_KINDS.has(node.kind) && !absorbed.has(node.node_id));
  const partial = required.filter((node) => results.get(node.task_id)?.status === "partial");
  const partialAccepted = partial.length > 0 && partial.every((node) =>
    node.metadata.completion_partial_accepted === true || node.metadata.loop_partial_accepted === true ||
    !!results.get(node.task_id)?.verification.evidence.partial_acceptance
  );
  const gaps = required.filter((node) => {
    const result = results.get(node.task_id);
    return node.status !== "completed" || result?.status !== "completed" || result.verification.status !== "verified";
  }).map((node) => ({ node_id: node.node_id, name: node.name, result_status: results.get(node.task_id)?.status || null,
    verification_status: results.get(node.task_id)?.verification.status || "unverified" }));
  const reviewerAccepted = !dag.policy.require_reviewer || required.some((node) =>
    node.role === "reviewer" && node.metadata.review_verdict === "accepted" &&
    results.get(node.task_id)?.status === "completed" && results.get(node.task_id)?.verification.status === "verified"
  );
  const full = dag.status === "completed" && gaps.length === 0 && reviewerAccepted;
  const acceptedPartialDelivery = dag.status === "completed" && partialAccepted &&
    required.every((node) => node.status === "completed") &&
    gaps.every((gap) => partial.some((node) => node.node_id === gap.node_id));
  const coverage = { verified: 0, total: 0 };
  const perNodeCoverage: Array<{ node_id: string; name: string; verified: number; total: number; ratio: number }> = [];
  for (const node of required) {
    const requirements = researchRequirements(node.output_contract);
    if (!requirements.length) continue;
    coverage.total += requirements.length;
    const result = results.get(node.task_id);
    const contract = result?.verification.evidence.completion_contract;
    const verifiedCount = result?.verification.status === "verified" && isPlainObject(contract) && isPlainObject(contract.research) && Array.isArray(contract.research.findings)
      ? (() => {
          const verified = new Set(contract.research.findings.filter(row => isPlainObject(row) && row.status === "verified").map(row => row.id));
          return requirements.filter(requirement => verified.has(requirement.id)).length;
        })()
      : 0;
    coverage.verified += verifiedCount;
    perNodeCoverage.push({
      node_id: node.node_id,
      name: node.name,
      verified: verifiedCount,
      total: requirements.length,
      ratio: Number((verifiedCount / requirements.length).toFixed(4)),
    });
  }
  return { status: full ? "full" : acceptedPartialDelivery ? "partial" : "incomplete",
    ...(coverage.total ? {
      research_coverage: {
        ...coverage,
        ratio: Number((coverage.verified / coverage.total).toFixed(4)),
        per_node: perNodeCoverage,
      },
    } : {}),
    partial_accepted: partialAccepted, verification_status: full ? "verified" : required.some((node) =>
      results.get(node.task_id)?.verification.status === "rejected") ? "rejected" : "unverified",
    apply_allowed: full, gaps, reviewer_accepted: reviewerAccepted };
}

export function qualifiedAgentDagFinalResult(dag: AgentDagRecord, results: ReadonlyMap<string, AgentResultRecord>) {
  if (agentDagDeliveryAssessment(dag, results).status === "incomplete") return null;
  const explicit = dag.nodes.filter((node) => node.metadata.final_aggregate === true);
  const candidates = explicit.length ? explicit : dag.nodes.filter((node) =>
    node.metadata.execution_purpose === "synthesis" && node.metadata.final_aggregate !== false && node.role !== "reviewer" &&
    !dag.nodes.some((consumer) => consumer.status !== "skipped" && RESULT_NODE_KINDS.has(consumer.kind) && consumer.depends_on.includes(node.node_id)));
  if (candidates.length !== 1) return null;
  const node = candidates[0]!;
  const upstream = new Set<string>();
  const visit = (nodeId: string) => {
    if (upstream.has(nodeId)) return;
    upstream.add(nodeId);
    dag.nodes.find((candidate) => candidate.node_id === nodeId)?.depends_on.forEach(visit);
  };
  visit(node.node_id);
  if (dag.nodes.some((candidate) => candidate.status !== "skipped" && candidate.role !== "reviewer" &&
      RESULT_NODE_KINDS.has(candidate.kind) && !upstream.has(candidate.node_id))) return null;
  const result = results.get(node.task_id);
  if (!result || node.status !== "completed" || result.status !== "completed" || result.verification.status !== "verified" || !result.summary.trim()) return null;
  return { node, result };
}

const INTERNAL_DELIVERY_FIELDS = new Set([
  "agent_run_id", "agent_binding_snapshot", "dag_id", "dag_state", "dependency_results",
  "evidence_snapshot_revision", "expected_artifacts", "input_contract", "mission_inputs", "node_id",
  "output_contract", "result_id", "session_id", "state_revision", "task_id",
]);

function parseStructuredDelivery(text: string): Record<string, unknown> | unknown[] | null {
  const source = text.trim();
  const fenced = source.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu);
  // Final-node reports sometimes wrap their typed result in execution prose.
  // Only unwrap one explicitly labeled JSON block; mixed code stays intact.
  const blocks = !fenced && (source.match(/^\s*```/gmu) || []).length === 2
    ? [...source.matchAll(/^\s*```json[ \t]*\r?\n([\s\S]*?)^\s*```[ \t]*$/gimu)] : [];
  try {
    const value: unknown = JSON.parse(fenced ? fenced[1]! : blocks.length === 1 ? blocks[0]![1]! : source);
    if (value === null || typeof value !== "object") return null;
    const block = blocks[0];
    if (block) {
      const narrative = (text: string) => {
        const prose = text.trim();
        return /^(?:I have read|已(?:完整)?读取)[\s\S]{0,300}typed_output|^(?:\*\*)?(?:执行说明|供主\s*Agent\s*复核)/iu.test(prose) ? "" : prose;
      };
      const intro = narrative(source.slice(0, block.index));
      const notes = narrative(source.slice(block.index + block[0].length));
      if (intro || notes) return {
        ...(intro ? { narrative_reply: intro } : {}), report: value,
        ...(notes ? { data_caveats: notes } : {}),
      };
    }
    return value as Record<string, unknown> | unknown[];
  } catch {
    return null;
  }
}

function deliveryEntries(value: Record<string, unknown>): [string, unknown][] {
  return Object.entries(value).filter(([key]) => !INTERNAL_DELIVERY_FIELDS.has(key));
}

function deliveryFieldLabel(key: string, chinese: boolean): string {
  const labels: Record<string, string> = chinese ? {
    comparison: "对比结果", comparison_table: "对比表", conclusions: "结论", report: "报告",
    data_caveats: "数据口径与限制", evidence_labeling: "依据说明", sources: "来源", findings: "发现",
    cities: "城市与来源", city: "城市", forecast_days: "预报天数", itinerary_days: "行程天数",
    weather_comparison_table: "四城天气对比", travel_advice: "出行建议",
    data_quality_notes: "数据口径与未核实事项", merged_itinerary: "各城三天行程", itineraries: "各城三天行程",
  } : {};
  return labels[key] || key.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[._-]+/gu, " ")
    .replace(/\b\w/gu, (character) => character.toUpperCase());
}

function deliveryTableCell(value: unknown): string {
  return String(value ?? "").replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")
    .replace(/\|/gu, "&#124;").replace(/\r\n?|\n/gu, "<br>");
}

function structuredDeliveryMarkdown(value: unknown, chinese: boolean, depth = 0): string {
  if (value === null || value === undefined) return chinese ? "未提供" : "Not provided";
  // Recover double-escaped paragraph/Markdown breaks, while preserving paths
  // such as C:\new\notes that do not contain a prose break.
  if (typeof value === "string" && /\\n(?:\\n|[ \t]*[|#*-])/u.test(value)) return value.replace(/\\r\\n|\\n/gu, "\n");
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value)) {
    if (!value.length) return chinese ? "无" : "None";
    const rows = value.filter((item): item is Record<string, unknown> =>
      item !== null && typeof item === "object" && !Array.isArray(item));
    if (rows.length === value.length && rows.every((row) =>
      deliveryEntries(row).every(([, cell]) => cell === null || typeof cell !== "object"))) {
      const columns = [...new Set(rows.flatMap((row) => deliveryEntries(row).map(([key]) => key)))];
      if (columns.length) return [
        `| ${columns.map((key) => deliveryTableCell(deliveryFieldLabel(key, chinese))).join(" | ")} |`,
        `| ${columns.map(() => "---").join(" | ")} |`,
        ...rows.map((row) => `| ${columns.map((key) => deliveryTableCell(row[key])).join(" | ")} |`),
      ].join("\n");
    }
    return value.map((item) => `- ${structuredDeliveryMarkdown(item, chinese, depth + 1).replace(/\n/gu, "\n  ")}`).join("\n");
  }
  const entries = deliveryEntries(value as Record<string, unknown>);
  if (depth === 0) entries.sort(([left], [right]) =>
    Number(["cities", "sources"].includes(left)) - Number(["cities", "sources"].includes(right)));
  return entries.map(([key, item]) => {
    const body = structuredDeliveryMarkdown(item, chinese, depth + 1);
    if (["text", "markdown", "report_markdown", "narrative_reply", "summary"].includes(key) && typeof item === "string") return body;
    return `${"#".repeat(Math.min(6, depth + 2))} ${deliveryFieldLabel(key, chinese)}\n\n${body}`;
  }).join("\n\n");
}

export function agentDagFinalDeliveryText(result: AgentResultRecord): string {
  const files = result.artifact_refs.filter((artifact) => artifact.kind === "generated_output" &&
    /^\/api\/sessions\/[^/]+\/artifacts\/[^/]+\/download$/u.test(artifact.uri || ""));
  const structured = parseStructuredDelivery(result.summary);
  const links = files.filter(artifact => structured || !result.summary.includes(`](${artifact.uri})`))
    .map(artifact => `[${artifact.name.replace(/[\[\]\\]/gu, "\\$&")}](${artifact.uri})`);
  if (!structured) return links.length ? [result.summary, ...links].join("\n\n") : result.summary;
  const chinese = /[\u3400-\u9fff]/u.test(result.summary);
  if (!files.length) return structuredDeliveryMarkdown(structured, chinese).trim() || (chinese ? "任务已完成。" : "Task completed.");
  const summary = typeof result.output.summary === "string" && result.output.summary.trim() && !parseStructuredDelivery(result.output.summary)
    ? result.output.summary.trim() : chinese ? "任务已完成，文件已生成。" : "Task completed. The generated files are ready.";
  return [summary, ...links].join("\n\n");
}
