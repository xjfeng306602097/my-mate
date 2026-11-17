import { getConversationAction } from "./conversation-action-store.js";
import { dependencyResultFieldDigest, dependencyResultFieldPage } from "./dependency-result-content.js";
import type { ConversationActionRecord, SessionRecord } from "./types.js";
import { readOutputPage, type OutputReference } from "@my-mate/execution-runtime/process-output";
import { executionOutputDirectory } from "./execution-output.js";

export function resolvedToolResultPageFailureActionIds(actions: ConversationActionRecord[]): Set<string> {
  const resolved = new Set<string>();
  for (const failure of actions) {
    const digestMismatch = failure.error_code === "tool_result_digest_mismatch";
    if (failure.tool_name !== "tool_result_read" || failure.status !== "failed"
      || !digestMismatch && failure.error_code !== "tool_result_page_out_of_range"
      || typeof failure.arguments.action_id !== "string" || typeof failure.arguments.digest !== "string") continue;
    const source = digestMismatch ? actions.find(action => action.action_id === failure.arguments.action_id
      && action.session_id === failure.session_id && action.workspace_id === failure.workspace_id && action.result) : null;
    const outputRef = source?.result?.[`${failure.arguments.stream}_ref`] as OutputReference | undefined;
    const expectedDigest = !digestMismatch ? failure.arguments.digest : !source?.result ? null
      : failure.arguments.stream === undefined ? dependencyResultFieldDigest(source.result)
        : outputRef?.store === "process-output-v1" ? `sha256:${outputRef.sha256}` : null;
    if (!expectedDigest) continue;
    if (actions.some(candidate => candidate.session_id === failure.session_id && candidate.workspace_id === failure.workspace_id
      && candidate.tool_name === "tool_result_read"
      && candidate.status === "succeeded" && candidate.result?.ok === true
      && candidate.arguments.action_id === failure.arguments.action_id && candidate.arguments.digest === expectedDigest
      && (!digestMismatch || Number(candidate.arguments.page) === Number(failure.arguments.page))
      && (candidate.arguments.stream ?? null) === (failure.arguments.stream ?? null)
      && (candidate.result.stream ?? null) === (failure.arguments.stream ?? null)
      && candidate.result.action_id === failure.arguments.action_id && candidate.result.digest === expectedDigest
      && Number.isInteger(candidate.result.page) && Number(candidate.result.page) >= 1
      && Number(candidate.result.page) <= Number(candidate.result.page_count)
      && (candidate.created_at > failure.created_at || candidate.created_at === failure.created_at && candidate.action_id > failure.action_id))) {
      resolved.add(failure.action_id);
    }
  }
  return resolved;
}

export class ConversationToolResultReadError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
  }
}

const MAX_PAGE_BYTES = 16 * 1024;
const MAX_SERIALIZED_RESPONSE_BYTES = 20 * 1024;
// JSON can expand one UTF-8 byte into a six-byte escape. Keep one stable
// boundary for every requested page so callers cannot skip or overlap data.
const ACTION_ID_PATTERN = /^act_[0-9]{8}T[0-9]{6}[0-9]{3}Z_[0-9]{3}_[a-z0-9]{6}$/u;

function positiveInteger(value: unknown, field: string, maximum: number, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new ConversationToolResultReadError("tool_result_invalid_request", `${field} must be an integer from 1 to ${maximum}.`);
  }
  return parsed;
}

/** Read a persisted tool result only through the session-scoped Action that produced it. */
export function readConversationToolResultPage(input: {
  session: SessionRecord;
  actionId: unknown;
  digest: unknown;
  page: unknown;
  pageBytes?: unknown;
  stream?: unknown;
}): Record<string, unknown> {
  const actionId = typeof input.actionId === "string" ? input.actionId.trim() : "";
  const digest = typeof input.digest === "string" ? input.digest.trim() : "";
  if (!ACTION_ID_PATTERN.test(actionId) || !digest) {
    throw new ConversationToolResultReadError("tool_result_invalid_request", "action_id and digest are required.");
  }
  const action = getConversationAction(input.session.session_id, actionId);
  const workspaceId = input.session.workspace_id || "default";
  if (!action || action.session_id !== input.session.session_id || action.workspace_id !== workspaceId || !action.result || !["succeeded", "failed"].includes(action.status)) {
    throw new ConversationToolResultReadError("tool_result_not_authorized", "This tool result is not available in the current session.");
  }
  if (input.stream !== undefined) {
    if (input.stream !== "stdout" && input.stream !== "stderr") throw new ConversationToolResultReadError("tool_result_invalid_request", "stream must be stdout or stderr.");
    const reference = action.result[`${input.stream}_ref`] as OutputReference | undefined;
    if (!reference || reference.store !== "process-output-v1") throw new ConversationToolResultReadError("tool_result_not_authorized", "This Action has no stored output for the requested stream.");
    if (digest !== `sha256:${reference.sha256}`) throw new ConversationToolResultReadError("tool_result_digest_mismatch", "The stored output digest does not match this Action.");
    try {
      const slice = readOutputPage(executionOutputDirectory(input.session.session_id), reference, positiveInteger(input.page, "page", 100000));
      return { ok: true, action_id: actionId, tool_name: action.tool_name.slice(0, 128), stream: input.stream, digest, ...slice };
    } catch (error) {
      const detail = error as { code?: string; message?: string; page_count?: number };
      throw new ConversationToolResultReadError(detail.code === "process_output_page_out_of_range" ? "tool_result_page_out_of_range" : "tool_result_digest_mismatch",
        detail.message || "Stored output could not be verified.", detail.page_count ? { page_count: detail.page_count } : {});
    }
  }
  const actualDigest = dependencyResultFieldDigest(action.result);
  if (digest !== actualDigest) {
    throw new ConversationToolResultReadError("tool_result_digest_mismatch", "The tool result digest does not match the persisted content.", {
      action_id: actionId, digest: actualDigest, read_tool: "tool_result_read",
      recovery_hint: "Retry the same page using this session-authorized digest. No content was read by the failed request.",
    });
  }
  const page = positiveInteger(input.page, "page", 100000);
  // Kept as a validated legacy hint. Page identity is fixed by the digest and
  // protocol version, so changing a hint cannot skip or overlap source bytes.
  positiveInteger(input.pageBytes, "page_bytes", MAX_PAGE_BYTES, MAX_PAGE_BYTES);
  const slice = dependencyResultFieldPage(action.result, page);
  if (!slice) {
    const first = dependencyResultFieldPage(action.result, 1)!;
    throw new ConversationToolResultReadError(
      "tool_result_page_out_of_range",
      `The requested tool result page does not exist. Available pages: 1-${first.page_count}.`,
      {
        requested_page: page,
        page_count: first.page_count,
        valid_page_range: `1-${first.page_count}`,
        original_bytes: first.original_bytes,
        page_protocol_version: first.page_protocol_version,
      },
    );
  }
  const response = {
    ok: true,
    action_id: action.action_id,
    tool_name: action.tool_name.slice(0, 128),
    digest: actualDigest,
    encoding: "canonical-json",
    ...slice,
  };
  if (Buffer.byteLength(JSON.stringify(response), "utf8") > MAX_SERIALIZED_RESPONSE_BYTES) {
    throw new ConversationToolResultReadError("tool_result_page_too_large", "The requested result page cannot fit the output budget.");
  }
  return response;
}
