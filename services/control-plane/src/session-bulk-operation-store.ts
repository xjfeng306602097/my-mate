import { createHash } from "node:crypto";
import path from "node:path";
import { SESSION_BULK_OPERATIONS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { nowIso } from "./utils.js";

export interface SessionBulkArchiveResult {
  session_id: string;
  status: "archived" | "failed";
  title?: string;
  archived_at?: string | null;
  archived_by?: string | null;
  updated_at?: string;
  code?: string;
  message?: string;
}

export interface SessionBulkArchiveOperation {
  schema_version: 1;
  workspace_id: string;
  idempotency_key: string;
  request_digest: string;
  session_ids: string[];
  status: "running" | "completed";
  results: SessionBulkArchiveResult[];
  response: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

function keyDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function operationPath(workspaceId: string, idempotencyKey: string): string {
  return path.join(
    SESSION_BULK_OPERATIONS_DIR,
    encodeURIComponent(workspaceId),
    `${keyDigest(idempotencyKey)}.json`,
  );
}

export function sessionBulkArchiveRequestDigest(sessionIds: string[]): string {
  return createHash("sha256").update(JSON.stringify([...sessionIds].sort())).digest("hex");
}

export function getSessionBulkArchiveOperation(
  workspaceId: string,
  idempotencyKey: string,
): SessionBulkArchiveOperation | null {
  const storage = getJsonStorageBackend();
  const target = operationPath(workspaceId, idempotencyKey);
  return storage.exists(target) ? storage.readJson<SessionBulkArchiveOperation>(target) : null;
}

export function beginSessionBulkArchiveOperation(input: {
  workspaceId: string;
  idempotencyKey: string;
  sessionIds: string[];
}): SessionBulkArchiveOperation {
  const timestamp = nowIso();
  const operation: SessionBulkArchiveOperation = {
    schema_version: 1,
    workspace_id: input.workspaceId,
    idempotency_key: input.idempotencyKey,
    request_digest: sessionBulkArchiveRequestDigest(input.sessionIds),
    session_ids: [...input.sessionIds],
    status: "running",
    results: [],
    response: null,
    created_at: timestamp,
    updated_at: timestamp,
    completed_at: null,
  };
  getJsonStorageBackend().writeJson(operationPath(input.workspaceId, input.idempotencyKey), operation);
  return operation;
}

export function saveSessionBulkArchiveProgress(
  operation: SessionBulkArchiveOperation,
  result: SessionBulkArchiveResult,
): SessionBulkArchiveOperation {
  const results = operation.results.filter((item) => item.session_id !== result.session_id);
  const next = { ...operation, results: [...results, result], updated_at: nowIso() };
  getJsonStorageBackend().writeJson(operationPath(operation.workspace_id, operation.idempotency_key), next);
  return next;
}

export function completeSessionBulkArchiveOperation(
  operation: SessionBulkArchiveOperation,
  response: Record<string, unknown>,
): SessionBulkArchiveOperation {
  const timestamp = nowIso();
  const next: SessionBulkArchiveOperation = {
    ...operation,
    status: "completed",
    response,
    updated_at: timestamp,
    completed_at: timestamp,
  };
  getJsonStorageBackend().writeJson(operationPath(operation.workspace_id, operation.idempotency_key), next);
  return next;
}
