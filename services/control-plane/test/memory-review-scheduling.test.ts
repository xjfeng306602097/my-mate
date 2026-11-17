import assert from "node:assert/strict";
import test from "node:test";
import { scheduleBackgroundMemoryReview } from "../src/memory-background-review.js";
import { updateMemorySettings } from "../src/memory-settings-store.js";
import { createMemory, listMemories } from "../src/memory-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { resetTestRoot } from "./helpers.js";
import { acquireConversationTurnLease, releaseConversationTurnLease } from "../src/conversation-turn-lease-store.js";
import path from "node:path";
import { DATA_DIR } from "../src/config.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ROLE_PERMISSIONS } from "@my-mate/shared-types/identity";
import { runWithRequestContext } from "../src/request-security.js";
import { upsertWorkspaceMember } from "../src/workspace-store.js";
import { hardPurgeMemory, rotateMemoryEncryptionKey } from "../src/memory-operations.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isMemoryRelationalPrimaryAdapterActive } from "../src/relational/memory/primary-store.js";
import { cancelMemoryReviewSources, getMemoryReviewQueueStatus } from "../src/memory-review-queue.js";

const ordinaryPreference = "I prefer all engineering reports in Chinese with supporting verification evidence.";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const recoverInFreshProcess = () => {
  const result = spawnSync(process.execPath, ["--experimental-sqlite", "--import", "tsx", fileURLToPath(new URL("./fixtures/memory-review-recovery.ts", import.meta.url))],
    { env: process.env, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
};

test("background capture bounds concurrent sessions and cancelled waiters never call the provider", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const connection = upsertProviderConnection({ connection_id: "bounded-capture", name: "Bounded capture", agent_runtime: "codex",
    provider: "openai-compatible", protocol: "openai-compatible", base_url: "https://memory.example", models: ["memory-test"],
    default_model: "memory-test", api_key: "test-only-secret", credential_source: "managed", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
    detail: "local fixture", duration_ms: 1, model: "memory-test" });
  updateMemorySettings({ intelligence: { extraction_mode: "hybrid", provider_connection_id: connection.connection_id, model: "memory-test" } });
  const started: number[] = [];
  const releases: Array<() => void> = [];
  const sources = Array.from({ length: 6 }, (_, index) => {
    const session = createSession({ title: `Capture ${index}`, created_by: `owner-${index}`,
      provider_connection_id: connection.connection_id, model: "memory-test" });
    const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
    const held = new Promise<void>(resolve => { releases.push(resolve); });
    scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: source.message_id, fetchImpl: async () => {
      started.push(index);
      await held;
      return new Response(JSON.stringify({ model: "memory-test", choices: [{ finish_reason: "stop", message: { role: "assistant",
        content: JSON.stringify({ memories: [{ operation: "create", scope_kind: "user", kind: "preference", content: ordinaryPreference,
          confidence: 0.95, importance: 0.7, sensitivity: "normal", tags: [], rationale: "Standing preference" }] }) } }],
        usage: { prompt_tokens: 12, completion_tokens: 2 } }), { headers: { "content-type": "application/json" } });
    } });
    return { session_id: session.session_id, message_ids: [source.message_id] };
  });
  context.after(async () => { for (const release of releases) release(); await flush(); });
  context.mock.timers.tick(15_000);
  await flush();
  assert.deepEqual(started, [0, 1, 2, 3]);
  const busy = getMemoryReviewQueueStatus();
  assert.equal(busy.max_concurrent, 4);
  assert.equal(busy.running, 4);
  assert.equal(busy.pending, 2);
  assert.equal(busy.oldest_pending_age_ms, 15_000);
  assert.equal(getMemoryReviewQueueStatus("another-workspace").running, 0);
  assert.equal(JSON.stringify(busy).includes("owner-"), false);
  cancelMemoryReviewSources("default", [sources[4]!]);
  for (const release of releases) release();
  await flush(); await flush();
  assert.deepEqual(started, [0, 1, 2, 3, 5]);
  assert.equal(listMemories({ status: "active" }).length, 5);
  const finished = getMemoryReviewQueueStatus();
  assert.equal(finished.completed, 5);
  assert.equal(finished.cancelled, 1);
  assert.equal(finished.pending + finished.running, 0);
  assert.equal(finished.last_success_at, new Date().toISOString());
});

for (const backend of ["file-json", "sqlite"] as const) test(`restart recovers encrypted capture under its original principal and completion is idempotent (${backend})`, (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  if (backend === "sqlite") {
    const previousPath = process.env.MY_MATE_SQLITE_PATH;
    const databasePath = path.join(DATA_DIR, "_storage", "control-plane.sqlite3");
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    const storage = createJsonStorageBackend("sqlite");
    setJsonStorageBackend(storage);
    runRelationalCutover({ databasePath, dataDir: DATA_DIR, domains: ["memory"], targetPhase: "relational_primary", updatedBy: "queue-test",
      runtimeCapabilities: { memory: { reader: true, writer: true, isActive: ({ database }) => isMemoryRelationalPrimaryAdapterActive({ database }), evidence: "queue restart test" } } });
    context.after(() => { storage.dispose?.(); process.env.MY_MATE_STORAGE_BACKEND = "file-json";
      if (previousPath === undefined) delete process.env.MY_MATE_SQLITE_PATH; else process.env.MY_MATE_SQLITE_PATH = previousPath; });
  }
  const principal = { principal_id: "durable-owner", display_name: "Durable owner", principal_type: "user" as const };
  upsertWorkspaceMember({ workspaceId: "default", principal, role: "owner" });
  const workspace = { workspace_id: "default", workspace_name: "Default", role: "owner" as const };
  const session = createSession({ title: "Restart capture", created_by: "someone-else" });
  const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  runWithRequestContext({ schema_version: 1, principal, memberships: [workspace], selected_workspace: workspace,
    permissions: ROLE_PERMISSIONS.owner, auth_method: "bearer", issued_at: new Date().toISOString(), request_id: "queue-test" },
    () => scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: source.message_id, sourceText: ordinaryPreference }));
  rotateMemoryEncryptionKey("default");
  recoverInFreshProcess();
  const retained = listMemories({ status: "active" });
  assert.equal(retained.length, 1);
  assert.equal(retained[0]!.scope_id, principal.principal_id);
  recoverInFreshProcess();
  assert.equal(listMemories({ status: "active" }).length, 1);
});

test("disable then re-enable survives restart without resurrecting queued capture", (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const session = createSession({ title: "Cancelled capture", created_by: "memory-owner" });
  const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: source.message_id });
  updateMemorySettings({ enabled: false });
  updateMemorySettings({ enabled: true });
  recoverInFreshProcess();
  assert.equal(listMemories({ status: "active" }).length, 0);
});

test("purge cancels queued capture of the original memory source across restart", (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const session = createSession({ title: "Purged source", created_by: "memory-owner" });
  const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  const memory = createMemory({ scope_kind: "user", scope_id: "memory-owner", kind: "preference", content: ordinaryPreference,
    source: { session_id: session.session_id, message_ids: [source.message_id] } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: source.message_id });
  hardPurgeMemory(memory.memory_id);
  recoverInFreshProcess();
  assert.equal(listMemories({ status: "active" }).length, 0);
});

test("persistent extraction failures stop after three attempts and erase the queued payload", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const session = createSession({ title: "Bounded retries", created_by: "memory-owner" });
  const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  const storage = getJsonStorageBackend();
  const write = storage.writeJson.bind(storage);
  let attempts = 0;
  context.mock.method(storage, "writeJson", (file: string, value: unknown) => {
    if (file.includes(`${path.sep}memories${path.sep}`)) { attempts += 1; throw new Error("Persistent failure"); }
    return write(file, value);
  });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: source.message_id });
  for (const delay of [15_000, 30_000, 60_000, 120_000]) { context.mock.timers.tick(delay); await flush(); }
  assert.equal(attempts, 3);
  const [file] = storage.listJsonFiles(path.join(DATA_DIR, "memory-review-queue"));
  const job = storage.readJson<{ status: string; payload?: unknown }>(file!);
  assert.equal(job.status, "failed");
  assert.equal(job.payload, undefined);
  const status = getMemoryReviewQueueStatus();
  assert.equal(status.failed, 1);
  assert.equal(status.last_error_code, "memory_review_failed");
  assert.equal(status.next_retry_at, null);
  assert.equal(status.last_success_at, null);
  assert.equal(JSON.stringify(status).includes("Persistent failure"), false);
});

test("revoked membership cancels capture during recovery", (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const principal = { principal_id: "revoked-owner", display_name: "Revoked", principal_type: "user" as const };
  upsertWorkspaceMember({ workspaceId: "default", principal, role: "owner" });
  const session = createSession({ title: "Revoked capture", created_by: principal.principal_id });
  const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: source.message_id });
  upsertWorkspaceMember({ workspaceId: "default", principal, role: "owner", status: "revoked" });
  recoverInFreshProcess();
  assert.equal(listMemories({ status: "active" }).length, 0);
});

test("queued extraction is durable without storing the source text in plaintext", (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const session = createSession({ title: "Durable capture", created_by: "memory-owner" });
  const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: source.message_id, sourceText: ordinaryPreference });
  const storage = getJsonStorageBackend();
  const files = storage.listJsonFiles(path.join(DATA_DIR, "memory-review-queue"));
  assert.equal(files.length, 1);
  assert.doesNotMatch(JSON.stringify(storage.readJson(files[0]!)), /supporting verification evidence/u);
});

test("a failed review retries and does not permanently reuse its failed review record", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const session = createSession({ title: "Retry capture", created_by: "memory-owner" });
  const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  const storage = getJsonStorageBackend();
  const write = storage.writeJson.bind(storage);
  let failOnce = true;
  context.mock.method(storage, "writeJson", (file: string, value: unknown) => {
    if (failOnce && file.includes(`${path.sep}memories${path.sep}`)) {
      failOnce = false;
      throw new Error("Transient storage failure");
    }
    return write(file, value);
  });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: source.message_id });
  context.mock.timers.tick(15_000);
  await flush();
  assert.equal(failOnce, false);
  assert.equal(listMemories({ status: "active" }).length, 0);
  const retry = getMemoryReviewQueueStatus();
  assert.equal(retry.pending, 1);
  assert.equal(retry.retrying, 1);
  assert.equal(retry.last_error_code, "memory_review_failed");
  assert.equal(retry.next_retry_at, new Date(Date.now() + 30_000).toISOString());
  context.mock.timers.tick(30_000);
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 1);
  assert.equal(getMemoryReviewQueueStatus().last_error_code, null);
});

test("forget cancels an earlier unsaved implicit preference", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const session = createSession({ title: "Forget queued preference", created_by: "memory-owner" });
  const ordinary = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: ordinary.message_id });
  const forget = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Forget that preference from memory." } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: forget.message_id });
  await flush();
  context.mock.timers.tick(30_000);
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 0, "an older queued statement cannot override a newer forget request");
});

test("explicit remember leaves independent implicit sources waiting for their quiet window", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const session = createSession({ title: "Remember priority", created_by: "memory-owner" });
  const ordinary = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: ordinary.message_id });
  const explicit = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "记住：我的时区是北京时间。" } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: explicit.message_id });
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 1);
  assert.ok(listMemories({ status: "active" })[0]!.source.message_ids.includes(explicit.message_id));
  context.mock.timers.tick(14_000);
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 1);
  context.mock.timers.tick(1_000);
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 2);
});

test("forget cancels in-flight extraction even if the provider ignores its abort signal", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const connection = upsertProviderConnection({
    connection_id: "scheduling-memory-test", name: "Scheduling memory test", agent_runtime: "codex",
    provider: "openai-compatible", protocol: "openai-compatible", base_url: "https://memory.example",
    models: ["memory-test"], default_model: "memory-test", api_key: "test-only-secret",
    credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "mock only", duration_ms: 1, model: "memory-test",
  });
  updateMemorySettings({ intelligence: { extraction_mode: "hybrid", provider_connection_id: connection.connection_id, model: "memory-test" } });
  let finishExtraction!: () => void;
  let started = false;
  const blocked = new Promise<void>((resolve) => { finishExtraction = resolve; });
  const fetchImpl: typeof fetch = async () => {
    started = true;
    await blocked;
    return new Response(JSON.stringify({
      id: "memory-extraction", model: "memory-test",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ memories: [{
        operation: "create", target_memory_id: null, scope_kind: "user", kind: "preference",
        content: ordinaryPreference, confidence: 0.95, importance: 0.7, sensitivity: "normal", tags: [], rationale: "Standing reporting preference.",
      }] }) } }],
      usage: { prompt_tokens: 12, completion_tokens: 2 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const session = createSession({ title: "Forget in-flight preference", created_by: "memory-owner", provider_connection_id: connection.connection_id, model: "memory-test" });
  const ordinary = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: ordinaryPreference } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: ordinary.message_id, fetchImpl });
  context.mock.timers.tick(15_000);
  await flush();
  assert.equal(started, true);
  const forget = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Forget that preference from memory." } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: forget.message_id, fetchImpl: async () => {
    throw new Error("A missing memory has no destructive target to extract.");
  } });
  finishExtraction();
  await flush();
  context.mock.timers.tick(30_000);
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 0);
});

test("forget under an active turn cancels old sources and allows later independent retention", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const session = createSession({ title: "Forget under active turn", created_by: "memory-owner" });
  const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: session.session_id });
  assert.ok(lease);
  for (const text of [ordinaryPreference, "Forget that preference from memory."]) {
    const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text } });
    scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: message.message_id });
  }
  await flush();
  releaseConversationTurnLease(lease);
  context.mock.timers.tick(30_000);
  await flush();
  assert.equal(listMemories({ status: "active" }).length, 0);
  const later = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "I prefer all design documents to include simple diagrams and consistent terminology." } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: later.message_id });
  context.mock.timers.tick(15_000);
  await flush();
  const retained = listMemories({ status: "active" });
  assert.equal(retained.length, 1);
  assert.ok(retained[0]!.source.message_ids.includes(later.message_id));
});

test("forget and do-not-remember commands cannot become new preference records", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const session = createSession({ title: "Retraction commands", created_by: "memory-owner" });
  for (const text of [
    "Forget this preference: I prefer all engineering reports in Chinese with supporting verification evidence.",
    "不要记住：我偏好所有设计文档附上简洁的流程图，并保持术语一致。",
    "Do not remember: I prefer all engineering reports in English with supporting verification evidence.",
  ]) {
    const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text } });
    scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: message.message_id });
    context.mock.timers.tick(30_000);
    await flush();
    assert.equal(listMemories({ status: "active" }).length, 0, text);
  }
});
