import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { ROLE_PERMISSIONS } from "@my-mate/shared-types/identity";
import { DATA_DIR } from "../src/config.js";
import { createUserSchedule, getUserSchedule, listUserScheduleRuns, saveUserSchedule, saveUserScheduleRun } from "../src/user-schedule-store.js";
import { UserScheduleRunner } from "../src/user-schedule-runner.js";
import { scheduledExecutionStatus } from "../src/user-schedule-runtime.js";
import { claimScheduleExecution, enqueueScheduleExecution, listScheduleExecutions, requestScheduleExecutionCancellation, saveScheduleExecution } from "../src/user-schedule-execution-store.js";
import { ensureWorkspace, upsertWorkspaceMember } from "../src/workspace-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { listNotifications } from "../src/notification-store.js";
import { materializeAttentionNotifications } from "../src/notification-projector.js";
import { registerScheduleRoutes } from "../src/routes/schedule-routes.js";
import { runWithRequestContext } from "../src/request-security.js";
import type { ConversationStreamTurnInput } from "../src/app.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { acquireConversationTurnLease, releaseConversationTurnLease, subscribeConversationTurnCancellation } from "../src/conversation-turn-lease-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isConversationRelationalPrimaryAdapterActive } from "../src/relational/conversation/primary-store.js";

const principal = { principal_id: "scheduler-owner", display_name: "Scheduler Owner", principal_type: "user" as const };
function fixture(name = "Review", policy = {}) {
  ensureWorkspace({ workspaceId: "default", name: "Default", createdBy: principal.principal_id });
  upsertWorkspaceMember({ workspaceId: "default", principal, role: "operator", status: "active" });
  return createUserSchedule({ workspaceId: "default", name, prompt: name, timezone: "UTC", createdBy: principal.principal_id,
    recurrence: { kind: "interval", interval_minutes: 1 }, ...policy });
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function answer(input: ConversationStreamTurnInput, status: "completed" | "running" | "waiting_human" = "completed") {
  const session = getSession(input.sessionId)!;
  session.status = status;
  saveSession(session, { recovery: true });
  return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "Evidence retained." } }) };
}
const worker = path.resolve("test/fixtures/schedule-execution-worker.ts");

test("cancelling a non-cooperative turn holds capacity until its actual exit", async () => {
  resetTestRoot();
  const schedule = fixture("Non-cooperative cancellation", { concurrencyPolicy: { mode: "queue_one" } });
  const started = deferred(), gate = deferred();
  let calls = 0, exited = false;
  const runner = new UserScheduleRunner({ concurrency: 1, turnHandler: async input => {
    calls++;
    if (calls === 1) { started.resolve(); await gate.promise; exited = true; }
    else assert.equal(exited, true);
    return answer(input);
  } });
  try {
    const first = await runner.runNow(schedule, "first"); await started.promise;
    const next = await runner.runNow(schedule, "successor");
    const stopping = runner.cancel("default", schedule.schedule_id, first.run_id);
    assert.ok(stopping.cancel_requested_at); assert.equal(stopping.finished_at, null);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(calls, 1);
    assert.equal(listScheduleExecutions().find(item => item.run.run_id === first.run_id)?.phase, "claimed");
    assert.equal(listScheduleExecutions().find(item => item.run.run_id === next.run_id)?.phase, "queued");
    gate.resolve(); await runner.idle();
    assert.equal(calls, 2);
    assert.equal(listScheduleExecutions().find(item => item.run.run_id === first.run_id)?.run.status, "cancelled");
    assert.equal(listScheduleExecutions().find(item => item.run.run_id === next.run_id)?.run.status, "completed");
  } finally { gate.resolve(); await runner.idle(); runner.stop(); }
});
const childEnvironment = () => ({ ...process.env, MY_MATE_DATA_DIR: DATA_DIR, MY_MATE_SQLITE_PATH: path.join(DATA_DIR, "_storage/control-plane.sqlite3") });
async function child(input: unknown) {
  const file = path.join(DATA_DIR, `worker-${Math.random()}.json`);
  fs.writeFileSync(file, JSON.stringify(input));
  const result = await promisify(execFile)(process.execPath, ["--experimental-sqlite", "--import", "tsx", worker, file], { env: childEnvironment(), windowsHide: true });
  return JSON.parse(result.stdout.trim());
}

test("a different process wakes cancellation without waiting for the long ownership heartbeat", async () => {
  resetTestRoot();
  const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: "cross-process-cancel", ttlMs: 30 * 60_000 })!;
  let requested = false;
  const unsubscribe = subscribeConversationTurnCancellation(lease, current => { requested = !!current.cancel_requested_at; });
  try {
    assert.equal((await child({ action: "cancel-conversation", workspaceId: "default", sessionId: lease.session_id })).requested, true);
    const deadline = Date.now() + 4_000;
    while (!requested && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(requested, true);
  } finally { unsubscribe(); releaseConversationTurnLease(lease); }
});

test("HTTP acceptance returns before execution and retries reuse the same durable run", async () => {
  resetTestRoot();
  const schedule = fixture();
  const gate = deferred();
  let calls = 0;
  let finished = false;
  const runner = new UserScheduleRunner({ turnHandler: async input => { calls++; await gate.promise; finished = true; return answer(input); } });
  const app = express();
  app.use(express.json());
  app.use((_req, _res, next) => runWithRequestContext({ schema_version: 1, principal, memberships: [{ workspace_id: "default", workspace_name: "Default", role: "operator" }],
    selected_workspace: { workspace_id: "default", workspace_name: "Default", role: "operator" }, permissions: ROLE_PERMISSIONS.operator,
    auth_method: "development", issued_at: new Date().toISOString(), request_id: "test" }, next));
  registerScheduleRoutes(app, { getActiveWorkspaceId: () => "default", getSingleParam: value => String(value), sessionExists: () => true,
    requestActor: () => principal.principal_id, userScheduleRunner: runner });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api/schedules/${schedule.schedule_id}/run`;
  try {
    const first = await fetch(url, { method: "POST", headers: { "Idempotency-Key": "same-request" }, signal: AbortSignal.timeout(5_000) });
    assert.equal(first.status, 202);
    const accepted = await first.json();
    assert.equal(finished, false);
    const duplicate = await fetch(url, { method: "POST", headers: { "Idempotency-Key": "same-request" } });
    assert.equal((await duplicate.json()).run_id, accepted.run_id);
    gate.resolve();
    await runner.idle();
    assert.equal(calls, 1);
    assert.equal(listUserScheduleRuns("default", schedule.schedule_id)[0]?.status, "completed");
  } finally {
    gate.resolve(); await runner.idle(); runner.stop();
    server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
  }
});

test("coalesced trigger keys keep their original receipt after completion", () => {
  for (const mode of ["skip_if_running", "queue_one"] as const) {
    resetTestRoot();
    const schedule = fixture("Coalesced receipt", { concurrencyPolicy: { mode } });
    const enqueue = (key: string) => enqueueScheduleExecution({ schedule, scheduledFor: new Date().toISOString(), occurrenceKey: key, context: null });
    const first = enqueue("first");
    const claimed = claimScheduleExecution("test", 1)!;
    const second = enqueue("second"), third = enqueue("third");
    assert.equal(third.run.run_id, second.run.run_id);
    assert.equal(second.run.run_id === first.run.run_id, mode === "skip_if_running");
    assert.equal(saveScheduleExecution(claimed, { phase: "settled", run: { ...claimed.run, status: "completed" } }), true);
    if (mode === "queue_one") {
      const successor = claimScheduleExecution("test", 1)!;
      assert.equal(saveScheduleExecution(successor, { phase: "settled", run: { ...successor.run, status: "completed" } }), true);
    }
    assert.equal(enqueue("second").run.run_id, second.run.run_id);
    assert.equal(enqueue("third").run.run_id, third.run.run_id);
    assert.equal(listScheduleExecutions({ activeOnly: true }).length, 0);
    assert.notEqual(enqueue("new-request").run.run_id, first.run.run_id);
  }
});

test("queue_one does not coalesce a new trigger into an abandoned queued execution", () => {
  resetTestRoot();
  const schedule = fixture("Cancellation admission", { concurrencyPolicy: { mode: "queue_one" } });
  const enqueue = (key: string) => enqueueScheduleExecution({ schedule, scheduledFor: new Date().toISOString(), occurrenceKey: key, context: null });
  const old = enqueue("old");
  requestScheduleExecutionCancellation("default", schedule.schedule_id, old.run.run_id, "Abandoned before dispatch.");
  assert.notEqual(enqueue("new").run.run_id, old.run.run_id);
});

test("a due trigger preserves a legacy occurrence instead of dispatching it again", async () => {
  resetTestRoot();
  const schedule = fixture("Legacy occurrence");
  schedule.next_run_at = new Date(Date.now() - 60_000).toISOString(); saveUserSchedule(schedule);
  const legacy = saveUserScheduleRun({ run_id: "legacy-run", workspace_id: schedule.workspace_id, schedule_id: schedule.schedule_id,
    scheduled_for: schedule.next_run_at, started_at: schedule.next_run_at, finished_at: schedule.next_run_at,
    status: "completed", session_id: null, assistant_message_id: null, error_code: null, error_message: null });
  let calls = 0;
  const runner = new UserScheduleRunner({ turnHandler: async input => { calls++; return answer(input); } });
  try {
    assert.equal((await runner.runDue())[0]?.run_id, legacy.run_id);
    await runner.idle();
    assert.equal(calls, 0);
    assert.equal(listUserScheduleRuns("default", schedule.schedule_id).length, 1);
    assert.ok(getUserSchedule("default", schedule.schedule_id)!.next_run_at! > schedule.next_run_at);
  } finally { runner.stop(); }
});

test("a reused session cannot complete a different schedule run", async () => {
  resetTestRoot();
  const schedule = fixture();
  const runner = new UserScheduleRunner({ turnHandler: async input => answer(input, "waiting_human") });
  try {
    await runner.runNow(schedule, "identity"); await runner.idle();
    const entry = listScheduleExecutions({ scheduleId: schedule.schedule_id })[0]!;
    const session = getSession(entry.run.session_id!)!;
    session.metadata.schedule_run_id = "another-run";
    session.status = "completed"; saveSession(session, { recovery: true });
    assert.equal(scheduledExecutionStatus(entry), "recovery_required");
    await runner.runDue();
    assert.equal(getUserSchedule("default", schedule.schedule_id)?.last_run_status, "recovery_required");
  } finally { runner.stop(); }
});

test("scheduled admission traverses the real conversation runtime and completion contract", async () => {
  resetTestRoot();
  upsertProviderConnection({ connection_id: "schedule-provider", name: "Schedule fixture", agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["fixture-model"], default_model: "fixture-model",
    credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "test-key", status: "active", metadata: {} });
  recordProviderConnectionVerification("schedule-provider", { status: "verified", tested_at: new Date().toISOString(), model: "fixture-model", detail: "fixture", duration_ms: 0,
    capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
  let providerCalls = 0;
  const server = await startTestServer({ conversation: { fetchImpl: async (_url, init) => {
    providerCalls++;
    const body = JSON.parse(String(init?.body || "{}"));
    const content = "SCHEDULE_CORE_OK";
    return body.stream ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10 } }), { headers: { "content-type": "application/json" } });
  } } });
  try {
    const created = await postJson(`${server.baseUrl}/api/schedules`, { name: "Runtime integration", prompt: "Reply exactly SCHEDULE_CORE_OK.", timezone: "UTC",
      provider_connection_id: "schedule-provider", model: "fixture-model", recurrence: { kind: "interval", interval_minutes: 60 } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const url = `${server.baseUrl}/api/schedules/${created.body.schedule_id}`;
    const accepted = await postJson(`${url}/run`, {}, { "Idempotency-Key": "runtime-e2e" });
    assert.equal(accepted.status, 202);
    const deadline = Date.now() + 10_000;
    let run;
    do {
      run = (await getJson(`${url}/runs`)).body.items[0];
      if (["completed", "failed", "recovery_required", "waiting_human"].includes(run.status)) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
    assert.equal(run.status, "completed", JSON.stringify(run));
    assert.ok(run.session_id && run.assistant_message_id && run.agent_run_id);
    assert.equal(getSession(run.session_id)?.status, "completed");
    assert.ok(providerCalls > 0);
    const duplicate = await postJson(`${url}/run`, {}, { "Idempotency-Key": "runtime-e2e" });
    assert.equal(duplicate.body.run_id, run.run_id);
    assert.equal((await getJson(`${url}/runs`)).body.items.length, 1);
  } finally { await server.close(); }
});

test("a failed admission leaves no local lock and the same request can be accepted later", async () => {
  resetTestRoot();
  const schedule = fixture();
  const runner = new UserScheduleRunner({ turnHandler: async input => answer(input) });
  const previous = process.env.MY_MATE_SQLITE_PATH;
  process.env.MY_MATE_SQLITE_PATH = DATA_DIR; // A directory cannot be opened as a database.
  try { await assert.rejects(runner.runNow(schedule, "retry-admission")); }
  finally { if (previous === undefined) delete process.env.MY_MATE_SQLITE_PATH; else process.env.MY_MATE_SQLITE_PATH = previous; }
  await runner.runNow(schedule, "retry-admission");
  await runner.idle(); runner.stop();
  assert.equal(listUserScheduleRuns("default", schedule.schedule_id)[0]?.status, "completed");
});

test("short work can finish alongside slow work while the concurrency limit is respected", async () => {
  resetTestRoot();
  const slow = fixture("slow"), fast = fixture("fast"), third = fixture("third");
  const started = deferred(), release = deferred(), quick = deferred();
  let active = 0, peak = 0;
  const order: string[] = [];
  const runner = new UserScheduleRunner({ concurrency: 2, turnHandler: async input => {
    peak = Math.max(peak, ++active);
    if (input.content === "slow") { started.resolve(); await release.promise; }
    else quick.resolve();
    order.push(input.content!); active--;
    return answer(input);
  } });
  try {
    await runner.runNow(slow); await runner.runNow(fast); await runner.runNow(third);
    await Promise.all([started.promise, quick.promise]);
    assert.ok(!order.includes("slow"));
    release.resolve(); await runner.idle();
    assert.equal(peak, 2);
    assert.equal(order.length, 3);
  } finally { release.resolve(); await runner.idle(); runner.stop(); }
});

test("queue_one admits one successor and an unverified turn does not announce completion", async () => {
  resetTestRoot();
  const schedule = fixture("Approval", { concurrencyPolicy: { mode: "queue_one" } });
  const waiting = deferred();
  const runner = new UserScheduleRunner({ turnHandler: async input => { waiting.resolve(); return answer(input, "waiting_human"); } });
  const first = await runner.runNow(schedule, "first");
  await waiting.promise; await runner.idle();
  const second = await runner.runNow(schedule, "second");
  const third = await runner.runNow(schedule, "third");
  await runner.idle();
  assert.equal(second.run_id, third.run_id);
  assert.notEqual(first.run_id, second.run_id);
  assert.equal(listUserScheduleRuns("default", schedule.schedule_id).length, 2);
  materializeAttentionNotifications("default");
  assert.equal(listNotifications("default", "active").filter(item => item.resource_id === first.run_id).length, 1);
  assert.ok(!listNotifications("default", "all").some(item => item.kind === "schedule_completed"));
  const saved = listUserScheduleRuns("default", schedule.schedule_id).find(run => run.run_id === first.run_id)!;
  const session = getSession(saved.session_id!)!;
  session.status = "completed"; saveSession(session, { recovery: true });
  await runner.runDue(); await runner.idle(); runner.stop();
  assert.equal(listUserScheduleRuns("default", schedule.schedule_id).find(run => run.run_id === first.run_id)?.status, "completed");
});

test("revoked authorization blocks a queued task before the model is invoked", async () => {
  resetTestRoot();
  const schedule = fixture();
  let calls = 0;
  const runner = new UserScheduleRunner({ turnHandler: async input => { calls++; return answer(input); } });
  await runner.runNow(schedule);
  upsertWorkspaceMember({ workspaceId: "default", principal, role: "operator", status: "revoked" });
  await runner.idle(); runner.stop();
  assert.equal(calls, 0);
  assert.equal(listUserScheduleRuns("default", schedule.schedule_id)[0]?.error_code, "schedule_authorization_revoked");
});

test("a later approval in the same run reopens its attention notice without duplicates", async () => {
  resetTestRoot();
  const schedule = fixture("Multiple approvals");
  const runner = new UserScheduleRunner({ turnHandler: async input => answer(input, "waiting_human") });
  try {
    await runner.runNow(schedule); await runner.idle();
    const run = listUserScheduleRuns("default", schedule.schedule_id)[0]!;
    const session = getSession(run.session_id!)!;
    session.status = "running"; saveSession(session, { recovery: true }); await runner.runDue();
    assert.equal(listNotifications("default", "active").length, 0);
    session.status = "waiting_human"; saveSession(session, { recovery: true }); await runner.runDue();
    await runner.runDue();
    assert.equal(listNotifications("default", "active").length, 1);
    assert.equal(listNotifications("default", "all").length, 1);
  } finally { await runner.idle(); runner.stop(); }
});

test("the global projector does not duplicate a schedule's completion notification", async () => {
  resetTestRoot();
  const schedule = fixture();
  materializeAttentionNotifications("default");
  const runner = new UserScheduleRunner({ turnHandler: async input => answer(input) });
  await runner.runNow(schedule); await runner.idle(); runner.stop();
  materializeAttentionNotifications("default");
  materializeAttentionNotifications("default");
  const notifications = listNotifications("default", "active");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.kind, "schedule_completed");
});

test("safe pre-dispatch storage failures retry with the same run and a bounded attempt count", async () => {
  resetTestRoot();
  const schedule = fixture("Retry", { retryPolicy: { max_attempts: 2, backoff_seconds: 0 } });
  const backend = getJsonStorageBackend();
  let reads = 0, calls = 0;
  const injected = new Proxy(backend, { get(target, property) {
    if (property === "readJson") return (file: string) => {
      if (++reads === 1) throw Object.assign(new Error("temporary storage failure"), { code: "EIO" });
      return target.readJson(file);
    };
    const value = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const runner = new UserScheduleRunner({ turnHandler: async input => { calls++; return answer(input); } });
  try {
    const accepted = await runner.runNow(schedule);
    setJsonStorageBackend(injected);
    await runner.idle();
    const history = listUserScheduleRuns("default", schedule.schedule_id);
    assert.equal(history.length, 1);
    assert.equal(history[0]?.run_id, accepted.run_id);
    assert.equal(history[0]?.attempt, 2);
    assert.equal(history[0]?.status, "completed");
    assert.equal(calls, 1);
  } finally { runner.stop(); setJsonStorageBackend(backend); }
});

test("an uncertain post-dispatch error is retained for recovery instead of automatic replay", async () => {
  resetTestRoot();
  const schedule = fixture("Uncertain", { retryPolicy: { max_attempts: 3, backoff_seconds: 0 } });
  let calls = 0;
  const runner = new UserScheduleRunner({ turnHandler: async () => { calls++; throw Object.assign(new Error("connection lost after dispatch"), { code: "ECONNRESET" }); } });
  await runner.runNow(schedule); await runner.idle(); runner.stop();
  assert.equal(calls, 1);
  assert.equal(listUserScheduleRuns("default", schedule.schedule_id)[0]?.status, "recovery_required");
});

test("evidence from another session cannot complete a scheduled invocation", async () => {
  resetTestRoot();
  const schedule = fixture("Identity");
  const runner = new UserScheduleRunner({ turnHandler: async input => {
    const result = answer(input);
    return { ...result, assistantMessage: { ...result.assistantMessage, session_id: "unrelated-session" } };
  } });
  await runner.runNow(schedule); await runner.idle(); runner.stop();
  const run = listUserScheduleRuns("default", schedule.schedule_id)[0]!;
  assert.equal(run.status, "recovery_required");
  assert.equal(run.error_code, "schedule_result_identity_mismatch");
});

test("timeout is visible immediately and non-cooperative work retains its concurrency slot until stopped", async () => {
  resetTestRoot();
  const schedule = fixture("Timeout", { concurrencyPolicy: { max_runtime_seconds: 1 } });
  const other = fixture("Other");
  const aborted = deferred(), release = deferred();
  const keepAlive = setTimeout(release.resolve, 4_000);
  const runner = new UserScheduleRunner({ concurrency: 1, turnHandler: async input => {
    input.signal!.addEventListener("abort", aborted.resolve, { once: true });
    await release.promise;
    return answer(input);
  } });
  let otherCalls = 0;
  const competitor = new UserScheduleRunner({ concurrency: 1, turnHandler: async input => { otherCalls++; return answer(input); } });
  try {
    await runner.runNow(schedule); await competitor.runNow(other);
    await aborted.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(listUserScheduleRuns("default", schedule.schedule_id)[0]?.status, "recovery_required");
    await competitor.idle();
    assert.equal(otherCalls, 0);
  } finally { competitor.stop(); release.resolve(); await runner.idle(); runner.stop(); clearTimeout(keepAlive); }
});

test("the durable queue works with the SQLite compatibility backend too", async () => {
  resetTestRoot();
  const schedule = fixture("SQLite");
  const previous = getJsonStorageBackend();
  // Exercise queue transactions against the same SQLite file selected by the backend.
  const backend = createJsonStorageBackend("sqlite");
  try {
    setJsonStorageBackend(backend);
    const entry = enqueueScheduleExecution({ schedule, scheduledFor: new Date().toISOString(), occurrenceKey: "sqlite-one", context: null });
    const claimed = claimScheduleExecution("sqlite-worker", 1)!;
    assert.equal(claimed.run.run_id, entry.run.run_id);
    assert.ok(saveScheduleExecution(claimed, { run: { ...claimed.run, status: "completed" }, phase: "settled" }));
    assert.equal(listScheduleExecutions()[0]?.run.status, "completed");
  } finally { setJsonStorageBackend(previous); }
});

test("expired claims are fenced and dispatched work is never blindly replayed", async () => {
  resetTestRoot();
  const schedule = fixture();
  const before = new Date(Date.now() - 60_000);
  enqueueScheduleExecution({ schedule, scheduledFor: before.toISOString(), occurrenceKey: "due:one", context: null, now: before });
  const old = claimScheduleExecution("old", 1, before, 1)!;
  assert.ok(old);
  assert.equal(saveScheduleExecution(old, { dispatched: true }), true);
  assert.equal(claimScheduleExecution("new", 1), null);
  assert.equal(saveScheduleExecution(old, { run: { ...old.run, status: "completed" }, phase: "settled" }), false);
  assert.equal(listScheduleExecutions()[0]?.run.status, "recovery_required");
});

for (const backend of ["file-json", "relational-primary"]) for (const phase of ["claimed", "observing"] as const) test(`an expired ${phase} execution retains capacity while its conversation is active (${backend})`, () => {
  resetTestRoot();
  const previous = getJsonStorageBackend();
  const environment = Object.fromEntries(["MY_MATE_SQLITE_PATH", "MY_MATE_STORAGE_BACKEND", "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME"].map(key => [key, process.env[key]]));
  if (backend === "relational-primary") {
    process.env.MY_MATE_SQLITE_PATH = path.join(DATA_DIR, "_storage/control-plane.sqlite3");
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite"; process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  }
  try {
  const first = fixture("Still executing"), next = fixture("Must wait");
  const before = new Date(Date.now() - 60_000);
  enqueueScheduleExecution({ schedule: first, scheduledFor: before.toISOString(), occurrenceKey: "first", context: null, now: before });
  const owner = claimScheduleExecution("first-owner", 1, before, 1)!;
  const session = createSession({ workspace_id: "default", created_by: principal.principal_id });
  session.metadata = { ...session.metadata, schedule_invocation: true, schedule_id: first.schedule_id, schedule_run_id: owner.run.run_id };
  session.status = "running"; saveSession(session);
  assert.ok(saveScheduleExecution(owner, { phase, dispatched: true, run: { ...owner.run, session_id: session.session_id } }));
  if (backend === "relational-primary") runRelationalCutover({ databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir: DATA_DIR,
    domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "schedule-capacity-test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: ({ database }) => isConversationRelationalPrimaryAdapterActive({ database }) },
    } });
  const turn = acquireConversationTurnLease({ workspaceId: "default", sessionId: session.session_id, ttlMs: 30 * 60_000 })!;
  enqueueScheduleExecution({ schedule: next, scheduledFor: new Date().toISOString(), occurrenceKey: "next", context: null });
  try {
    assert.equal(claimScheduleExecution("competitor", 1), null);
    assert.equal(listScheduleExecutions().find(item => item.run.run_id === owner.run.run_id)?.phase, phase);
    delete session.metadata.schedule_run_id; saveSession(session);
    assert.equal(claimScheduleExecution("competitor", 1), null, "A live legacy turn without schedule metadata is kept exclusive.");
  } finally { releaseConversationTurnLease(turn); }
  const successor = claimScheduleExecution("competitor", 1)!;
  assert.equal(successor.run.schedule_id, next.schedule_id);
  if (phase === "claimed") assert.equal(saveScheduleExecution(owner, { phase: "settled" }), false, "A released stale owner stays fenced.");
  } finally {
    setJsonStorageBackend(previous);
    for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test("two independent processes deduplicate admission and a dead undispatched owner is reclaimable", async () => {
  resetTestRoot();
  const schedule = fixture();
  const payload = { action: "enqueue", schedule, scheduledFor: new Date().toISOString(), key: "due:one-slot" };
  const [one, two] = await Promise.all([child(payload), child(payload)]);
  assert.equal(one.run_id, two.run_id);
  assert.equal(listScheduleExecutions().length, 1);
  assert.equal((await child({ action: "claim" })).run_id, one.run_id);
  let calls = 0;
  const runner = new UserScheduleRunner({ turnHandler: async input => { calls++; return answer(input); } });
  await runner.runDue(); await runner.idle(); runner.stop();
  assert.equal(calls, 1);
  assert.equal(listUserScheduleRuns("default", schedule.schedule_id)[0]?.status, "completed");
});

test("a killed dispatched process retains its session and the replacement observes its actual outcome", async () => {
  resetTestRoot();
  const schedule = fixture();
  const entry = enqueueScheduleExecution({ schedule, scheduledFor: new Date().toISOString(), occurrenceKey: "manual:crash", context: null });
  const file = path.join(DATA_DIR, "kill-worker.json");
  fs.writeFileSync(file, JSON.stringify({ action: "run" }));
  const processWorker = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", worker, file], { env: childEnvironment(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Worker did not dispatch")), 15_000);
      processWorker.once("error", reject);
      processWorker.stdout.on("data", data => { if (String(data).includes('"started":true')) { clearTimeout(timeout); resolve(); } });
    });
    const exited = once(processWorker, "exit"); processWorker.kill("SIGKILL"); await exited;
    let calls = 0;
    const runner = new UserScheduleRunner({ turnHandler: async input => { calls++; return answer(input); } });
    await runner.runDue(); await runner.idle();
    const recovered = listUserScheduleRuns("default", schedule.schedule_id)[0]!;
    assert.equal(recovered.run_id, entry.run.run_id);
    assert.equal(recovered.status, "recovery_required");
    assert.ok(recovered.session_id);
    assert.equal(calls, 0);
    const session = getSession(recovered.session_id!)!;
    session.status = "completed"; saveSession(session, { recovery: true });
    await runner.runDue(); await runner.idle(); runner.stop();
    assert.equal(listUserScheduleRuns("default", schedule.schedule_id)[0]?.status, "completed");
    assert.equal(calls, 0);
  } finally { if (processWorker.exitCode === null && processWorker.signalCode === null) processWorker.kill("SIGKILL"); }
});
