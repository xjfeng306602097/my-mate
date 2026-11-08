import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CONVERSATION_ACTIONS_DIR, CONVERSATION_CODING_WORKSPACES_DIR, CONVERSATION_EVENTS_DIR, CONVERSATION_TURN_LEASES_DIR, DATA_DIR, SESSION_ATTACHMENTS_DIR, SESSION_INTERVENTIONS_DIR, SESSION_MESSAGES_DIR, SESSIONS_DIR, TASK_CHECKPOINTS_DIR, TASK_WORKSPACES_DIR, WORKSPACE_SERVICES_DIR, overrideDataDir } from "../src/config.js";
import { getJsonStorageBackend, setJsonStorageBackend, createJsonStorageBackend } from "../src/storage-backend.js";
import { rollbackRelationalCutoverToJson, runRelationalCutover } from "../src/relational-cutover.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { applySchemaMigrations } from "../src/db/migration-runner.js";
import { applyAllDomainSchemaMigrations } from "../src/db/all-domain-schema-registrations.js";
import { createSession, getSession, listSessions, saveSession } from "../src/session-store.js";
import { createConversationAction, getConversationAction, listConversationActions } from "../src/conversation-action-store.js";
import { appendConversationEvent, listConversationEvents } from "../src/conversation-event-store.js";
import { acquireConversationTurnLease, getConversationTurnLease, releaseConversationTurnLease, requestConversationTurnCancellation, subscribeConversationTurnCancellation } from "../src/conversation-turn-lease-store.js";
import { claimConversationRequestReceipt, completeConversationRequestReceipt, readConversationRequestReceipt } from "../src/conversation-request-receipt-store.js";
import { isConversationRelationalPrimaryAdapterActive } from "../src/relational/conversation/primary-store.js";
import {
  createSessionMessage,
  findLatestSessionMessage,
  findLatestSessionMessagesByKey,
  listSessionMessagePage,
  listSessionMessages,
  listSessionUserMessageSources,
  listRecentSessionMessages,
  saveSessionMessage,
} from "../src/session-message-store.js";
import { createSessionAttachment, deleteSessionAttachment, listSessionAttachments } from "../src/session-attachment-store.js";
import { createSessionIntervention, listSessionInterventions } from "../src/session-intervention-store.js";
import { beginTaskCheckpoint, getTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { getTaskWorkspace, saveTaskWorkspace } from "../src/task-workspace-store.js";
import { beginSessionBulkArchiveOperation, getSessionBulkArchiveOperation } from "../src/session-bulk-operation-store.js";
import { createWorkspaceService, getWorkspaceService, listWorkspaceServices } from "../src/workspace-service-store.js";
import { getConversationCodingTransaction, type ConversationCodingTransaction } from "../src/conversation-coding-workspace.js";
import { writePrimaryConversationCodingTransaction } from "../src/relational/conversation/primary-store.js";

function restore(value: string | undefined, key: string): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

test("conversation relational-primary reads the relational source and keeps a JSON compatibility mirror", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-primary-"));
  const previousBackend = getJsonStorageBackend();
  const previousDataDir = DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root;
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));

    const session = createSession({ initial_message: "Move this conversation to relational primary", created_by: "test" });
    const first = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "first" }, created_at: "2026-08-18T01:00:00.000Z" });
    const second = createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "second", reasoning_content: "persisted" }, created_at: "2026-08-18T01:01:00.000Z" });

    const cutover = runRelationalCutover({
      databasePath,
      dataDir: root,
      domains: ["conversation"],
      targetPhase: "relational_primary",
      updatedBy: "conversation-primary-e2e",
      runtimeCapabilities: {
        conversation: {
          reader: true,
          writer: true,
          isActive: ({ database }) => isConversationRelationalPrimaryAdapterActive({ database }),
          evidence: "conversation relational primary store exercised by this E2E test",
        },
      },
    });
    assert.equal(cutover.domains[0]?.phase, "relational_primary");
    assert.equal(cutover.domains[0]?.parity.ok, true);

    // Delete only the compatibility projection. Every following read must come
    // from the relational tables; a JSON fallback would now return no data.
    const storage = getJsonStorageBackend();
    storage.removeJson(path.join(SESSIONS_DIR, `${session.session_id}.json`));
    storage.removeJson(path.join(SESSION_MESSAGES_DIR, session.session_id, `${first.message_id}.json`));
    storage.removeJson(path.join(SESSION_MESSAGES_DIR, session.session_id, `${second.message_id}.json`));

    assert.equal(getSession(session.session_id)?.session_id, session.session_id);
    assert.equal(listSessions().some((item) => item.session_id === session.session_id), true);
    assert.deepEqual(listSessionMessages(session.session_id).map((item) => item.message_id), [first.message_id, second.message_id]);
    assert.deepEqual(listSessionUserMessageSources(session.session_id), [{ message_id: first.message_id, created_at: first.created_at }]);
    assert.deepEqual(listRecentSessionMessages(session.session_id, 1).map((item) => item.message_id), [second.message_id]);
    assert.equal(findLatestSessionMessage(session.session_id, (message) => message.role === "user")?.message_id, first.message_id);
    assert.equal(listSessionMessagePage(session.session_id, { limit: 1 }).items[0]?.message_id, second.message_id);

    const changed = saveSession({ ...session, title: "Written through relational primary", updated_at: "2026-08-18T02:00:00.000Z" });
    const third = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "third" }, created_at: "2026-08-18T02:01:00.000Z" });
    assert.equal(changed.title, "Written through relational primary");
    assert.equal(getSession(session.session_id)?.title, "Written through relational primary");
    assert.deepEqual(listSessionMessages(session.session_id).map((item) => item.message_id), [first.message_id, second.message_id, third.message_id]);
    assert.equal(storage.exists(path.join(SESSIONS_DIR, `${session.session_id}.json`)), true);
    assert.equal(storage.exists(path.join(SESSION_MESSAGES_DIR, session.session_id, `${third.message_id}.json`)), true);
    for (const [messageId, createdAt] of [
      ["dag-delivery-z", "2026-08-18T02:02:00.000Z"],
      ["dag-delivery-a", "2026-08-18T02:03:00.000Z"],
    ]) {
      saveSessionMessage({
        message_id: messageId!, session_id: session.session_id, role: "orchestrator", kind: "text",
        content: { text: messageId, orchestration_summary: true, agent_dag_id: "dag-test" },
        created_at: createdAt!, linked_run_id: null, linked_node_run_id: null,
      });
    }
    assert.deepEqual(listRecentSessionMessages(session.session_id, 2).map((item) => item.message_id), ["dag-delivery-z", "dag-delivery-a"]);
    assert.equal(findLatestSessionMessage(session.session_id, (message) => message.content.orchestration_summary === true)?.message_id, "dag-delivery-a");
    assert.equal(findLatestSessionMessagesByKey(session.session_id, ["dag-test"], (message) =>
      message.content.orchestration_summary === true ? String(message.content.agent_dag_id) : null,
    ).get("dag-test")?.message_id, "dag-delivery-a");
    assert.equal(listSessionMessagePage(session.session_id, { limit: 1 }).items[0]?.message_id, "dag-delivery-a");
    assert.equal(listSessionMessagePage(session.session_id, { beforeMessageId: "dag-delivery-a", limit: 1 }).items[0]?.message_id, "dag-delivery-z");
    assert.equal(listSessionMessagePage(session.session_id, { beforeMessageId: "dag-delivery-z", limit: 1 }).items[0]?.message_id, third.message_id);
  } finally {
    setJsonStorageBackend(previousBackend);
    restore(previousSqlitePath, "MY_MATE_SQLITE_PATH");
    restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND");
    restore(previousHelperRuntime, "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME");
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("conversation relational_only stops compatibility writes and rollback rebuilds the current projection", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-relational-only-"));
  const previousBackend = getJsonStorageBackend();
  const previousDataDir = DATA_DIR;
  const previous = Object.fromEntries(["MY_MATE_DATA_DIR", "MY_MATE_SQLITE_PATH", "MY_MATE_STORAGE_BACKEND", "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME"].map((key) => [key, process.env[key]]));
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root;
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    const session = createSession({ initial_message: "cut over compatibility writes", created_by: "test" });
    const attachment = createSessionAttachment({ sessionId: session.session_id, request: { storage_uri: "sandbox://stale.txt", name: "stale.txt" } });
    runRelationalCutover({ databasePath, dataDir: root, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: ({ database }) => isConversationRelationalPrimaryAdapterActive({ database }) },
    } });
    const only = runRelationalCutover({ databasePath, dataDir: root, domains: ["conversation"], targetPhase: "relational_only", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: ({ database }) => isConversationRelationalPrimaryAdapterActive({ database }) },
    } });
    assert.equal(only.domains[0]?.phase, "relational_only");

    const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "relational only" }, created_at: "2026-09-18T00:00:00.000Z" });
    const workspaceId = session.workspace_id || "default";
    const storage = getJsonStorageBackend();
    assert.equal(storage.exists(path.join(SESSION_MESSAGES_DIR, session.session_id, `${message.message_id}.json`)), false);
    assert.equal(listSessionMessages(session.session_id).at(-1)?.message_id, message.message_id);
    assert.equal(deleteSessionAttachment(session.session_id, attachment.attachment_id)?.attachment_id, attachment.attachment_id);

    const lease = acquireConversationTurnLease({ workspaceId, sessionId: session.session_id, ownerId: "relational-only-test" });
    assert.ok(lease);
    assert.equal(fs.existsSync(path.join(CONVERSATION_TURN_LEASES_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(session.session_id)}.json`)), false);

    // Simulate a restart after every conversation compatibility record has
    // been removed. The child process has no in-memory primary probe cache.
    const database = openRelationalDatabase(databasePath);
    try { database.prepare("DELETE FROM json_records WHERE path LIKE 'sessions/%' OR path LIKE 'session-messages/%' OR path LIKE 'session-attachments/%' OR path LIKE 'conversation-events/%'").run(); }
    finally { database.close(); }
    const child = spawnSync(process.execPath, ["--experimental-sqlite", "--import", "tsx", "test/fixtures/conversation-relational-only-reader.ts", session.session_id, message.message_id, String(lease.fencing_token)], {
      cwd: process.cwd(), env: { ...process.env, MY_MATE_DATA_DIR: root, MY_MATE_SQLITE_PATH: databasePath, MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME: "python" }, encoding: "utf8",
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    assert.equal(releaseConversationTurnLease(lease), true);

    rollbackRelationalCutoverToJson({ databasePath, domains: ["conversation"], updatedBy: "rollback-test" });
    assert.equal(storage.exists(path.join(SESSIONS_DIR, `${session.session_id}.json`)), true);
    assert.equal(storage.exists(path.join(SESSION_MESSAGES_DIR, session.session_id, `${message.message_id}.json`)), true);
    assert.equal(storage.exists(path.join(SESSION_ATTACHMENTS_DIR, session.session_id, `${attachment.attachment_id}.json`)), false);
    assert.equal(fs.existsSync(path.join(CONVERSATION_TURN_LEASES_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(session.session_id)}.json`)), true);
    const restoredFence = JSON.parse(fs.readFileSync(path.join(CONVERSATION_TURN_LEASES_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(session.session_id)}.fence.json`), "utf8")) as { fencing_token: number };
    assert.equal(restoredFence.fencing_token, lease.fencing_token);
    const restoredChild = spawnSync(process.execPath, ["--experimental-sqlite", "--import", "tsx", "test/fixtures/conversation-relational-only-reader.ts", session.session_id, message.message_id, String(lease.fencing_token)], {
      cwd: process.cwd(), env: { ...process.env, MY_MATE_DATA_DIR: root, MY_MATE_SQLITE_PATH: databasePath, MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME: "python" }, encoding: "utf8",
    });
    assert.equal(restoredChild.status, 0, restoredChild.stderr || restoredChild.stdout);
    assert.equal(getSession(session.session_id)?.session_id, session.session_id);
  } finally {
    setJsonStorageBackend(previousBackend);
    for (const [key, value] of Object.entries(previous)) restore(value, key);
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("conversation relational-primary keeps Action, Event, and Turn Lease authoritative after compatibility deletion", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-full-primary-"));
  const previousBackend = getJsonStorageBackend();
  const previousDataDir = DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root;
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    const session = createSession({ initial_message: "Exercise every relational conversation store", created_by: "test" });
    const workspaceId = session.workspace_id || "default";
    const action = createConversationAction({ workspaceId, sessionId: session.session_id, toolCallId: "tool-1", toolName: "workspace_list", arguments: { path: "." }, riskLevel: "T0" });
    const event = appendConversationEvent({ workspaceId, sessionId: session.session_id, type: "conversation.action.started", payload: { action_id: action.action_id }, idempotencyKey: "event-1" });
    const cutover = runRelationalCutover({
      databasePath, dataDir: root, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "conversation-full-primary-e2e",
      runtimeCapabilities: { conversation: { reader: true, writer: true, isActive: ({ database }) => isConversationRelationalPrimaryAdapterActive({ database }), evidence: "all conversation stores" } },
    });
    assert.equal(cutover.domains[0]?.phase, "relational_primary");
    const lease = acquireConversationTurnLease({ workspaceId, sessionId: session.session_id, ownerId: "primary-test", ttlMs: 10_000 });
    assert.ok(lease);
    const storage = getJsonStorageBackend();
    const requestId = "primary-receipt";
    const claimed = claimConversationRequestReceipt({ workspaceId, sessionId: session.session_id, requestId, requestDigest: "d".repeat(64), leaseId: lease.lease_id });
    assert.equal(claimed.claimed, true);
    completeConversationRequestReceipt({
      receipt: claimed.receipt,
      leaseId: lease.lease_id,
      checkpointId: null,
      terminalType: "conversation.completed",
      terminalPayload: { type: "conversation.completed", request_id: requestId, session_id: session.session_id },
    });
    storage.removeJson(path.join(
      CONVERSATION_EVENTS_DIR,
      encodeURIComponent(session.session_id),
      "_request-receipts",
      `${createHash("sha256").update(requestId).digest("hex")}.json`,
    ));
    storage.removeJson(path.join(CONVERSATION_ACTIONS_DIR, encodeURIComponent(session.session_id), `${encodeURIComponent(action.action_id)}.json`));
    for (const file of storage.listJsonFiles(path.join(CONVERSATION_EVENTS_DIR, encodeURIComponent(session.session_id)))) storage.removeJson(file);
    fs.rmSync(path.join(CONVERSATION_TURN_LEASES_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(session.session_id)}.json`), { force: true });
    fs.rmSync(path.join(CONVERSATION_TURN_LEASES_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(session.session_id)}.fence.json`), { force: true });
    assert.equal(getConversationAction(session.session_id, action.action_id)?.tool_name, "workspace_list");
    assert.deepEqual(listConversationActions(session.session_id).map((item) => item.action_id), [action.action_id]);
    assert.deepEqual(listConversationEvents({ workspaceId, sessionId: session.session_id }).map((item) => item.event_id), [event.event_id]);
    assert.equal(getConversationTurnLease(workspaceId, session.session_id)?.lease_id, lease.lease_id);
    assert.equal(readConversationRequestReceipt({ workspaceId, sessionId: session.session_id, requestId })?.terminal_type, "conversation.completed");
    let cancellations = 0;
    const unsubscribe = subscribeConversationTurnCancellation(lease, () => { cancellations++; });
    assert.equal(requestConversationTurnCancellation({ workspaceId: "another-workspace", sessionId: session.session_id, reason: "invalid scope" }), null);
    assert.equal(cancellations, 0);
    assert.ok(requestConversationTurnCancellation({ workspaceId, sessionId: session.session_id, reason: "Stop the original turn." }));
    assert.equal(cancellations, 1);
    unsubscribe();
    const unsubscribeLate = subscribeConversationTurnCancellation(lease, () => { cancellations++; });
    assert.equal(cancellations, 2, "a cancellation persisted before subscription must still be observed");
    unsubscribeLate();
    assert.equal(releaseConversationTurnLease(lease), true);
    assert.equal(fs.existsSync(path.join(CONVERSATION_TURN_LEASES_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(session.session_id)}.json`)), true);
  } finally {
    setJsonStorageBackend(previousBackend);
    restore(previousSqlitePath, "MY_MATE_SQLITE_PATH");
    restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND");
    restore(previousHelperRuntime, "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME");
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("conversation relational-primary keeps extension records authoritative after JSON compatibility deletion", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-extension-primary-"));
  const previousBackend = getJsonStorageBackend();
  const previousDataDir = DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root;
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    const session = createSession({ initial_message: "Exercise conversation extension cutover", created_by: "test" });
    const workspaceId = session.workspace_id || "default";
    const attachment = createSessionAttachment({ sessionId: session.session_id, request: { storage_uri: "sandbox://brief.txt", name: "brief.txt" } });
    const intervention = createSessionIntervention({ sessionId: session.session_id, runId: null, nodeRunId: null, requestedBy: "test", kind: "guidance", status: "recorded", content: "Keep the facts.", summary: "Guidance", interpretedIntent: "preserve facts", patchPreview: { supported: false, reason: "No DAG", operations: [] } });
    const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: "msg_checkpoint_source" });
    const taskWorkspace = saveTaskWorkspace({ task_workspace_id: "taskws_extension", workspace_id: workspaceId, session_id: session.session_id, project_id: "project_extension", binding_id: "binding_extension", output_relative_path: "output", status: "active", created_at: "2026-08-18T00:00:00.000Z", updated_at: "2026-08-18T00:00:00.000Z", archived_at: null, metadata: {} });

    const cutover = runRelationalCutover({ databasePath, dataDir: root, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "conversation-extension-primary-e2e", runtimeCapabilities: { conversation: { reader: true, writer: true, isActive: ({ database }) => isConversationRelationalPrimaryAdapterActive({ database }), evidence: "conversation extension stores" } } });
    assert.equal(cutover.domains[0]?.phase, "relational_primary");
    const staleSessionSnapshot = { ...session, metadata: { ...session.metadata, local_project_id: "stale_project", task_workspace_id: "stale_task_workspace", task_output_relative_path: "stale" } };
    saveSession(staleSessionSnapshot);
    assert.equal(getSession(session.session_id)?.metadata.local_project_id, taskWorkspace.project_id);
    assert.equal(getSession(session.session_id)?.metadata.task_workspace_id, taskWorkspace.task_workspace_id);
    assert.equal(getSession(session.session_id)?.metadata.task_output_relative_path, taskWorkspace.output_relative_path);
    const bulk = beginSessionBulkArchiveOperation({ workspaceId, idempotencyKey: "extension-bulk", sessionIds: [session.session_id] });
    const service = createWorkspaceService({ service_id: "svc_extension", session_id: session.session_id, workspace_id: workspaceId, workspace_binding_id: "binding_extension", container_name: "container_extension", command: "node", args: ["server.js"], cwd: "C:/sandbox", env: {}, host_port: 3010, container_port: 3010, allowed_origin: "http://127.0.0.1:3010", preview_session_id: null });
    const transaction: ConversationCodingTransaction = { schema_version: 1, transaction_id: "codingtx_extension", workspace_id: workspaceId, session_id: session.session_id, workspace_binding_id: "binding_extension", source_root: "C:/source", sandbox_root: "C:/sandbox", status: "active", operation_ledger: [], operation_ledger_overflow: { total: 0, running: 0, unknown: 0, succeeded: 0, failed: 0, file_batch: 0, command: 0, last_evicted_at: null }, idempotency_index: {}, path_claims: {}, change_set_id: null, created_at: "2026-08-18T00:00:00.000Z", updated_at: "2026-08-18T00:00:00.000Z", closed_at: null };
    assert.equal(writePrimaryConversationCodingTransaction(transaction), true);
    const storage = getJsonStorageBackend();
    storage.writeJson(path.join(CONVERSATION_CODING_WORKSPACES_DIR, session.session_id, "current.json"), transaction);
    storage.removeJson(path.join(SESSION_ATTACHMENTS_DIR, session.session_id, `${attachment.attachment_id}.json`));
    storage.removeJson(path.join(SESSION_INTERVENTIONS_DIR, session.session_id, `${intervention.intervention_id}.json`));
    storage.removeJson(path.join(TASK_CHECKPOINTS_DIR, encodeURIComponent(workspaceId), encodeURIComponent(session.session_id), `${encodeURIComponent(checkpoint.checkpoint_id)}.json`));
    storage.removeJson(path.join(TASK_WORKSPACES_DIR, `${encodeURIComponent(session.session_id)}.json`));
    storage.removeJson(path.join(CONVERSATION_CODING_WORKSPACES_DIR, session.session_id, "current.json"));
    storage.removeJson(path.join(WORKSPACE_SERVICES_DIR, `${service.service_id}.json`));

    assert.equal(listSessionAttachments(session.session_id)[0]?.attachment_id, attachment.attachment_id);
    assert.equal(listSessionInterventions(session.session_id)[0]?.intervention_id, intervention.intervention_id);
    assert.equal(getTaskCheckpoint(session.session_id, checkpoint.checkpoint_id)?.checkpoint_id, checkpoint.checkpoint_id);
    assert.equal(getTaskWorkspace(session.session_id)?.task_workspace_id, taskWorkspace.task_workspace_id);
    assert.equal(getSessionBulkArchiveOperation(workspaceId, bulk.idempotency_key)?.idempotency_key, bulk.idempotency_key);
    assert.equal(getConversationCodingTransaction(session.session_id)?.transaction_id, transaction.transaction_id);
    assert.equal(getWorkspaceService(service.service_id)?.service_id, service.service_id);
    assert.equal(listWorkspaceServices(session.session_id)[0]?.service_id, service.service_id);
  } finally {
    setJsonStorageBackend(previousBackend);
    restore(previousSqlitePath, "MY_MATE_SQLITE_PATH");
    restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND");
    restore(previousHelperRuntime, "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME");
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a relational-primary conversation cutover without completed parity evidence fails closed", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-cutover-invalid-"));
  const previousBackend = getJsonStorageBackend();
  const previousDataDir = DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root;
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    const session = createSession({ initial_message: "Existing JSON record", created_by: "test" });
    const database = openRelationalDatabase(databasePath);
    try {
      applySchemaMigrations(database);
      applyAllDomainSchemaMigrations(database);
      database.prepare("INSERT INTO domain_cutovers(domain, phase, primary_source, watermark, updated_at, updated_by) VALUES ('conversation', 'relational_primary', 'relational', '1', ?, 'test')")
        .run("2026-08-18T00:00:00.000Z");
    } finally {
      database.close();
    }
    assert.throws(() => getSession(session.session_id), /CONVERSATION_RELATIONAL_CUTOVER_INCOMPLETE: no completed conversation backfill evidence exists/);
  } finally {
    setJsonStorageBackend(previousBackend);
    restore(previousSqlitePath, "MY_MATE_SQLITE_PATH");
    restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND");
    restore(previousHelperRuntime, "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME");
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
