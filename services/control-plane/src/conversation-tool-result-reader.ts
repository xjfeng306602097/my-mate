import { getConversationAction } from "./conversation-action-store.js";
import { dependencyResultFieldDigest, dependencyResultFieldPage } from "./dependency-result-content.js";
import type { SessionRecord } from "./types.js";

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
  const actualDigest = dependencyResultFieldDigest(action.result);
  if (digest !== actualDigest) {
    throw new ConversationToolResultReadError("tool_result_digest_mismatch", "The tool result digest does not match the persisted content.");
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
