import { createHash } from "node:crypto";
import path from "node:path";
import { CONVERSATION_EVENTS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import {
  claimPrimaryConversationRequestReceipt,
  completePrimaryConversationRequestReceipt,
  readPrimaryConversationRequestReceipt,
  updatePrimaryConversationRequestReceiptCheckpoint,
} from "./relational/conversation/primary-store.js";
import { nowIso } from "./utils.js";

export type ConversationRequestReceiptStatus = "accepted" | "terminal";

export interface ConversationRequestReceipt {
  schema_version: 1;
  workspace_id: string;
  session_id: string;
  request_id: string;
  request_digest: string;
  status: ConversationRequestReceiptStatus;
  lease_id: string | null;
  checkpoint_id: string | null;
  terminal_type: string | null;
  terminal_payload: Record<string, unknown> | null;
  terminal_sequence: number | null;
  accepted_at: string;
  updated_at: string;
  terminal_at: string | null;
}

export class ConversationRequestReceiptReadError extends Error {
  readonly code = "conversation_request_receipt_unavailable";
}

function receiptPath(sessionId: string, requestId: string): string {
  const digest = createHash("sha256").update(requestId).digest("hex");
  return path.join(CONVERSATION_EVENTS_DIR, encodeURIComponent(sessionId), "_request-receipts", `${digest}.json`);
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function isReceipt(value: unknown): value is ConversationRequestReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Partial<ConversationRequestReceipt>;
  return receipt.schema_version === 1 &&
    typeof receipt.workspace_id === "string" && !!receipt.workspace_id &&
    typeof receipt.session_id === "string" && !!receipt.session_id &&
    typeof receipt.request_id === "string" && !!receipt.request_id &&
    isDigest(receipt.request_digest) &&
    (receipt.status === "accepted" || receipt.status === "terminal") &&
    (receipt.lease_id === null || typeof receipt.lease_id === "string") &&
    (receipt.checkpoint_id === null || typeof receipt.checkpoint_id === "string") &&
    (receipt.terminal_type === null || typeof receipt.terminal_type === "string") &&
    (receipt.terminal_payload === null || (typeof receipt.terminal_payload === "object" && !Array.isArray(receipt.terminal_payload))) &&
    (receipt.terminal_sequence === null || (typeof receipt.terminal_sequence === "number" && Number.isInteger(receipt.terminal_sequence) && receipt.terminal_sequence > 0)) &&
    typeof receipt.accepted_at === "string" && typeof receipt.updated_at === "string" &&
    (receipt.terminal_at === null || typeof receipt.terminal_at === "string");
}

function readFallback(workspaceId: string, sessionId: string, requestId: string): ConversationRequestReceipt | null {
  const storage = getJsonStorageBackend();
  const file = receiptPath(sessionId, requestId);
  if (!storage.exists(file)) return null;
  try {
    const receipt = storage.readJson<unknown>(file);
    if (isReceipt(receipt) && receipt.workspace_id === workspaceId && receipt.session_id === sessionId && receipt.request_id === requestId) return receipt;
    throw new ConversationRequestReceiptReadError("Persisted request receipt is invalid; do not replay this request automatically.");
  } catch (error) {
    if (error instanceof ConversationRequestReceiptReadError) throw error;
    throw new ConversationRequestReceiptReadError("Persisted request receipt cannot be read; do not replay this request automatically.");
  }
}

export function updateConversationRequestReceiptCheckpoint(input: {
  receipt: ConversationRequestReceipt;
  leaseId: string;
  checkpointId: string | null;
}): ConversationRequestReceipt {
  const next = { ...input.receipt, checkpoint_id: input.checkpointId, updated_at: nowIso() };
  const relational = updatePrimaryConversationRequestReceiptCheckpoint(next, input.leaseId);
  if (relational !== undefined) return relational;
  const current = readFallback(next.workspace_id, next.session_id, next.request_id);
  if (!current || current.lease_id !== input.leaseId || current.status !== "accepted") {
    throw new Error("Conversation request receipt checkpoint update was fenced.");
  }
  writeFallback(next);
  return next;
}

function writeFallback(receipt: ConversationRequestReceipt): void {
  getJsonStorageBackend().writeJson(receiptPath(receipt.session_id, receipt.request_id), receipt);
}

export function readConversationRequestReceipt(input: {
  workspaceId: string;
  sessionId: string;
  requestId: string;
}): ConversationRequestReceipt | null {
  const relational = readPrimaryConversationRequestReceipt(input.sessionId, input.requestId);
  if (relational !== undefined) {
    return relational?.workspace_id === input.workspaceId ? relational : null;
  }
  return readFallback(input.workspaceId, input.sessionId, input.requestId);
}

/** Returns the durable winner when an idempotency key is already claimed. */
export function claimConversationRequestReceipt(input: {
  workspaceId: string;
  sessionId: string;
  requestId: string;
  requestDigest: string;
  leaseId: string;
}): { receipt: ConversationRequestReceipt; claimed: boolean } {
  const candidate: ConversationRequestReceipt = {
    schema_version: 1,
    workspace_id: input.workspaceId,
    session_id: input.sessionId,
    request_id: input.requestId,
    request_digest: input.requestDigest,
    status: "accepted",
    lease_id: input.leaseId,
    checkpoint_id: null,
    terminal_type: null,
    terminal_payload: null,
    terminal_sequence: null,
    accepted_at: nowIso(),
    updated_at: nowIso(),
    terminal_at: null,
  };
  const relational = claimPrimaryConversationRequestReceipt(candidate);
  if (relational !== undefined) return relational;
  const existing = readFallback(input.workspaceId, input.sessionId, input.requestId);
  if (existing) return { receipt: existing, claimed: false };
  // A lease is acquired before this call, so only its fenced owner can claim
  // the fallback sidecar. The relational primary path also enforces this key.
  writeFallback(candidate);
  return { receipt: candidate, claimed: true };
}

export function completeConversationRequestReceipt(input: {
  receipt: ConversationRequestReceipt;
  leaseId: string;
  checkpointId: string | null;
  terminalType: string;
  terminalPayload: Record<string, unknown>;
  terminalSequence?: number | null;
}): ConversationRequestReceipt {
  const terminal: ConversationRequestReceipt = {
    ...input.receipt,
    status: "terminal",
    lease_id: input.leaseId,
    checkpoint_id: input.checkpointId,
    terminal_type: input.terminalType,
    terminal_payload: structuredClone(input.terminalPayload),
    terminal_sequence: input.terminalSequence || null,
    updated_at: nowIso(),
    terminal_at: nowIso(),
  };
  const relational = completePrimaryConversationRequestReceipt(terminal, input.leaseId);
  if (relational !== undefined) return relational;
  const current = readFallback(terminal.workspace_id, terminal.session_id, terminal.request_id);
  if (current && current.lease_id !== input.leaseId) return current;
  writeFallback(terminal);
  return terminal;
}
