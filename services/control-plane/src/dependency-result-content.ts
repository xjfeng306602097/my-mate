import { createHash } from "node:crypto";
import type { AgentDagNode, AgentResultRecord } from "./types.js";

export type DependencyResultFieldName = "summary" | "typed_output";

export function dependencyResultDigest(result: AgentResultRecord): string {
  const payload = {
    result_id: result.result_id,
    task_id: result.task_id,
    agent_run_id: result.agent_run_id,
    producer_node_id: result.producer_node_id ?? null,
    producer_task_id: result.producer_task_id ?? result.task_id,
    producer_result_id: result.producer_result_id ?? result.result_id,
    status: result.status,
    summary: result.summary,
    typed_output: result.typed_output ?? result.output,
    artifact_refs: result.artifact_refs,
    evidence_refs: Array.isArray(result.evidence_refs) ? result.evidence_refs : [],
    state_revision: result.state_revision ?? null,
    generated_at: result.generated_at ?? result.created_at,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function validateDependencyResultBinding(input: {
  binding: Record<string, unknown>;
  result: AgentResultRecord;
  expectedNode: AgentDagNode;
  expectedTaskId: string;
  context: "dependency" | "review";
}): { producer_node_id: string | null; producer_task_id: string; result_digest: string; state_revision: number | null } {
  const { binding, result, expectedNode, expectedTaskId, context } = input;
  const producerNodeId = result.producer_node_id ?? expectedNode.node_id;
  const producerTaskId = result.producer_task_id ?? result.task_id;
  const stateRevision = result.state_revision ?? null;
  const digest = dependencyResultDigest(result);
  const fail = (message: string) => {
    throw Object.assign(new Error(message), { code: "agent_dependency_result_binding_mismatch" });
  };
  if (result.task_id !== expectedTaskId) fail(`${context === "review" ? "Reviewer" : "Dependency"} result ${result.result_id} belongs to task ${result.task_id}, expected ${expectedTaskId}.`);
  if (typeof binding.result_id !== "string" || binding.result_id !== result.result_id) fail(`Pinned ${context} result does not match the persisted result identity.`);
  if (Object.prototype.hasOwnProperty.call(binding, "state_revision") &&
    ((typeof binding.state_revision !== "number" && binding.state_revision !== null) || binding.state_revision !== stateRevision)) {
    fail(`Pinned ${context} result ${result.result_id} state revision no longer matches the persisted result.`);
  }
  if (typeof binding.producer_node_id === "string" && binding.producer_node_id !== producerNodeId) fail(`Pinned ${context} result ${result.result_id} producer node no longer matches.`);
  if (typeof binding.producer_task_id === "string" && binding.producer_task_id !== producerTaskId) fail(`Pinned ${context} result ${result.result_id} producer task no longer matches.`);
  if (typeof binding.result_digest === "string" && binding.result_digest !== digest) fail(`Pinned ${context} result ${result.result_id} digest no longer matches the persisted producer payload.`);
  return { producer_node_id: producerNodeId, producer_task_id: producerTaskId, result_digest: digest, state_revision: stateRevision };
}

/** Stable JSON makes content references valid across restarts and primary-store reads. */
export function canonicalDependencyJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalDependencyJson(item)).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonicalDependencyJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

export function dependencyResultFieldDigest(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalDependencyJson(value), "utf8").digest("hex")}`;
}

export function dependencyResultContentDigest(summary: unknown, typedOutput: unknown): string {
  return dependencyResultFieldDigest({ summary, typed_output: typedOutput });
}

const STABLE_PAGE_ENCODED_BYTES = 16 * 1024;

function stableEncodedPages(value: string): Array<{ content: string; offset: number; encodedBytes: number }> {
  const pages: Array<{ content: string; offset: number; encodedBytes: number }> = [];
  let content = "";
  let offset = 0;
  let encodedBytes = 2; // JSON string quotes
  for (const character of value) {
    const characterEncodedBytes = Buffer.byteLength(JSON.stringify(character), "utf8") - 2;
    if (content && encodedBytes + characterEncodedBytes > STABLE_PAGE_ENCODED_BYTES) {
      pages.push({ content, offset, encodedBytes });
      offset += Buffer.byteLength(content, "utf8");
      content = "";
      encodedBytes = 2;
    }
    content += character;
    encodedBytes += characterEncodedBytes;
  }
  if (content || !pages.length) pages.push({ content, offset, encodedBytes });
  return pages;
}

export function dependencyResultFieldPage(value: unknown, page: number, _pageBytes?: number): {
  content: string;
  page: number;
  page_count: number;
  original_bytes: number;
  offset_bytes: number;
  next_offset_bytes: number | null;
  encoded_bytes: number;
  page_bytes: number;
  page_protocol_version: 2;
} | null {
  const normalizedPage = Math.floor(page);
  if (!Number.isInteger(normalizedPage) || normalizedPage < 1) return null;
  const serialized = canonicalDependencyJson(value);
  const pages = stableEncodedPages(serialized);
  const current = pages[normalizedPage - 1];
  if (!current) return null;
  return {
    content: current.content,
    page: normalizedPage,
    page_count: pages.length,
    original_bytes: Buffer.byteLength(serialized, "utf8"),
    offset_bytes: current.offset,
    next_offset_bytes: pages[normalizedPage]?.offset ?? null,
    encoded_bytes: current.encodedBytes,
    page_bytes: STABLE_PAGE_ENCODED_BYTES,
    page_protocol_version: 2,
  };
}
