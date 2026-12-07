import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { workspaceCommandArguments } from "@my-mate/shared-types/harness-contract";
import {
  CONVERSATION_CODING_WORKSPACES_DIR,
  EXECUTION_ALLOW_UNRESTRICTED_EGRESS,
  EXECUTION_UNRESTRICTED_EGRESS_REASON,
  RUNTIME_DOCKER_BIN,
  RUNTIME_WORKER_IMAGE,
} from "./config.js";
import { prepareExecutionNetwork } from "./execution-network.js";
import { buildExecutionPermissionContract, dockerExecutionSecurityArgs } from "./execution-permission-contract.js";
import {
  finalizeSandboxWorkspace,
  getRuntimeWorkspaceChangeSet,
  inspectSandboxWorkspace,
  prepareSandboxWorkspace,
  readSandboxBaselineFile,
  prepareSandboxWorkspaceAsync,
  refreshSandboxChangeSet,
  type RuntimeWorkspaceChangeSet,
} from "./runtime/workspace-change-set.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { resolveRipgrepPath } from "./workspace-search-rg.js";
import { normalizeSearchArgs, runWorkspaceGlob, runWorkspaceSearch, SearchArgumentError } from "./workspace-search.js";
import { unifiedDiff } from "./workspace-unified-diff.js";
import { buildPatchOperations, PatchError } from "./workspace-patch.js";
import { parseCommandDiagnostics } from "./workspace-diagnostics.js";
import type { SessionRecord, WorkspaceBindingRecord } from "./types.js";
import { ensureDir, nowIso, writeJsonAtomic } from "./utils.js";
import { readPrimaryConversationCodingTransaction, writePrimaryConversationCodingTransaction } from "./relational/conversation/primary-store.js";
import { getActiveSessionWorkspaceBinding } from "./workspace-binding-store.js";
import {
  normalizeWorkspacePathScope,
  isSensitiveWorkspacePath,
  isWorkspaceConfigurationTemplate,
  matchesWorkspaceGlob,
  workspacePathAllowed,
  workspacePathCanTraverse,
  type WorkspacePathScope,
} from "./workspace-scope-policy.js";
import { resolveForWrite, writeFileGuarded } from "./workspace-path-guard.js";
import { isDockerUnavailableError, runDockerContainer, type DockerExec } from "./docker-container-lifecycle.js";
import { boundedExecutionOutput, captureDockerOutput } from "./execution-output.js";
import type { ProcessOutput } from "@my-mate/execution-runtime/process-output";
import { dockerSandboxCommand } from "./execution-native-sandbox.js";

const execFileAsync = promisify(execFile);
const MAX_BATCH_OPERATIONS = 200;
const MAX_WRITE_BYTES = 4 * 1024 * 1024;
const MAX_BATCH_WRITE_BYTES = 16 * 1024 * 1024;
const MAX_SEARCH_FILES = 2_000;
const MAX_SEARCH_DIRECTORIES = 1_000;
const MAX_SEARCH_RESULTS = 200;
const MAX_COMMAND_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_INLINE_COMMAND_OUTPUT_BYTES = 8 * 1024;
const MAX_OPERATION_LEDGER_ENTRIES = 50;
const MAX_IDEMPOTENCY_INDEX_ENTRIES = 200;
const MAX_PATH_CLAIMS = 5_000;
const DEFAULT_SEARCH_IGNORED_DIRECTORIES = new Set([
  ".git",
  ".next",
  ".tmp",
  ".turbo",
  ".venv",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "release",
  "test-control-plane",
  "tmp",
  "vendor",
  "venv",
]);
const transactionInitializations = new Map<string, Promise<ConversationCodingTransaction>>();
const activeOperationKeys = new Set<string>();

export type CodingTransactionStatus = "active" | "awaiting_review" | "closed";

export interface CodingOperationLedgerEntry {
  idempotency_key: string;
  kind: "file_batch" | "command";
  status: "running" | "unknown" | "succeeded" | "failed";
  summary: string;
  result: Record<string, unknown>;
  created_at: string;
}

export interface CodingOperationLedgerOverflow {
  total: number;
  running: number;
  unknown: number;
  succeeded: number;
  failed: number;
  file_batch: number;
  command: number;
  last_evicted_at: string | null;
}

export interface ConversationCodingTransaction {
  schema_version: 1;
  transaction_id: string;
  workspace_id: string;
  session_id: string;
  workspace_binding_id: string;
  source_root: string;
  sandbox_root: string;
  status: CodingTransactionStatus;
  operation_ledger: CodingOperationLedgerEntry[];
  operation_ledger_overflow: CodingOperationLedgerOverflow;
  idempotency_index: Record<string, CodingOperationLedgerEntry>;
  path_claims: Record<string, {
    owner_key: string;
    owner_session_id: string;
    agent_task_id: string | null;
    last_sha256: string | null;
    updated_at: string;
  }>;
  change_set_id: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export type WorkspaceOperation =
  | { kind: "write"; path: string; content: string; expected_sha256?: string | null }
  | { kind: "replace"; path: string; old_text: string; new_text: string; replace_all?: boolean; expected_sha256?: string | null }
  | { kind: "delete"; path: string; expected_sha256?: string | null }
  | { kind: "move"; path: string; destination: string; expected_sha256?: string | null }
  | { kind: "mkdir"; path: string };

export class ConversationCodingError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export function conversationWorkspaceSessionId(session: SessionRecord): string {
  const owner = session.metadata?.coding_workspace_owner_session_id;
  return typeof owner === "string" && owner.trim() ? owner.trim() : session.session_id;
}

function sessionRoot(sessionId: string): string {
  return path.join(CONVERSATION_CODING_WORKSPACES_DIR, encodeURIComponent(sessionId));
}

function transactionPath(sessionId: string): string {
  return path.join(sessionRoot(sessionId), "current.json");
}

function emptyLedgerOverflow(): CodingOperationLedgerOverflow {
  return { total: 0, running: 0, unknown: 0, succeeded: 0, failed: 0, file_batch: 0, command: 0, last_evicted_at: null };
}

function outputArtifactPath(transaction: ConversationCodingTransaction, suffix: "stdout" | "stderr"): { absolute: string; relative: string } {
  const relative = path.join(transaction.transaction_id, "operation-output", `${randomUUID()}.${suffix}.txt`);
  return { absolute: path.join(sessionRoot(transaction.session_id), relative), relative: relative.split(path.sep).join("/") };
}

function compactLedgerResult(
  transaction: ConversationCodingTransaction,
  result: Record<string, unknown>,
): Record<string, unknown> {
  const compact = { ...result };
  for (const field of ["stdout", "stderr"] as const) {
    const value = typeof compact[field] === "string" ? compact[field] : "";
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes <= MAX_INLINE_COMMAND_OUTPUT_BYTES) continue;
    const artifact = outputArtifactPath(transaction, field);
    fs.mkdirSync(path.dirname(artifact.absolute), { recursive: true });
    fs.writeFileSync(artifact.absolute, value, "utf8");
    compact[field] = Buffer.from(value, "utf8").subarray(-MAX_INLINE_COMMAND_OUTPUT_BYTES).toString("utf8");
    compact[`${field}_excerpt`] = compact[field];
    compact[`${field}_ref`] = {
      relative_path: artifact.relative,
      bytes,
      sha256: createHash("sha256").update(value).digest("hex"),
    };
  }
  return compact;
}

function hydrateLedgerResult(transaction: ConversationCodingTransaction, result: Record<string, unknown>): Record<string, unknown> {
  const hydrated = { ...result };
  for (const field of ["stdout", "stderr"] as const) {
    const reference = hydrated[`${field}_ref`];
    const relative = reference && typeof reference === "object"
      ? String((reference as Record<string, unknown>).relative_path || "")
      : "";
    if (!relative) continue;
    if ((reference as Record<string, unknown>).store === "process-output-v1") continue;
    const absolute = path.resolve(sessionRoot(transaction.session_id), ...relative.split("/"));
    const relation = path.relative(sessionRoot(transaction.session_id), absolute);
    if (!relation.startsWith("..") && !path.isAbsolute(relation) && fs.existsSync(absolute)) {
      hydrated[field] = fs.readFileSync(absolute, "utf8");
    }
  }
  return hydrated;
}

function appendLedgerEntry(
  transaction: ConversationCodingTransaction,
  entry: CodingOperationLedgerEntry,
): void {
  const persisted = { ...entry, result: compactLedgerResult(transaction, entry.result) };
  transaction.operation_ledger = transaction.operation_ledger.filter((item) => item.idempotency_key !== entry.idempotency_key);
  transaction.operation_ledger.push(persisted);
  delete transaction.idempotency_index[entry.idempotency_key];
  transaction.idempotency_index[entry.idempotency_key] = persisted;
  while (transaction.operation_ledger.length > MAX_OPERATION_LEDGER_ENTRIES) {
    const evicted = transaction.operation_ledger.shift()!;
    transaction.operation_ledger_overflow.total += 1;
    transaction.operation_ledger_overflow[evicted.status] += 1;
    transaction.operation_ledger_overflow[evicted.kind] += 1;
    transaction.operation_ledger_overflow.last_evicted_at = evicted.created_at;
  }
  const indexed = Object.entries(transaction.idempotency_index);
  if (indexed.length > MAX_IDEMPOTENCY_INDEX_ENTRIES) {
    indexed
      .sort((left, right) => left[1].created_at.localeCompare(right[1].created_at))
      .slice(0, indexed.length - MAX_IDEMPOTENCY_INDEX_ENTRIES)
      .forEach(([key]) => { delete transaction.idempotency_index[key]; });
  }
}

function successfulIdempotentResult(
  transaction: ConversationCodingTransaction,
  key: string,
): Record<string, unknown> | null {
  const prior = transaction.idempotency_index[key];
  if (prior?.status === "unknown") {
    throw new ConversationCodingError(
      "workspace_operation_unknown",
      `The prior workspace operation for idempotency_key ${key} has an unknown outcome after process recovery; reconcile it before retrying.`,
    );
  }
  if (prior?.status === "running" && !activeOperationKeys.has(`${transaction.transaction_id}:${key}`)) {
    prior.status = "unknown";
    prior.summary = "Operation outcome became unknown after process recovery.";
    transaction.updated_at = nowIso();
    saveTransaction(transaction);
    throw new ConversationCodingError(
      "workspace_operation_unknown",
      `The prior workspace operation for idempotency_key ${key} has an unknown outcome after process recovery; reconcile it before retrying.`,
    );
  }
  if (prior?.status === "running") {
    throw new ConversationCodingError(
      "workspace_operation_in_progress",
      `The workspace operation for idempotency_key ${key} is already running; wait for it to finish.`,
    );
  }
  return prior?.status === "succeeded"
    ? { ...hydrateLedgerResult(transaction, prior.result), idempotent_replay: true }
    : null;
}

function saveTransaction(transaction: ConversationCodingTransaction): ConversationCodingTransaction {
  const primary = readPrimaryConversationCodingTransaction(transaction.session_id);
  if (primary !== undefined && !writePrimaryConversationCodingTransaction(transaction)) throw new Error("CONVERSATION_RELATIONAL_PRIMARY_WRITE_FAILED");
  ensureDir(sessionRoot(transaction.session_id));
  writeJsonAtomic(transactionPath(transaction.session_id), transaction);
  return transaction;
}

function readTransaction(sessionId: string): ConversationCodingTransaction | null {
  const primary = readPrimaryConversationCodingTransaction(sessionId);
  if (primary) {
    const operationLedger = Array.isArray(primary.operation_ledger) ? primary.operation_ledger.map((entry) => entry.status === "running" && !activeOperationKeys.has(`${primary.transaction_id}:${entry.idempotency_key}`)
      ? { ...entry, status: "unknown" as const, summary: "Operation outcome became unknown after process recovery." }
      : entry) : [];
    return {
      ...primary,
      schema_version: 1,
      operation_ledger: operationLedger,
      idempotency_index: Object.fromEntries(operationLedger.map((entry) => [entry.idempotency_key, entry])),
      operation_ledger_overflow: { ...emptyLedgerOverflow(), ...(primary.operation_ledger_overflow || {}) },
    };
  }
  const file = transactionPath(sessionId);
  const storage = getJsonStorageBackend();
  if (!storage.exists(file)) return null;
  const transaction = storage.readJson<ConversationCodingTransaction>(file);
  const rawOperationLedger = Array.isArray(transaction.operation_ledger) ? transaction.operation_ledger : [];
  const operationLedger = rawOperationLedger.map((entry) => entry.status === "running" && !activeOperationKeys.has(`${transaction.transaction_id}:${entry.idempotency_key}`)
    ? { ...entry, status: "unknown" as const, summary: "Operation outcome became unknown after process recovery." }
    : entry);
  const idempotencyIndex = {
    ...(transaction.idempotency_index && typeof transaction.idempotency_index === "object" ? transaction.idempotency_index : {}),
    ...Object.fromEntries(operationLedger.map((entry) => [entry.idempotency_key, entry])),
  };
  const normalized = {
    ...transaction,
    operation_ledger: operationLedger.slice(-MAX_OPERATION_LEDGER_ENTRIES),
    operation_ledger_overflow: transaction.operation_ledger_overflow && typeof transaction.operation_ledger_overflow === "object"
      ? { ...emptyLedgerOverflow(), ...transaction.operation_ledger_overflow }
      : emptyLedgerOverflow(),
    idempotency_index: Object.fromEntries(
      Object.entries(idempotencyIndex).slice(-MAX_IDEMPOTENCY_INDEX_ENTRIES),
    ),
    path_claims: transaction.path_claims && typeof transaction.path_claims === "object"
      ? transaction.path_claims
      : {},
  };
  return normalized;
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function relativePath(value: unknown): string {
  if (typeof value !== "string") throw new ConversationCodingError("invalid_arguments", "A relative Workspace path is required.");
  const normalized = value.trim().replaceAll("\\", "/");
  if (!normalized || normalized === "." || path.posix.isAbsolute(normalized) || /^[A-Za-z]:/u.test(normalized)) {
    throw new ConversationCodingError("workspace_path_invalid", "Workspace paths must be non-root relative paths.");
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new ConversationCodingError("workspace_path_invalid", "Workspace path traversal is not allowed.");
  }
  if (isSensitiveWorkspacePath(normalized)) {
    throw new ConversationCodingError("workspace_path_sensitive", `Sensitive Workspace path ${normalized} is not available to Conversation Agent.`);
  }
  return segments.join("/");
}

function targetPath(root: string, value: unknown): { relative: string; absolute: string } {
  const relative = relativePath(value);
  try {
    return { relative, absolute: resolveForWrite(root, relative) };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      throw new ConversationCodingError(String((error as { code?: unknown }).code || "workspace_path_invalid"), error instanceof Error ? error.message : "Workspace path is not safe.");
    }
    throw error;
  }
}

function activeWritableBinding(session: SessionRecord): WorkspaceBindingRecord {
  const binding = getActiveSessionWorkspaceBinding(conversationWorkspaceSessionId(session));
  if (!binding || binding.status !== "active") {
    throw new ConversationCodingError("workspace_not_bound", "This Session has no active Desktop-authorized Workspace.");
  }
  if (binding.access !== "sandbox-write") {
    throw new ConversationCodingError("workspace_write_not_authorized", "The active Workspace is not authorized for sandboxed writes.");
  }
  return binding;
}

function synchronizeTransaction(transaction: ConversationCodingTransaction): ConversationCodingTransaction {
  if (transaction.status !== "awaiting_review" || !transaction.change_set_id) return transaction;
  const changeSet = getRuntimeWorkspaceChangeSet(transaction.change_set_id);
  if (changeSet && ["applied", "rejected", "apply_failed"].includes(changeSet.status)) {
    transaction.status = "closed";
    transaction.closed_at = changeSet.resolved_at || nowIso();
    transaction.updated_at = nowIso();
    return saveTransaction(transaction);
  }
  return transaction;
}

export function getConversationCodingTransaction(sessionId: string): ConversationCodingTransaction | null {
  const transaction = readTransaction(sessionId);
  return transaction ? synchronizeTransaction(transaction) : null;
}

function currentTransaction(transaction: ConversationCodingTransaction): ConversationCodingTransaction {
  const current = readTransaction(transaction.session_id);
  if (!current || current.transaction_id !== transaction.transaction_id || current.sandbox_root !== transaction.sandbox_root) {
    throw new ConversationCodingError("workspace_transaction_changed", "The Workspace transaction changed while this operation was in progress; reconcile its recorded effects before retrying.");
  }
  return current;
}

/** Resolve a recovered Workspace side effect after an operator confirms its outcome. */
export function reconcileConversationWorkspaceOperation(input: {
  sessionId: string;
  idempotencyKey: string;
  outcome: "succeeded" | "failed";
  response?: Record<string, unknown>;
}): ConversationCodingTransaction {
  const transaction = getConversationCodingTransaction(input.sessionId);
  const key = input.idempotencyKey.trim();
  const entry = transaction?.idempotency_index[key];
  if (!transaction || !entry) {
    throw new ConversationCodingError("workspace_operation_not_found", "Workspace operation was not found.");
  }
  if (entry.status !== "unknown") {
    throw new ConversationCodingError("workspace_operation_not_unknown", "Workspace operation is not awaiting reconciliation.");
  }
  entry.status = input.outcome === "succeeded" ? "succeeded" : "failed";
  entry.summary = input.outcome === "succeeded"
    ? "Operation outcome confirmed by operator."
    : "Operation outcome confirmed failed by operator.";
  entry.result = {
    ...entry.result,
    reconciliation: {
      outcome: input.outcome,
      response: input.response || {},
      reconciled_at: nowIso(),
    },
  };
  transaction.idempotency_index[key] = entry;
  const indexed = transaction.operation_ledger.findIndex((item) => item.idempotency_key === key);
  if (indexed >= 0) transaction.operation_ledger[indexed] = entry;
  transaction.updated_at = nowIso();
  saveTransaction(transaction);
  return transaction;
}

function reusableTransaction(
  current: ConversationCodingTransaction | null,
  binding: WorkspaceBindingRecord,
): ConversationCodingTransaction | null {
  if (current?.status === "active") {
    if (current.workspace_binding_id !== binding.binding_id || current.source_root !== binding.root_path) {
      throw new ConversationCodingError("workspace_binding_changed", "The Workspace authorization changed during this coding transaction.");
    }
    return current;
  }
  if (current?.status === "awaiting_review") {
    const reopened = reopenForNextReply(current, binding);
    if (reopened) return reopened;
    throw new ConversationCodingError("workspace_review_pending", "Apply or reject the pending Workspace Change Set before starting another write transaction.");
  }
  return null;
}

/**
 * A reply may keep working in the sandbox while the previous reply's Change
 * Set still waits for review: the Task's edits accumulate in one sandbox and
 * one Change Set, which the user applies once, when they are ready
 * (docs/146 U-24). Apply and reject wait until this reply ends and the Change
 * Set is refreshed. A changed Workspace authorization, a missing sandbox or a
 * Change Set that is not open keeps the old rule: resolve it first.
 */
function reopenForNextReply(
  current: ConversationCodingTransaction,
  binding: WorkspaceBindingRecord,
): ConversationCodingTransaction | null {
  if (current.workspace_binding_id !== binding.binding_id || current.source_root !== binding.root_path) return null;
  const changeSet = current.change_set_id ? getRuntimeWorkspaceChangeSet(current.change_set_id) : null;
  if (!changeSet || !["pending", "apply_failed"].includes(changeSet.status) || !fs.existsSync(current.sandbox_root)) return null;
  // Finished operations belong to earlier replies; a new reply may reuse an
  // idempotency key for new content. Unresolved outcomes stay until reconciled.
  current.idempotency_index = Object.fromEntries(Object.entries(current.idempotency_index)
    .filter(([, entry]) => entry.status === "running" || entry.status === "unknown"));
  current.status = "active";
  current.updated_at = nowIso();
  return saveTransaction(current);
}

/** True while a reply is adding to this Change Set; apply and reject wait for it to end. */
export function conversationChangeSetUpdating(changeSet: Pick<RuntimeWorkspaceChangeSet, "change_set_id" | "origin" | "session_id"> | null): boolean {
  if (!changeSet || changeSet.origin !== "conversation" || !changeSet.session_id) return false;
  const transaction = readTransaction(changeSet.session_id);
  return transaction?.status === "active" && transaction.change_set_id === changeSet.change_set_id;
}

function newCodingTransaction(input: {
  session: SessionRecord;
  ownerSessionId: string;
  binding: WorkspaceBindingRecord;
  transactionId: string;
  sandboxRoot: string;
}): ConversationCodingTransaction {
  const timestamp = nowIso();
  return {
    schema_version: 1,
    transaction_id: input.transactionId,
    workspace_id: input.session.workspace_id || "default",
    session_id: input.ownerSessionId,
    workspace_binding_id: input.binding.binding_id,
    source_root: input.binding.root_path,
    sandbox_root: input.sandboxRoot,
    status: "active",
    operation_ledger: [],
    operation_ledger_overflow: emptyLedgerOverflow(),
    idempotency_index: {},
    path_claims: {},
    change_set_id: null,
    created_at: timestamp,
    updated_at: timestamp,
    closed_at: null,
  };
}

function workspaceSnapshotError(error: unknown): ConversationCodingError {
  const message = error instanceof Error && /^Workspace (?:file|exceeds)/u.test(error.message)
    ? error.message
    : "Workspace sandbox initialization failed.";
  return new ConversationCodingError("workspace_snapshot_failed", message);
}

export function ensureConversationCodingTransaction(session: SessionRecord): ConversationCodingTransaction {
  const ownerSessionId = conversationWorkspaceSessionId(session);
  if (transactionInitializations.has(ownerSessionId)) {
    throw new ConversationCodingError("workspace_snapshot_in_progress", "The Workspace sandbox is still initializing; retry this operation shortly.");
  }
  const binding = activeWritableBinding(session);
  const current = reusableTransaction(getConversationCodingTransaction(ownerSessionId), binding);
  if (current) return current;
  const transactionId = `codingtx_${randomUUID()}`;
  const sandboxRoot = path.join(sessionRoot(ownerSessionId), transactionId, "workspace");
  try {
    prepareSandboxWorkspace({ sourceRoot: binding.root_path, sandboxRoot });
  } catch (error) {
    fs.rmSync(path.dirname(sandboxRoot), { recursive: true, force: true });
    throw workspaceSnapshotError(error);
  }
  return saveTransaction(newCodingTransaction({ session, ownerSessionId, binding, transactionId, sandboxRoot }));
}

export async function ensureConversationCodingTransactionAsync(session: SessionRecord): Promise<ConversationCodingTransaction> {
  const ownerSessionId = conversationWorkspaceSessionId(session);
  const pending = transactionInitializations.get(ownerSessionId);
  if (pending) return pending;
  const initialization = (async () => {
    const binding = activeWritableBinding(session);
    const current = reusableTransaction(getConversationCodingTransaction(ownerSessionId), binding);
    if (current) return current;
    const transactionId = `codingtx_${randomUUID()}`;
    const sandboxRoot = path.join(sessionRoot(ownerSessionId), transactionId, "workspace");
    try {
      await prepareSandboxWorkspaceAsync({ sourceRoot: binding.root_path, sandboxRoot });
      const latestBinding = activeWritableBinding(session);
      if (latestBinding.binding_id !== binding.binding_id || latestBinding.root_path !== binding.root_path) {
        throw new ConversationCodingError("workspace_binding_changed", "The Workspace authorization changed during sandbox initialization.");
      }
      return saveTransaction(newCodingTransaction({ session, ownerSessionId, binding, transactionId, sandboxRoot }));
    } catch (error) {
      fs.rmSync(path.dirname(sandboxRoot), { recursive: true, force: true });
      if (error instanceof ConversationCodingError) throw error;
      throw workspaceSnapshotError(error);
    }
  })();
  transactionInitializations.set(ownerSessionId, initialization);
  try {
    return await initialization;
  } finally {
    if (transactionInitializations.get(ownerSessionId) === initialization) transactionInitializations.delete(ownerSessionId);
  }
}

export function conversationWorkspaceRoot(sessionId: string, binding: WorkspaceBindingRecord): string {
  const transaction = getConversationCodingTransaction(sessionId);
  if (transaction && ["active", "awaiting_review"].includes(transaction.status) && fs.existsSync(transaction.sandbox_root)) {
    return transaction.sandbox_root;
  }
  return binding.root_path;
}

function nearestLineHint(content: string, oldText: string): string {
  const probe = oldText.split(/\r?\n/u).map((line) => line.trim()).find((line) => line.length >= 4);
  if (!probe) return "";
  const lines = content.split(/\r?\n/u);
  const index = lines.findIndex((line) => line.trim() === probe) >= 0
    ? lines.findIndex((line) => line.trim() === probe)
    : lines.findIndex((line) => line.includes(probe));
  return index >= 0
    ? ` The first non-empty old_text line appears near line ${index + 1} with different surrounding text or indentation; re-read that range with workspace_read_text start_line and copy it exactly.`
    : " Re-read the file with workspace_read_text and copy old_text exactly.";
}

/**
 * Literal replacement. Uses split/join (never String.replace with a string
 * pattern), so `$&`, `$1` and `$$` in new_text are written verbatim. When the
 * file uses CRLF and old_text uses LF, both sides adopt the file's line
 * endings instead of failing the edit.
 */
export function applyTextReplacement(
  content: string,
  operation: { path: string; old_text: string; new_text: string; replace_all?: boolean },
): string {
  let oldText = operation.old_text;
  let newText = operation.new_text;
  let matches = content.split(oldText).length - 1;
  if (matches === 0 && content.includes("\r\n") && oldText.includes("\n") && !oldText.includes("\r\n")) {
    const crlfOld = oldText.replace(/\n/gu, "\r\n");
    const crlfMatches = content.split(crlfOld).length - 1;
    if (crlfMatches > 0) {
      oldText = crlfOld;
      newText = newText.replace(/\r?\n/gu, "\r\n");
      matches = crlfMatches;
    }
  }
  if (matches === 0) {
    throw new ConversationCodingError("workspace_replace_not_found", `old_text was not found in ${operation.path}.${nearestLineHint(content, oldText)}`);
  }
  if (!operation.replace_all && matches !== 1) {
    throw new ConversationCodingError("workspace_replace_ambiguous", `old_text occurs ${matches} times in ${operation.path}; use replace_all or include more surrounding lines.`);
  }
  if (operation.replace_all) return content.split(oldText).join(newText);
  const at = content.indexOf(oldText);
  return content.slice(0, at) + newText + content.slice(at + oldText.length);
}

function expectedHash(target: string, expected: string | null | undefined): void {
  if (!expected) return;
  const actual = fs.existsSync(target) && fs.statSync(target).isFile() ? sha256File(target) : null;
  if (actual !== expected) throw new ConversationCodingError("workspace_content_conflict", `Expected SHA-256 does not match ${path.basename(target)}.`);
}

function validateOperations(root: string, operations: WorkspaceOperation[]): Array<WorkspaceOperation & { absolute: string; destinationAbsolute?: string }> {
  if (!Array.isArray(operations) || !operations.length || operations.length > MAX_BATCH_OPERATIONS) {
    throw new ConversationCodingError("invalid_arguments", `A batch must contain 1-${MAX_BATCH_OPERATIONS} operations.`);
  }
  let writeBytes = 0;
  return operations.map((operation) => {
    if (!operation || typeof operation !== "object") throw new ConversationCodingError("invalid_arguments", "Each operation must be an object.");
    const target = targetPath(root, operation.path);
    if (operation.kind === "write") {
      if (typeof operation.content !== "string") throw new ConversationCodingError("invalid_arguments", "write requires UTF-8 text content.");
      const bytes = Buffer.byteLength(operation.content, "utf8");
      if (bytes > MAX_WRITE_BYTES) throw new ConversationCodingError("workspace_write_too_large", `One write is limited to ${MAX_WRITE_BYTES} bytes.`);
      writeBytes += bytes;
    } else if (operation.kind === "replace") {
      if (typeof operation.old_text !== "string" || !operation.old_text || typeof operation.new_text !== "string") {
        throw new ConversationCodingError("invalid_arguments", "replace requires non-empty old_text and string new_text.");
      }
      writeBytes += Buffer.byteLength(operation.new_text, "utf8");
    } else if (operation.kind === "move") {
      const destination = targetPath(root, operation.destination);
      return { ...operation, path: target.relative, absolute: target.absolute, destination: destination.relative, destinationAbsolute: destination.absolute };
    } else if (operation.kind !== "delete" && operation.kind !== "mkdir") {
      throw new ConversationCodingError("invalid_arguments", "Unsupported Workspace operation kind.");
    }
    if (writeBytes > MAX_BATCH_WRITE_BYTES) throw new ConversationCodingError("workspace_batch_too_large", `One batch is limited to ${MAX_BATCH_WRITE_BYTES} bytes of new text.`);
    return { ...operation, path: target.relative, absolute: target.absolute };
  });
}

type WorkspaceApplyInput = {
  session: SessionRecord;
  idempotencyKey: string;
  operations: WorkspaceOperation[];
  workspaceScopes?: WorkspacePathScope[];
};

function validateWorkspaceApplyRequest(input: WorkspaceApplyInput): {
  key: string;
  operations: WorkspaceOperation[];
} {
  const key = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  if (!key || key.length > 160) {
    throw new ConversationCodingError("invalid_arguments", "A bounded idempotency_key is required.");
  }

  // Resolve against an inert root to validate and normalize every path before
  // the potentially expensive Workspace snapshot is created.
  const validationRoot = path.parse(path.resolve(".")).root;
  const validated = validateOperations(validationRoot, input.operations);
  const operations = validated.map(({ absolute: _absolute, destinationAbsolute: _destinationAbsolute, ...operation }) =>
    operation as WorkspaceOperation);
  const scopes = input.workspaceScopes || [normalizeWorkspacePathScope(null, { read: true, write: true })];
  for (const operation of operations) {
    if (operation.kind === "mkdir") {
      // A Worker authorized to write within a directory (e.g. write_globs "outputs/r16/**")
      // must be able to create that directory itself. The strict glob does not match the
      // directory path, so fall back to the traversal check (a prefix of an allowed glob).
      if (!workspacePathAllowed(operation.path, "write", scopes) && !workspacePathCanTraverse(operation.path, scopes, "write")) {
        throw new ConversationCodingError("workspace_scope_denied", `Agent Workspace write access is not allowed for ${operation.path}.`);
      }
    } else {
      assertWorkspaceWriteAllowed(operation.path, scopes);
    }
    if (operation.kind === "move") assertWorkspaceWriteAllowed(operation.destination, scopes);
  }
  return { key, operations };
}

function assertWorkspaceWriteAllowed(relativePath: string, scopes: WorkspacePathScope[]): void {
  if (workspacePathAllowed(relativePath, "write", scopes)) return;
  const template = isWorkspaceConfigurationTemplate(path.posix.basename(relativePath));
  const deniedBy = scopes.flatMap((scope) => scope.deny_globs || []).filter((glob) => matchesWorkspaceGlob(relativePath, glob));
  throw new ConversationCodingError("workspace_scope_denied", `Agent Workspace write access is not allowed for ${relativePath}.${template
    ? ` This configuration template is excluded by the frozen path policy${deniedBy.length ? ` (${[...new Set(deniedBy)].join(", ")})` : ""}. Do not retry unchanged. Use an allowed non-secret env.example if the filename is optional, or request an explicit scope change; template support does not override a frozen deny.` : ""}`);
}

function rollback(undo: Array<() => void>): void {
  for (const action of [...undo].reverse()) {
    try { action(); } catch { /* Preserve the original operation failure. */ }
  }
}

function applyConversationWorkspaceOperationsInTransaction(
  input: Pick<WorkspaceApplyInput, "session">,
  transaction: ConversationCodingTransaction,
  key: string,
  requestedOperations: WorkspaceOperation[],
): Record<string, unknown> {
  const prior = successfulIdempotentResult(transaction, key);
  if (prior) return prior;
  const operations = validateOperations(transaction.sandbox_root, requestedOperations);
  const actorTaskId = typeof input.session.metadata?.agent_task_id === "string"
    ? input.session.metadata.agent_task_id
    : null;
  const actorKey = actorTaskId || `session:${input.session.session_id}`;
  const claimedPaths = operations.flatMap((operation) => operation.kind === "move"
    ? [operation.path, operation.destination]
    : operation.kind === "mkdir"
      ? []
      : [operation.path]);
  const newClaimCount = new Set(claimedPaths.filter((claimedPath) => !transaction.path_claims[claimedPath])).size;
  if (Object.keys(transaction.path_claims).length + newClaimCount > MAX_PATH_CLAIMS) {
    throw new ConversationCodingError("workspace_path_claim_limit", `One coding transaction is limited to ${MAX_PATH_CLAIMS} claimed paths.`);
  }
  for (const claimedPath of claimedPaths) {
    const claim = transaction.path_claims[claimedPath];
    if (!claim || claim.owner_key === actorKey) continue;
    const operation = operations.find((item) => item.path === claimedPath || (item.kind === "move" && item.destination === claimedPath));
    const suppliedHash = operation && "expected_sha256" in operation && typeof operation.expected_sha256 === "string"
      ? operation.expected_sha256
      : null;
    if (!suppliedHash) {
      throw new ConversationCodingError(
        "workspace_path_claim_conflict",
        `${claimedPath} was changed by another Agent. Read the current file and retry with expected_sha256 to take ownership explicitly.`,
      );
    }
  }
  const operationToken = `${transaction.transaction_id}:${key}`;
  appendLedgerEntry(transaction, {
    idempotency_key: key,
    kind: "file_batch",
    status: "running",
    summary: `${operations.length} Workspace operations started.`,
    result: { ok: false, transaction_id: transaction.transaction_id, operation_intent: true },
    created_at: nowIso(),
  });
  transaction.updated_at = nowIso();
  saveTransaction(transaction);
  activeOperationKeys.add(operationToken);
  const claimsBefore = structuredClone(transaction.path_claims);
  const undo: Array<() => void> = [];
  const cleanup: Array<() => void> = [];
  const results: Array<Record<string, unknown>> = [];
  try {
    for (const operation of operations) {
      if ("expected_sha256" in operation) expectedHash(operation.absolute, operation.expected_sha256);
      if (operation.kind === "mkdir") {
        const existed = fs.existsSync(operation.absolute);
        if (existed && !fs.statSync(operation.absolute).isDirectory()) throw new ConversationCodingError("workspace_path_conflict", `${operation.path} is not a directory.`);
        fs.mkdirSync(operation.absolute, { recursive: true });
        if (!existed) undo.push(() => fs.rmSync(operation.absolute, { recursive: true, force: true }));
      } else if (operation.kind === "write" || operation.kind === "replace") {
        const existed = fs.existsSync(operation.absolute);
        if (existed && !fs.statSync(operation.absolute).isFile()) throw new ConversationCodingError("workspace_path_conflict", `${operation.path} is not a file.`);
        const before = existed ? fs.readFileSync(operation.absolute) : null;
        let content = operation.kind === "write" ? operation.content : before?.toString("utf8") || "";
        if (operation.kind === "replace") content = applyTextReplacement(content, operation);
        writeFileGuarded(transaction.sandbox_root, operation.path, content);
        undo.push(() => before ? fs.writeFileSync(operation.absolute, before) : fs.rmSync(operation.absolute, { force: true }));
      } else if (operation.kind === "delete") {
        if (!fs.existsSync(operation.absolute)) throw new ConversationCodingError("workspace_path_missing", `${operation.path} does not exist.`);
        const backup = path.join(path.dirname(transaction.sandbox_root), `undo-${randomUUID()}`);
        fs.renameSync(operation.absolute, backup);
        undo.push(() => { fs.mkdirSync(path.dirname(operation.absolute), { recursive: true }); fs.renameSync(backup, operation.absolute); });
        cleanup.push(() => fs.rmSync(backup, { recursive: true, force: true }));
      } else if (operation.kind === "move") {
        if (!fs.existsSync(operation.absolute)) throw new ConversationCodingError("workspace_path_missing", `${operation.path} does not exist.`);
        if (!operation.destinationAbsolute) throw new ConversationCodingError("invalid_arguments", "move requires destination.");
        if (fs.existsSync(operation.destinationAbsolute)) throw new ConversationCodingError("workspace_path_conflict", `${operation.destination} already exists.`);
        fs.mkdirSync(path.dirname(operation.destinationAbsolute), { recursive: true });
        fs.renameSync(operation.absolute, operation.destinationAbsolute);
        undo.push(() => { fs.mkdirSync(path.dirname(operation.absolute), { recursive: true }); fs.renameSync(operation.destinationAbsolute!, operation.absolute); });
      }
      results.push({ kind: operation.kind, path: operation.path, destination: operation.kind === "move" ? operation.destination : undefined, ok: true });
      const claimTargets = operation.kind === "move" ? [operation.path, operation.destination] : operation.kind === "mkdir" ? [] : [operation.path];
      for (const claimPath of claimTargets) {
        const claimAbsolute = targetPath(transaction.sandbox_root, claimPath).absolute;
        transaction.path_claims[claimPath] = {
          owner_key: actorKey,
          owner_session_id: input.session.session_id,
          agent_task_id: actorTaskId,
          last_sha256: fs.existsSync(claimAbsolute) && fs.statSync(claimAbsolute).isFile() ? sha256File(claimAbsolute) : null,
          updated_at: nowIso(),
        };
      }
    }
    for (const action of cleanup) action();
    const result = { ok: true, transaction_id: transaction.transaction_id, operations: results, idempotent_replay: false };
    appendLedgerEntry(transaction, { idempotency_key: key, kind: "file_batch", status: "succeeded", summary: `${results.length} Workspace operations completed.`, result, created_at: nowIso() });
    transaction.updated_at = nowIso();
    saveTransaction(transaction);
    activeOperationKeys.delete(operationToken);
    return result;
  } catch (error) {
    rollback(undo);
    transaction.path_claims = claimsBefore;
    const message = error instanceof Error ? error.message : "Workspace operation batch failed.";
    const result = { ok: false, transaction_id: transaction.transaction_id, operations: results, error: message };
    appendLedgerEntry(transaction, { idempotency_key: key, kind: "file_batch", status: "failed", summary: message, result, created_at: nowIso() });
    transaction.updated_at = nowIso();
    saveTransaction(transaction);
    activeOperationKeys.delete(operationToken);
    throw error;
  }
}

export function applyConversationWorkspaceOperations(input: WorkspaceApplyInput): Record<string, unknown> {
  const request = validateWorkspaceApplyRequest(input);
  const transaction = ensureConversationCodingTransaction(input.session);
  return applyConversationWorkspaceOperationsInTransaction(input, transaction, request.key, request.operations);
}

export async function applyConversationWorkspaceOperationsAsync(input: WorkspaceApplyInput): Promise<Record<string, unknown>> {
  const request = validateWorkspaceApplyRequest(input);
  const transaction = await ensureConversationCodingTransactionAsync(input.session);
  return applyConversationWorkspaceOperationsInTransaction(input, currentTransaction(transaction), request.key, request.operations);
}

/**
 * Parse a unified diff or Codex apply_patch envelope into the same atomic
 * operation batch used by workspace_apply_operations (sandbox overlay, scope
 * checks, expected_sha256, path claims). Any hunk mismatch fails the whole patch.
 */
export async function applyConversationWorkspacePatchAsync(input: Omit<WorkspaceApplyInput, "operations"> & { patch: string; maxOffset?: number }): Promise<Record<string, unknown>> {
  const transaction = currentTransaction(await ensureConversationCodingTransactionAsync(input.session));
  let built: { operations: WorkspaceOperation[]; files: string[] };
  try {
    built = buildPatchOperations(input.patch, (relative) => {
      const target = targetPath(transaction.sandbox_root, relative).absolute;
      if (!fs.existsSync(target)) return null;
      if (!fs.statSync(target).isFile()) throw new PatchError("patch_target_not_file", `${relative} is not a file.`);
      const buffer = fs.readFileSync(target);
      if (buffer.includes(0)) throw new PatchError("patch_target_binary", `${relative} is not UTF-8 text.`);
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    }, { maxOffset: input.maxOffset });
  } catch (error) {
    if (error instanceof PatchError) throw new ConversationCodingError(error.code, error.message);
    throw error;
  }
  const request = validateWorkspaceApplyRequest({ ...input, operations: built.operations });
  const result = applyConversationWorkspaceOperationsInTransaction(input, currentTransaction(transaction), request.key, request.operations);
  return { ...result, patched_files: built.files };
}

export async function searchConversationWorkspace(input: {
  session: SessionRecord;
  query: string;
  args?: Record<string, unknown>;
  path?: string;
  maxResults?: number;
  workspaceScopes?: WorkspacePathScope[];
  limits?: { maxFiles?: number; maxDirectories?: number };
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<Record<string, unknown>> {
  // Independent wall-clock deadline so an un-ignored large tree cannot keep the
  // search running indefinitely. The traversal caps (maxFiles/maxDirectories)
  // already bound normal searches; this is a backstop for pathological trees.
  const deadline = Date.now() + (typeof input.timeoutMs === "number" && input.timeoutMs > 0 ? input.timeoutMs : 60_000);
  const assertSearchActive = (): void => {
    if (Date.now() > deadline) {
      throw new ConversationCodingError(
        "conversation_workspace_timed_out",
        "Workspace search exceeded its time budget.",
      );
    }
    if (!input.signal?.aborted) return;
    if (input.signal.reason instanceof Error) throw input.signal.reason;
    throw new ConversationCodingError(
      "conversation_workspace_interrupted",
      "Workspace search was interrupted.",
    );
  };
  const ownerSessionId = conversationWorkspaceSessionId(input.session);
  const binding = getActiveSessionWorkspaceBinding(ownerSessionId);
  if (!binding) throw new ConversationCodingError("workspace_not_bound", "This Session has no active Workspace.");
  const root = conversationWorkspaceRoot(ownerSessionId, binding);
  const scopes = input.workspaceScopes || [normalizeWorkspacePathScope(null, { read: true, write: true })];
  const requestedPath = input.path && input.path !== "." ? relativePath(input.path) : ".";
  if (requestedPath !== "." && !workspacePathCanTraverse(requestedPath, scopes)) {
    throw new ConversationCodingError("workspace_scope_denied", `Agent Workspace read access is not allowed for ${requestedPath}.`);
  }
  const start = requestedPath !== "." ? targetPath(root, requestedPath).absolute : root;
  if (!(await fs.promises.stat(start)).isDirectory()) {
    throw new ConversationCodingError("invalid_arguments", "Workspace search path must be a directory; use workspace_read_text to inspect a single file.");
  }
  const searchArgs = normalizeSearchArgs({ ...(input.args || {}), query: input.query, ...(input.maxResults ? { max_results: input.maxResults } : {}) });
  const explicitlySearchingIgnoredDirectory = requestedPath !== "." && requestedPath
    .split("/")
    .some((segment) => DEFAULT_SEARCH_IGNORED_DIRECTORIES.has(segment.toLowerCase()));
  // The root is the sandbox overlay when a transaction is active, so pending edits are visible
  // exactly as in workspace_read_text.
  try {
    return await runWorkspaceSearch({
      args: searchArgs,
      // rg results are filtered through the same canTraverse/canRead scope policy as the walk.
      rgPath: resolveRipgrepPath(),
      walk: {
        root, startAbsolute: start, includeIgnored: explicitlySearchingIgnoredDirectory, tick: assertSearchActive,
        canTraverse: (relative) => workspacePathCanTraverse(relative, scopes),
        canRead: (relative) => workspacePathAllowed(relative, "read", scopes),
        maxFiles: Math.min(MAX_SEARCH_FILES * 5, Math.max(1, input.limits?.maxFiles || MAX_SEARCH_FILES * 5)),
        maxDirectories: Math.min(MAX_SEARCH_DIRECTORIES * 5, Math.max(1, input.limits?.maxDirectories || MAX_SEARCH_DIRECTORIES * 5)),
      },
    });
  } catch (error) {
    if (error instanceof SearchArgumentError) throw new ConversationCodingError("invalid_arguments", error.message);
    throw error;
  }
}

export async function globConversationWorkspace(input: {
  session: SessionRecord; patterns: string[]; path?: string; limit?: number; workspaceScopes?: WorkspacePathScope[]; signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const ownerSessionId = conversationWorkspaceSessionId(input.session);
  const binding = getActiveSessionWorkspaceBinding(ownerSessionId);
  if (!binding) throw new ConversationCodingError("workspace_not_bound", "This Session has no active Workspace.");
  const root = conversationWorkspaceRoot(ownerSessionId, binding);
  const scopes = input.workspaceScopes || [normalizeWorkspacePathScope(null, { read: true, write: true })];
  const requestedPath = input.path && input.path !== "." ? relativePath(input.path) : ".";
  if (requestedPath !== "." && !workspacePathCanTraverse(requestedPath, scopes)) {
    throw new ConversationCodingError("workspace_scope_denied", `Agent Workspace read access is not allowed for ${requestedPath}.`);
  }
  const start = requestedPath !== "." ? targetPath(root, requestedPath).absolute : root;
  const patterns = input.patterns.filter((pattern) => pattern.trim());
  if (!patterns.length) throw new ConversationCodingError("invalid_arguments", "At least one glob pattern is required.");
  const deadline = Date.now() + 60_000;
  return runWorkspaceGlob({
    patterns, limit: input.limit,
    walk: {
      root, startAbsolute: start, includeIgnored: false, maxFiles: MAX_SEARCH_FILES * 5, maxDirectories: MAX_SEARCH_DIRECTORIES * 5,
      canTraverse: (relative) => workspacePathCanTraverse(relative, scopes),
      canRead: (relative) => workspacePathAllowed(relative, "read", scopes),
      tick: () => {
        if (Date.now() > deadline) throw new ConversationCodingError("conversation_workspace_timed_out", "Workspace glob exceeded its time budget.");
        if (input.signal?.aborted) throw new ConversationCodingError("conversation_workspace_interrupted", "Workspace glob was interrupted.");
      },
    },
  });
}

export function conversationWorkspaceStatus(session: SessionRecord, workspaceScopes?: WorkspacePathScope[]): Record<string, unknown> {
  const transaction = getConversationCodingTransaction(conversationWorkspaceSessionId(session));
  if (!transaction) return { ok: true, transaction: null, changes: [], operation_ledger: [] };
  const preview = fs.existsSync(transaction.sandbox_root) ? inspectSandboxWorkspace(transaction.sandbox_root) : null;
  const changeSet = transaction.change_set_id ? getRuntimeWorkspaceChangeSet(transaction.change_set_id) : null;
  const scopes = workspaceScopes || [normalizeWorkspacePathScope(null, { read: true, write: true })];
  const changes = preview?.changes
    .filter((change) => workspacePathAllowed(change.relative_path, "read", scopes) || workspacePathAllowed(change.relative_path, "write", scopes))
    .map((change) => ({ path: change.relative_path, kind: change.kind, before_sha256: change.before_sha256, after_sha256: change.after_sha256 })) || [];
  return {
    ok: true,
    transaction: {
      transaction_id: transaction.transaction_id,
      status: transaction.status,
      change_set_id: transaction.change_set_id,
      change_set_status: changeSet?.status || null,
    },
    changes,
    operation_ledger: workspaceScopes ? [] : transaction.operation_ledger,
  };
}

const MAX_DIFF_RESPONSE_CHARS = 96 * 1024;

function sandboxText(file: string): string | null {
  if (!fs.existsSync(file)) return "";
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_WRITE_BYTES) return null;
  const buffer = fs.readFileSync(file);
  if (buffer.includes(0)) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buffer); } catch { return null; }
}

/**
 * Unified diff of the coding transaction against the baseline captured when
 * the sandbox was prepared. Lets the model review its own edits before it
 * claims completion without re-reading whole files.
 */
export function conversationWorkspaceDiff(
  session: SessionRecord,
  args: Record<string, unknown>,
  workspaceScopes?: WorkspacePathScope[],
): Record<string, unknown> {
  const transaction = getConversationCodingTransaction(conversationWorkspaceSessionId(session));
  if (!transaction || !fs.existsSync(transaction.sandbox_root)) return { ok: true, transaction: null, files: [], truncated: false };
  const scopes = workspaceScopes || [normalizeWorkspacePathScope(null, { read: true, write: true })];
  const onlyPath = typeof args.path === "string" && args.path.trim() && args.path.trim() !== "."
    ? args.path.trim().replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "")
    : null;
  const contextLines = typeof args.context_lines === "number" ? args.context_lines : 3;
  const preview = inspectSandboxWorkspace(transaction.sandbox_root);
  const changes = (preview?.changes || [])
    .filter((change) => workspacePathAllowed(change.relative_path, "read", scopes))
    .filter((change) => !onlyPath || change.relative_path === onlyPath || change.relative_path.startsWith(`${onlyPath}/`));
  let budget = MAX_DIFF_RESPONSE_CHARS;
  let truncated = false;
  const files = changes.map((change) => {
    const base = { path: change.relative_path, kind: change.kind, before_sha256: change.before_sha256, after_sha256: change.after_sha256 };
    const before = change.kind === "added" ? "" : readSandboxBaselineFile(transaction.sandbox_root, change.relative_path)?.text_content;
    const after = change.kind === "deleted" ? "" : sandboxText(path.join(transaction.sandbox_root, ...change.relative_path.split("/")));
    if (typeof before !== "string" || typeof after !== "string") return { ...base, diff_status: "binary_or_too_large" };
    const diff = unifiedDiff(before, after, { path: change.relative_path, contextLines });
    if (budget <= 0 || diff.text.length > budget) {
      truncated = true;
      return { ...base, diff_status: "omitted_response_budget", added_lines: diff.added_lines, deleted_lines: diff.deleted_lines };
    }
    budget -= diff.text.length;
    return { ...base, diff_status: diff.hunks ? "available" : "mode_only", added_lines: diff.added_lines, deleted_lines: diff.deleted_lines, unified_diff: diff.text };
  });
  return {
    ok: true,
    transaction: { transaction_id: transaction.transaction_id, status: transaction.status },
    files,
    truncated,
    ...(truncated ? { hint: "Some diffs exceeded the response budget. Call workspace_diff again with path set to one file." } : {}),
  };
}

function readableSandbox(session: SessionRecord): ConversationCodingTransaction | null {
  const owner = conversationWorkspaceSessionId(session);
  const transaction = getConversationCodingTransaction(owner);
  const binding = getActiveSessionWorkspaceBinding(owner);
  const review = transaction?.status === "awaiting_review" && transaction.change_set_id
    ? getRuntimeWorkspaceChangeSet(transaction.change_set_id) : null;
  const readable = transaction?.status === "active" || (review?.status === "pending"
    && review.node_run_id === transaction?.transaction_id && review.session_id === owner
    && review.workspace_binding_id === transaction?.workspace_binding_id && review.source_root === transaction?.source_root);
  return transaction && readable && transaction.workspace_id === session.workspace_id
    && binding?.status === "active" && binding.binding_id === transaction.workspace_binding_id
    && binding.root_path === transaction.source_root ? transaction : null;
}

export function conversationSandboxFiles(session: SessionRecord, scopes: WorkspacePathScope[] = []): Array<{ relative_path: string; size_bytes: number; updated_at: string; transaction_id: string }> {
  const transaction = readableSandbox(session);
  if (!transaction) return [];
  const paths = new Set(Object.keys(transaction.path_claims));
  for (const entry of transaction.operation_ledger) {
    if (entry.status !== "succeeded" || !Array.isArray(entry.result?.changed_paths)) continue;
    for (const value of entry.result.changed_paths) if (typeof value === "string") paths.add(value);
  }
  return [...paths].sort().flatMap((relative) => {
    try {
      if (!workspacePathAllowed(relative, "read", scopes)) return [];
      const file = targetPath(transaction.sandbox_root, relative);
      const stat = fs.lstatSync(file.absolute);
      if (!stat.isFile() || stat.isSymbolicLink()) return [];
      return [{ relative_path: file.relative, size_bytes: stat.size, updated_at: transaction.updated_at, transaction_id: transaction.transaction_id }];
    } catch { return []; }
  });
}

export function readConversationSandboxFile(session: SessionRecord, relative: string, transactionId: string, scopes: WorkspacePathScope[] = []): { content: Buffer; sha256: string } {
  const transaction = readableSandbox(session);
  if (!transaction || transaction.transaction_id !== transactionId) {
    throw new ConversationCodingError("workspace_transaction_changed", "The authorized sandbox snapshot is no longer available. Refresh the file list.");
  }
  const file = targetPath(transaction.sandbox_root, relative);
  if (!workspacePathAllowed(file.relative, "read", scopes)) throw new ConversationCodingError("workspace_scope_denied", "This generated file is outside the frozen read permissions.");
  const preview = inspectSandboxWorkspace(transaction.sandbox_root);
  const change = preview?.changes.find((item) => item.relative_path === file.relative);
  // A pending review is frozen to its persisted digest, even if the sandbox is tampered with.
  const expectedSha256 = transaction.status === "awaiting_review" && transaction.change_set_id
    ? getRuntimeWorkspaceChangeSet(transaction.change_set_id)?.changes.find(item => item.relative_path === file.relative)?.after_sha256
    : change?.after_sha256 || transaction.path_claims[file.relative]?.last_sha256;
  if (!expectedSha256 || preview?.blocked_reason) {
    throw new ConversationCodingError("workspace_file_unavailable", "This path is not a readable generated sandbox file.");
  }
  const stat = fs.lstatSync(file.absolute);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_WRITE_BYTES) {
    throw new ConversationCodingError("workspace_file_unavailable", "This file is not available for a bounded sandbox preview.");
  }
  const content = fs.readFileSync(file.absolute);
  if (content.length > MAX_WRITE_BYTES) throw new ConversationCodingError("workspace_file_unavailable", "This file is not available for a bounded sandbox preview.");
  const sha256 = createHash("sha256").update(content).digest("hex");
  if (sha256 !== expectedSha256) throw new ConversationCodingError("workspace_content_conflict", "The sandbox file changed during preview. Refresh and try again.");
  return { content, sha256 };
}

function dockerCommandError(message: string, detail: Record<string, unknown>): Error {
  return Object.assign(new Error(message), detail);
}

function scopeCanTraverse(relative: string, scopes: WorkspacePathScope[], includeWrite = true): boolean {
  return workspacePathCanTraverse(relative, scopes) || (includeWrite && workspacePathCanTraverse(relative, scopes.map((scope) => ({
    read_globs: scope.write_globs,
    write_globs: scope.write_globs,
    deny_globs: scope.deny_globs,
  }))));
}

function workspaceFileState(root: string): Map<string, string> {
  const state = new Map<string, string>();
  const queue = [root];
  while (queue.length) {
    const directory = queue.pop()!;
    if (!fs.existsSync(directory)) continue;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) queue.push(absolute);
      else if (entry.isFile()) state.set(path.relative(root, absolute).split(path.sep).join("/"), sha256File(absolute));
    }
  }
  return state;
}

export function prepareScopedCommandWorkspace(
  sourceRoot: string,
  scopes: WorkspacePathScope[],
  includeWrite = true,
): { root: string; before: Map<string, string> } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-scoped-workspace-"));
  const queue = [sourceRoot];
  while (queue.length) {
    const directory = queue.pop()!;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(sourceRoot, absolute).split(path.sep).join("/");
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (scopeCanTraverse(relative, scopes, includeWrite)) queue.push(absolute);
        continue;
      }
      // Write authority may expose a target path, but never the file's prior
      // contents unless the Agent also has explicit read authority.
      if (!entry.isFile() || !workspacePathAllowed(relative, "read", scopes)) continue;
      const destination = path.join(root, ...relative.split("/"));
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(absolute, destination);
    }
  }
  return { root, before: workspaceFileState(root) };
}

export function commandWorkspaceChanges(root: string, before: Map<string, string>): Array<{ path: string; kind: "write" | "delete" }> {
  const after = workspaceFileState(root);
  const changes: Array<{ path: string; kind: "write" | "delete" }> = [];
  for (const [relative, hash] of after) {
    if (before.get(relative) !== hash) changes.push({ path: relative, kind: "write" });
  }
  for (const relative of before.keys()) {
    if (!after.has(relative)) changes.push({ path: relative, kind: "delete" });
  }
  return changes;
}

export function mergeScopedCommandChanges(sourceRoot: string, targetRoot: string, changes: Array<{ path: string; kind: "write" | "delete" }>): void {
  for (const change of changes) {
    const source = path.join(sourceRoot, ...change.path.split("/"));
    const target = path.join(targetRoot, ...change.path.split("/"));
    const relative = path.relative(targetRoot, target);
    const segments = relative.split(path.sep);
    let cursor = targetRoot;
    for (const segment of segments) {
      cursor = path.join(cursor, segment);
      try {
        if (fs.lstatSync(cursor).isSymbolicLink()) {
          throw Object.assign(new Error(`Scoped Workspace change crosses a symbolic link: ${change.path}.`), { code: "workspace_scope_denied" });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (change.kind === "delete") fs.rmSync(target, { recursive: true, force: true });
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
  }
}

function isUnrestrictedCommandScope(scopes: WorkspacePathScope[]): boolean {
  return scopes.every((scope) => scope.read_globs?.includes("**/*") && scope.write_globs?.includes("**/*"));
}

function workspaceCommandFailureCode(error: unknown): string {
  const detail = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const code = String(detail.code || "");
  if (code === "workspace_runtime_interrupted") return code;
  if (code === "workspace_command_oom") return code;
  if (isDockerUnavailableError(error)) return "workspace_command_docker_unavailable";
  if (code === "ETIMEDOUT" || code === "workspace_command_timeout" || detail.killed === true) {
    return "workspace_command_timeout";
  }
  if (typeof detail.code === "number" && detail.code !== 0) return "workspace_command_exit_nonzero";
  return "workspace_command_execution_failed";
}

export async function runConversationWorkspaceCommand(input: {
  session: SessionRecord;
  idempotencyKey: string;
  command: string;
  args?: string[];
  cwd?: string;
  timeoutSeconds?: number;
  env?: Record<string, string>;
  network?: "none" | "public";
  signal?: AbortSignal;
  execDocker?: DockerExec;
  execDockerControl?: DockerExec;
  workspaceScopes?: WorkspacePathScope[];
}): Promise<Record<string, unknown>> {
  const key = input.idempotencyKey.trim();
  if (!key || key.length > 160) throw new ConversationCodingError("invalid_arguments", "A bounded idempotency_key is required.");
  if (!/^[A-Za-z0-9._+-]{1,80}$/u.test(input.command)) throw new ConversationCodingError("invalid_arguments", "command must be one executable name without shell syntax.");
  if (input.args?.some((value) => typeof value !== "string" || value.length > 8_000) || (input.args?.length || 0) > 200) {
    throw new ConversationCodingError("invalid_arguments", "Command arguments exceed the bounded schema.");
  }
  const scopes = input.workspaceScopes || [normalizeWorkspacePathScope(null, { read: true, write: true })];
  const relativeCwd = !input.cwd || input.cwd === "." ? "." : relativePath(input.cwd);
  if (relativeCwd !== "." && !workspacePathCanTraverse(relativeCwd, scopes)) {
    throw new ConversationCodingError("workspace_scope_denied", `Agent Workspace command access is not allowed for ${relativeCwd}.`);
  }
  const cwd = relativeCwd === "." ? "/workspace" : `/workspace/${relativeCwd}`;
  const timeoutSeconds = Math.min(900, Math.max(1, input.timeoutSeconds || 120));
  const environment = Object.entries(input.env || {});
  for (const [name, value] of environment) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(name) || value.length > 4_000) {
      throw new ConversationCodingError("invalid_arguments", "Command environment contains an invalid entry.");
    }
  }
  const transaction = currentTransaction(await ensureConversationCodingTransactionAsync(input.session));
  const prior = successfulIdempotentResult(transaction, key);
  if (prior) return prior;
  const dependencyCache = path.join(path.dirname(transaction.sandbox_root), "dependency-cache", "npm");
  fs.mkdirSync(dependencyCache, { recursive: true });
  const scopedWorkspace = isUnrestrictedCommandScope(scopes)
    ? null
    : prepareScopedCommandWorkspace(transaction.sandbox_root, scopes);
  const commandWorkspaceRoot = scopedWorkspace?.root || transaction.sandbox_root;
  const operationToken = `${transaction.transaction_id}:${key}`;
  appendLedgerEntry(transaction, {
    idempotency_key: key,
    kind: "command",
    status: "running",
    summary: `${input.command} started.`,
    result: { ok: false, transaction_id: transaction.transaction_id, command: input.command, operation_intent: true },
    created_at: nowIso(),
  });
  transaction.updated_at = nowIso();
  saveTransaction(transaction);
  activeOperationKeys.add(operationToken);
  const executeDocker = input.execDocker || input.execDockerControl || execFileAsync as DockerExec;
  const started = Date.now();
  let result: Record<string, unknown>;
  let contract: ReturnType<typeof buildExecutionPermissionContract> | null = null;
  try {
    const network = await prepareExecutionNetwork({ network: input.network === "public" ? "public" : "none", execute: executeDocker, signal: input.signal });
    let output: ProcessOutput;
    try {
      const launch = dockerSandboxCommand(input.command, workspaceCommandArguments(input.command, input.args));
      contract = buildExecutionPermissionContract({
        // The conversation authorization path has already admitted `public`.
        ...network.permission,
        production: process.env.NODE_ENV === "production",
        allowUnrestrictedEgress: EXECUTION_ALLOW_UNRESTRICTED_EGRESS,
        unrestrictedReason: EXECUTION_UNRESTRICTED_EGRESS_REASON,
        workspaceAccess: "scoped_write",
        nativeSandbox: launch.policy,
        temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=512m",
        cacheWritable: true,
        resources: { memory: "2g", cpus: "2", pids: "512" },
      });
      const dockerArgs = [
        "run", "--rm", "--label", "my-mate.runtime=conversation-command", ...dockerExecutionSecurityArgs(contract), ...network.dockerArgs, "--workdir", cwd,
        "--mount", `type=bind,source=${commandWorkspaceRoot},target=/workspace`,
        "--mount", `type=bind,source=${dependencyCache},target=/home/node/.npm`,
        "--env", "HOME=/home/node",
        "--env", "NODE_ENV=development",
      ];
      for (const [name, value] of environment) {
        dockerArgs.push("--env", `${name}=${value}`);
      }
      dockerArgs.push("--entrypoint", launch.entrypoint, RUNTIME_WORKER_IMAGE, ...launch.args);
      const dockerOptions = {
        timeout: timeoutSeconds * 1_000,
        windowsHide: true,
        maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
        env: { ...process.env },
        encoding: "utf8",
      };
      output = input.execDocker
        ? await executeDocker(RUNTIME_DOCKER_BIN, dockerArgs, dockerOptions)
        : await runDockerContainer({
            executable: RUNTIME_DOCKER_BIN,
            args: dockerArgs,
            options: dockerOptions,
            timeoutMs: timeoutSeconds * 1_000,
            namePrefix: "my-mate-command",
            execute: executeDocker,
            signal: input.signal,
            collectLogs: input.execDockerControl ? undefined : (name, options) => captureDockerOutput(input.session.session_id, name, options),
            classifyExit: (state, logs) => {
              const exitCode = Number.isFinite(state.ExitCode) ? Number(state.ExitCode) : 1;
              if (state.OOMKilled) {
                return dockerCommandError("The isolated Workspace command exceeded its container memory limit.", {
                  code: "workspace_command_oom", ...logs,
                });
              }
              if (exitCode === 137 || exitCode === 143) {
                return dockerCommandError("The isolated Workspace container was stopped before the command completed.", {
                  code: "workspace_runtime_interrupted", ...logs,
                });
              }
              return exitCode !== 0
                ? dockerCommandError(`The isolated Workspace command exited with code ${exitCode}.`, {
                    code: exitCode, ...logs, stderr: logs.stderr || state.Error || "",
                  })
                : null;
            },
          });
    } finally { await network.cleanup(); }
    const changes = scopedWorkspace ? commandWorkspaceChanges(scopedWorkspace.root, scopedWorkspace.before) : [];
    const deniedChanges = changes.filter((change) => !workspacePathAllowed(change.path, "write", scopes));
    if (deniedChanges.length) {
      throw Object.assign(new Error(`Sandbox command attempted changes outside the Agent write scope: ${deniedChanges.slice(0, 10).map((change) => change.path).join(", ")}`), {
        code: "workspace_scope_denied",
        denied_paths: deniedChanges.map((change) => change.path),
      });
    }
    if (scopedWorkspace) mergeScopedCommandChanges(scopedWorkspace.root, transaction.sandbox_root, changes);
    output = boundedExecutionOutput(input.session.session_id, output);
    result = { ok: true, transaction_id: transaction.transaction_id, command: input.command, exit_code: 0, ...output, ...parseCommandDiagnostics(output), duration_ms: Date.now() - started, network: input.network === "public" ? "public" : "disabled", effective_execution_contract: contract, changed_paths: changes.map((change) => change.path), idempotent_replay: false };
  } catch (error) {
    let failure = error;
    let output: ProcessOutput = { stdout: "", stderr: "" };
    const captured = error && typeof error === "object" ? error as Record<string, unknown> : {};
    try {
      output = boundedExecutionOutput(input.session.session_id, { stdout: String(captured.stdout || ""), stderr: String(captured.stderr || ""), ...(captured.stdout_ref ? { stdout_ref: captured.stdout_ref as ProcessOutput["stdout_ref"] } : {}), ...(captured.stderr_ref ? { stderr_ref: captured.stderr_ref as ProcessOutput["stderr_ref"] } : {}) });
    } catch (storageError) {
      // Output storage can fail too. Still finalize the receipt and release the
      // operation key; a disk failure must not strand this command as running.
      failure = storageError;
    }
    const detail = failure && typeof failure === "object" ? failure as Record<string, unknown> : {};
    const message = String(detail.message || "Sandbox command failed.");
    const errorCode = detail.code === "workspace_scope_denied" ? "workspace_scope_denied" : workspaceCommandFailureCode(failure);
    result = { ok: false, error_code: errorCode, transaction_id: transaction.transaction_id, command: input.command, exit_code: typeof detail.code === "number" ? detail.code : null, ...output, ...parseCommandDiagnostics(output), duration_ms: Date.now() - started, network: input.network === "public" ? "public" : "disabled", effective_execution_contract: contract, error: message, idempotent_replay: false };
  }
  try {
    if (scopedWorkspace) {
      try { fs.rmSync(scopedWorkspace.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
      catch { result.cleanup_warning = "The temporary scoped Workspace could not be removed; the command receipt is preserved."; }
    }
    const current = currentTransaction(transaction);
    appendLedgerEntry(current, { idempotency_key: key, kind: "command", status: result.ok === true ? "succeeded" : "failed",
      summary: result.ok === true ? `${input.command} completed successfully.` : String(result.error), result, created_at: nowIso() });
    current.updated_at = nowIso();
    saveTransaction(current);
    return result;
  } finally {
    activeOperationKeys.delete(operationToken);
  }
}

export function finalizeConversationCodingTransaction(
  session: SessionRecord,
  options: { carriedOnly?: boolean } = {},
): RuntimeWorkspaceChangeSet | null {
  if (session.metadata?.defer_workspace_finalization === true) return null;
  const ownerSessionId = conversationWorkspaceSessionId(session);
  const transaction = getConversationCodingTransaction(ownerSessionId);
  if (!transaction || transaction.status !== "active") return null;
  // A reply that kept working on an open Change Set refreshes that same
  // Change Set, even when the reply itself was interrupted, so the review
  // never shows content the sandbox no longer has (docs/146 U-24).
  const carried = transaction.change_set_id ? refreshSandboxChangeSet(transaction.change_set_id) : null;
  if (carried) {
    transaction.status = carried.status === "rejected" ? "closed" : "awaiting_review";
    transaction.closed_at = carried.status === "rejected" ? nowIso() : transaction.closed_at;
    transaction.updated_at = nowIso();
    saveTransaction(transaction);
    return carried.status === "rejected" ? null : carried;
  }
  if (options.carriedOnly) return null;
  const preview = inspectSandboxWorkspace(transaction.sandbox_root);
  if (!preview?.changes.length && !preview?.blocked_reason) return null;
  const changeSet = finalizeSandboxWorkspace({
    runId: `conversation:${ownerSessionId}`,
    nodeRunId: transaction.transaction_id,
    jobId: `conversation:${transaction.transaction_id}`,
    sandboxRoot: transaction.sandbox_root,
    origin: "conversation",
    sessionId: ownerSessionId,
    workspaceBindingId: transaction.workspace_binding_id,
  });
  if (!changeSet) return null;
  transaction.status = "awaiting_review";
  transaction.change_set_id = changeSet.change_set_id;
  transaction.updated_at = nowIso();
  saveTransaction(transaction);
  return changeSet;
}
