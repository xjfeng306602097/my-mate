import assert from "node:assert/strict";
import test from "node:test";
import { ROLE_PERMISSIONS, type RequestAuthContext } from "@my-mate/shared-types/identity";
import { InProcessAgentTurnDispatcher } from "../src/agent-turn-dispatcher.js";
import type { ConversationStreamTurnInput } from "../src/app.js";
import { createConversationTurnCoordinator } from "../src/conversation-turn-coordinator.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { getRequestAuthContext, runWithRequestContext } from "../src/request-security.js";
import { ensureWorkspace, upsertWorkspaceMember } from "../src/workspace-store.js";
import { createUserSchedule, deleteUserSchedule, getUserSchedule, listUserScheduleRuns, saveUserScheduleRun } from "../src/user-schedule-store.js";
import { claimScheduleExecution, enqueueScheduleExecution, getScheduleExecution, requestScheduleExecutionCancellation, saveScheduleExecution } from "../src/user-schedule-execution-store.js";
import { createConversationAction, getConversationAction, markConversationActionPendingApproval } from "../src/conversation-action-store.js";
import { UserScheduleRunner } from "../src/user-schedule-runner.js";
import { scheduledConversationPolicy, scheduledExecutionStatus } from "../src/user-schedule-runtime.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, transitionTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { listNotifications } from "../src/notification-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

const principal = { principal_id: "lifecycle-owner", display_name: "Lifecycle Owner", principal_type: "user" as const };
const membership = { workspace_id: "default", workspace_name: "Default", role: "operator" as const };
function context(permissions = ROLE_PERMISSIONS.operator): RequestAuthContext {
  return { schema_version: 1, principal, memberships: [membership], selected_workspace: membership, permissions,
    auth_method: "development", issued_at: new Date().toISOString(), request_id: "lifecycle-test" };
}
function answer(input: ConversationStreamTurnInput, status: "completed" | "waiting_human" = "completed") {
  const session = getSession(input.sessionId)!;
  session.status = status; saveSession(session, { recovery: true });
  return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "Saved result." } }) };
}
async function fixture() {
  resetTestRoot();
  ensureWorkspace({ workspaceId: "default", name: "Default", createdBy: principal.principal_id });
  upsertWorkspaceMember({ workspaceId: "default", principal, role: "operator" });
  const captured = context(ROLE_PERMISSIONS.operator.filter(permission => permission !== "memory.write"));
  const schedule = runWithRequestContext(captured, () => createUserSchedule({ workspaceId: "default", name: "Lifecycle", prompt: "Continue saved work.",
    timezone: "UTC", createdBy: principal.principal_id, recurrence: { kind: "interval", interval_minutes: 60 } }));
  const runner = new UserScheduleRunner({ turnHandler: async input => answer(input, "waiting_human") });
  const receipt = await runner.runNow(schedule, "original-trigger"); await runner.idle();
  const entry = getScheduleExecution("default", receipt.run_id)!;
  return { schedule, runner, entry, session: getSession(entry.run.session_id!)! };
}
function checkpoint(session: ReturnType<typeof getSession> & {}, status: "resumable" | "in_progress" = "resumable") {
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Continue saved work." } });
  const started = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  return status === "in_progress" ? started : transitionTaskCheckpoint(started, { status, reason: "manual_interrupt", autoResumeEligible: false });
}

test("queued cancellation is durable, idempotent and never dispatches", async () => {
  const { runner, schedule, entry } = await fixture();
  try {
    runner.cancel("default", schedule.schedule_id, entry.run.run_id);
    const queued = enqueueScheduleExecution({ schedule, scheduledFor: new Date().toISOString(), occurrenceKey: "cancel-queued", context: null });
    const cancelled = runner.cancel("default", schedule.schedule_id, queued.run.run_id, "No longer needed.");
    assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.session_id, null);
    assert.equal(runner.cancel("default", schedule.schedule_id, queued.run.run_id, "duplicate").cancel_reason, "No longer needed.");
    assert.equal(claimScheduleExecution("other-process", 3), null);
    assert.throws(() => runner.cancel("other-workspace", schedule.schedule_id, queued.run.run_id), /SCHEDULE_RUN_NOT_FOUND/u);
    assert.throws(() => runner.cancel("default", "wrong-schedule", queued.run.run_id), /SCHEDULE_RUN_NOT_FOUND/u);
    assert.equal(getUserSchedule("default", "../other-workspace/schedule"), null);
    assert.deepEqual(listUserScheduleRuns("default", "../other-workspace/schedule"), []);
  } finally { runner.stop(); }
});

test("abandonment closes recovery and approvals while preserving unknown effects", async () => {
  for (const state of ["waiting_human", "recovery_required"] as const) {
    const { runner, schedule, entry, session } = await fixture();
    const saved = checkpoint(session);
    if (state === "recovery_required") { session.status = "failed"; saveSession(session); runner.reconcileSession(session.session_id); }
    const action = markConversationActionPendingApproval(createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: "pending", toolName: "workspace_command_run", arguments: {}, riskLevel: "T3" }));
    const unknown = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "unknown-effect",
      toolName: "workspace_command_run", arguments: {}, riskLevel: "T3" });
    try {
      assert.equal(runner.cancel("default", schedule.schedule_id, entry.run.run_id).status, "cancelled");
      assert.equal(getUserSchedule("default", schedule.schedule_id)?.last_run_status, "cancelled");
      assert.equal(getLatestTaskCheckpoint(session.session_id, "default")?.status, "superseded");
      assert.equal(getLatestTaskCheckpoint(session.session_id, "default")?.auto_resume_eligible, false);
      assert.equal(getConversationAction(session.session_id, action.action_id)?.error_code, "schedule_execution_cancelled");
      assert.equal(getConversationAction(session.session_id, unknown.action_id)?.status, "running");
      assert.throws(() => scheduledConversationPolicy(getSession(session.session_id)!, { sessionId: session.session_id, resumeLatestUser: true, onDelta: () => {} }), { code: "schedule_execution_scope_invalid" });
      assert.equal(getLatestTaskCheckpoint(session.session_id, "default")?.checkpoint_id, saved.checkpoint_id);
      assert.equal(listNotifications("default", "active").filter(item => item.schedule_run_id === entry.run.run_id).length, 0);
    } finally { runner.stop(); }
  }
});

test("cancellation intent survives a late owner write without releasing its slot", async () => {
  const { runner, schedule, entry } = await fixture();
  try {
    runner.cancel("default", schedule.schedule_id, entry.run.run_id);
    const queued = enqueueScheduleExecution({ schedule, scheduledFor: new Date().toISOString(), occurrenceKey: "race", context: null });
    const owner = claimScheduleExecution("race-owner", 1)!;
    requestScheduleExecutionCancellation("default", schedule.schedule_id, queued.run.run_id, "Stop racing work.");
    assert.equal(saveScheduleExecution(owner, { dispatched: true }), true);
    assert.ok(owner.run.cancel_requested_at);
    assert.equal(owner.phase, "claimed"); assert.equal(claimScheduleExecution("second-owner", 1), null);
    assert.equal(saveScheduleExecution(owner, { phase: "settled", run: { ...owner.run, status: "completed" } }), true);
    assert.equal(owner.phase, "observing"); assert.equal(owner.run.status, "running");
    runner.cancel("default", schedule.schedule_id, queued.run.run_id);
    assert.equal(getScheduleExecution("default", queued.run.run_id)?.run.status, "cancelled");
  } finally { runner.stop(); }
});

test("deleting a trigger preserves accepted work and its continuation ceiling", async () => {
  const { runner, schedule, session, entry } = await fixture();
  try {
    assert.equal(deleteUserSchedule("default", schedule.schedule_id), true);
    assert.equal(getUserSchedule("default", schedule.schedule_id), null);
    const policy = scheduledConversationPolicy(session, { sessionId: session.session_id, onDelta: () => {} })!;
    assert.equal(policy.context.principal.principal_id, principal.principal_id);
    assert.equal(listUserScheduleRuns("default", schedule.schedule_id)[0]?.run_id, entry.run.run_id);
    assert.equal(runner.cancel("default", schedule.schedule_id, entry.run.run_id).status, "cancelled");
  } finally { runner.stop(); }
});

test("abandonment between policy validation and lease acquisition cannot dispatch", async () => {
  const { runner, schedule, entry, session } = await fixture();
  checkpoint(session);
  let calls = 0;
  const dispatch = async (input: ConversationStreamTurnInput) => { calls++; return answer(input); };
  const coordinator = createConversationTurnCoordinator({ runAttempt: dispatch, requiredBoundary: () => "control-plane-in-process",
    workerDispatcher: () => null, captureCoordination: () => { runner.cancel("default", schedule.schedule_id, entry.run.run_id); },
    consumeCoordination: dispatch, afterTurn: () => {} });
  try {
    await assert.rejects(coordinator.streamSessionConversationTurn({ sessionId: session.session_id, turnRequestId: "cancel-race-resume", resumeLatestUser: true, onDelta: () => {} }), { code: "schedule_execution_scope_invalid" });
    assert.equal(calls, 0);
  } finally { runner.stop(); }
});

test("all recovery boundaries retain schedule permissions, tool ceilings and model choice", async () => {
  for (const boundary of ["control-plane-in-process", "runtime-worker"] as const) {
    const { runner, session, schedule } = await fixture();
    let calls = 0;
    const dispatch = async (input: ConversationStreamTurnInput) => {
      calls++;
      assert.deepEqual(input.allowedToolNames, ["system_clock_read"]);
      assert.deepEqual(input.completionContext?.capability_projection.allowed_tool_names, ["system_clock_read"]);
      assert.equal(input.onDesktopCapability, undefined);
      assert.equal(input.providerConnectionId, undefined);
      assert.equal(input.model, undefined);
      assert.equal(getRequestAuthContext()?.principal.principal_id, principal.principal_id);
      assert.ok(!getRequestAuthContext()?.permissions.includes("memory.write"));
      assert.ok(input.signal);
      return answer(input);
    };
    const coordinator = createConversationTurnCoordinator({ runAttempt: dispatch, requiredBoundary: () => boundary,
      workerDispatcher: () => new InProcessAgentTurnDispatcher(dispatch), captureCoordination: () => {}, consumeCoordination: dispatch,
      afterTurn: () => {}, onScheduledTurnStateChanged: id => runner.reconcileSession(id) });
    try {
      await runWithRequestContext(context(), () => coordinator.streamSessionConversationTurn({ sessionId: session.session_id, resumeLatestUser: true,
        providerConnectionId: "unreviewed-provider", model: "unreviewed-model", allowedToolNames: ["system_clock_read", "desktop_application_open", "dag_run"],
        completionContext: { schema_version: 1, source_user_request: "Continue saved work.", capability_projection: {
          profile: "general_direct", confidence: "high", allowed_tool_names: null, finalization_mode: "agent_loop", reason: "test" } },
        onDesktopCapability: () => { throw new Error("Desktop must remain unavailable."); }, onDelta: () => {} }));
      assert.equal(calls, 1);
      assert.equal(listUserScheduleRuns("default", schedule.schedule_id).length, 1);
      assert.equal(getUserSchedule("default", schedule.schedule_id)?.last_run_status, "completed");
    } finally { runner.stop(); }
  }
});

test("recovery cannot revive the authority of a revoked schedule owner", async () => {
  const { runner, session } = await fixture();
  upsertWorkspaceMember({ workspaceId: "default", principal, role: "operator", status: "revoked" });
  let calls = 0;
  const dispatch = async (input: ConversationStreamTurnInput) => { calls++; return answer(input); };
  const coordinator = createConversationTurnCoordinator({ runAttempt: dispatch, requiredBoundary: () => "control-plane-in-process",
    workerDispatcher: () => null, captureCoordination: () => {}, consumeCoordination: dispatch, afterTurn: () => {} });
  try {
    await assert.rejects(runWithRequestContext(context(), () => coordinator.streamSessionConversationTurn({ sessionId: session.session_id,
      resumeLatestUser: true, automaticResume: true, onDelta: () => {} })), { code: "schedule_authorization_revoked" });
    assert.equal(calls, 0);
  } finally { runner.stop(); }
});

test("a verified legacy lineage is adopted without coalescing into newer work", async () => {
  const { runner, schedule } = await fixture();
  const session = createSession({ workspace_id: "default", created_by: principal.principal_id });
  const now = new Date().toISOString();
  const legacy = saveUserScheduleRun({ run_id: "legacy-lifecycle", schedule_id: schedule.schedule_id, workspace_id: "default", scheduled_for: now,
    session_id: session.session_id, assistant_message_id: null, status: "completed", started_at: now, finished_at: now, error_code: null, error_message: null });
  session.metadata = { ...session.metadata, schedule_invocation: true, schedule_id: schedule.schedule_id, schedule_run_id: legacy.run_id,
    conversation_provider_connection_id: "original-provider", conversation_model: "original-model" };
  saveSession(session); checkpoint(session);
  try {
    const policy = scheduledConversationPolicy(session, { sessionId: session.session_id, resumeLatestUser: true, onDelta: () => {} })!;
    assert.equal(policy.input.providerConnectionId, "original-provider");
    assert.equal(policy.input.model, "original-model");
    const imported = getScheduleExecution("default", legacy.run_id)!;
    assert.equal(imported.run.session_id, session.session_id);
    assert.equal(imported.run.status, "recovery_required");
    assert.equal(imported.phase, "observing");
    scheduledConversationPolicy(session, { sessionId: session.session_id, resumeLatestUser: true, onDelta: () => {} });
    assert.equal(listUserScheduleRuns("default", schedule.schedule_id).length, 2);
    session.metadata.schedule_run_id = "forged-lineage";
    assert.throws(() => scheduledConversationPolicy(session, { sessionId: session.session_id, onDelta: () => {} }), { code: "schedule_execution_scope_invalid" });
  } finally { runner.stop(); }
});

test("a resumable failure and an orphaned in-progress checkpoint remain recoverable", async () => {
  for (const status of ["resumable", "in_progress"] as const) {
    const { runner, session, entry } = await fixture();
    checkpoint(session, status);
    session.status = status === "resumable" ? "failed" : "running"; saveSession(session, { recovery: true });
    try {
      assert.equal(scheduledExecutionStatus(entry), "recovery_required");
      runner.reconcileSession(session.session_id);
      assert.equal(getScheduleExecution("default", entry.run.run_id)?.phase, "observing");
    } finally { runner.stop(); }
  }
});

test("automatic continuation rechecks authority before another attempt", async () => {
  const { runner, session } = await fixture();
  checkpoint(session);
  let calls = 0;
  const coordinator = createConversationTurnCoordinator({ runAttempt: async input => {
    calls++;
    upsertWorkspaceMember({ workspaceId: "default", principal, role: "operator", status: "revoked" });
    return { automatic_resume: true, next_input: { ...input, resumeLatestUser: true, automaticResume: true } };
  }, requiredBoundary: () => "control-plane-in-process", workerDispatcher: () => null,
  captureCoordination: () => {}, consumeCoordination: async input => answer(input), afterTurn: () => {} });
  try {
    await assert.rejects(coordinator.streamSessionConversationTurn({ sessionId: session.session_id, resumeLatestUser: true, onDelta: () => {} }), { code: "schedule_authorization_revoked" });
    assert.equal(calls, 1);
  } finally { runner.stop(); }
});

test("a resumed turn synchronizes interruption and final evidence without a timer scan", async () => {
  const { runner, session, schedule, entry } = await fixture();
  let saved = checkpoint(session);
  session.status = "failed"; saveSession(session, { recovery: true }); runner.reconcileSession(session.session_id);
  const dispatch = async (input: ConversationStreamTurnInput) => {
    saved = beginTaskCheckpoint({ session: getSession(input.sessionId)!, sourceUserMessageId: saved.source_user_message_id, resumeFrom: saved });
    const current = getSession(input.sessionId)!;
    current.status = "draft"; saveSession(current, { recovery: true });
    current.status = "running"; saveSession(current);
    await input.onStarted?.({ userMessage: createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "resume" } }),
      providerConnectionId: null, model: null, checkpointId: saved.checkpoint_id });
    assert.equal(getScheduleExecution("default", entry.run.run_id)?.run.status, "running");
    const result = answer(input);
    transitionTaskCheckpoint(saved, { status: "completed", reason: "turn_completed", sourceAssistantMessageId: result.assistantMessage.message_id });
    return result;
  };
  const coordinator = createConversationTurnCoordinator({ runAttempt: dispatch, requiredBoundary: () => "control-plane-in-process", workerDispatcher: () => null,
    captureCoordination: () => {}, consumeCoordination: dispatch, afterTurn: () => {}, onScheduledTurnStateChanged: id => runner.reconcileSession(id) });
  try {
    const result = await coordinator.streamSessionConversationTurn({ sessionId: session.session_id, resumeLatestUser: true, onDelta: () => {} });
    const final = listUserScheduleRuns("default", schedule.schedule_id)[0]!;
    assert.equal(final.run_id, entry.run.run_id);
    assert.equal(final.status, "completed");
    assert.equal(final.assistant_message_id, result.assistantMessage.message_id);
    assert.equal(listNotifications("default", "active").filter(item => item.kind === "schedule_completed").length, 1);
  } finally { runner.stop(); }
});

for (const interruption of ["truncated", "interrupted", "cancelled", "deleted"] as const) test(`real HTTP ${interruption} scheduled work retains its lifecycle`, async () => {
  resetTestRoot();
  upsertProviderConnection({ connection_id: "lifecycle-provider", name: "Lifecycle fixture", agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["lifecycle-model"], default_model: "lifecycle-model", max_continuation_rounds: 0,
    credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "test-key", status: "active", metadata: {} });
  recordProviderConnectionVerification("lifecycle-provider", { status: "verified", tested_at: new Date().toISOString(), model: "lifecycle-model", detail: "fixture", duration_ms: 0,
    capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
  let finish = false, calls = 0;
  const server = await startTestServer({ conversation: { fetchImpl: async (_url, init) => {
    calls++;
    if (!finish && ["interrupted", "cancelled"].includes(interruption)) {
      await new Promise<never>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    const body = JSON.parse(String(init?.body || "{}"));
    const content = finish ? "PHASE_TWO_OK" : "Partial saved progress.", finish_reason = finish ? "stop" : "length";
    return body.stream ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason }], usage: { prompt_tokens: 10, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason }], usage: { prompt_tokens: 10, completion_tokens: 10 } }), { headers: { "content-type": "application/json" } });
  } } });
  const waitFor = async (url: string, status: string) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const run = (await getJson(url)).body.items[0];
      if (run?.status === status) return run;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail(`Timed out waiting for ${status}: ${JSON.stringify((await getJson(url)).body)}`);
  };
  try {
    const created = await postJson(`${server.baseUrl}/api/schedules`, { name: "Recovery integration", prompt: "Respond exactly PHASE_TWO_OK.", timezone: "UTC",
      autonomy_mode: "review_first", provider_connection_id: "lifecycle-provider", model: "lifecycle-model", recurrence: { kind: "interval", interval_minutes: 60 } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const url = `${server.baseUrl}/api/schedules/${created.body.schedule_id}`;
    const accepted = await postJson(`${url}/run`, {}, { "Idempotency-Key": "lifecycle-e2e" }); assert.equal(accepted.status, 202);
    if (["interrupted", "cancelled"].includes(interruption)) {
      const deadline = Date.now() + 5_000;
      while (!calls && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(calls, 1);
      const active = (await getJson(`${url}/runs`)).body.items[0];
      const stopped = await postJson(interruption === "cancelled" ? `${url}/runs/${accepted.body.run_id}/cancel`
        : `${server.baseUrl}/api/sessions/${active.session_id}/conversation/interrupt`, { request_id: accepted.body.run_id });
      assert.ok([200, 202].includes(stopped.status), JSON.stringify(stopped.body));
      if (interruption === "cancelled") {
        const cancelled = await waitFor(`${url}/runs`, "cancelled");
        assert.ok(cancelled.cancel_requested_at); assert.ok(cancelled.finished_at);
        const saved = getLatestTaskCheckpoint(active.session_id, "default")!;
        assert.equal(saved.status, "superseded");
        assert.equal((await postJson(`${server.baseUrl}/api/sessions/${active.session_id}/checkpoints/${saved.checkpoint_id}/resume`, {})).status, 409);
        assert.equal((await postJson(`${url}/runs/${cancelled.run_id}/cancel`, {})).body.cancel_requested_at, cancelled.cancel_requested_at);
        assert.equal((await getJson(`${url}/runs/${cancelled.run_id}`)).body.status, "cancelled");
        assert.equal(calls, 1);
        return;
      }
    }
    const interrupted = await waitFor(`${url}/runs`, "recovery_required");
    const firstCheckpoint = getLatestTaskCheckpoint(interrupted.session_id, "default")!;
    assert.equal(firstCheckpoint.status, "resumable");
    if (interruption === "deleted") {
      assert.equal((await fetch(url, { method: "DELETE" })).status, 204);
      assert.equal((await postJson(`${url}/run`, {})).status, 404);
    }
    finish = true;
    const resumed = await postJson(`${server.baseUrl}/api/sessions/${interrupted.session_id}/checkpoints/${firstCheckpoint.checkpoint_id}/resume`, { request_id: "lifecycle-resume" });
    assert.equal(resumed.status, 202, JSON.stringify(resumed.body));
    const completed = await waitFor(`${url}/runs`, "completed");
    assert.equal(completed.run_id, accepted.body.run_id);
    assert.equal(completed.session_id, interrupted.session_id);
    assert.notEqual(completed.assistant_message_id, interrupted.assistant_message_id);
    assert.equal(getLatestTaskCheckpoint(interrupted.session_id, "default")?.status, "completed");
    assert.equal((await getJson(`${url}/runs`)).body.items.length, 1);
    assert.equal(getUserSchedule("default", created.body.schedule_id)?.last_run_status, interruption === "deleted" ? undefined : "completed");
    const repeated = await postJson(`${server.baseUrl}/api/sessions/${interrupted.session_id}/checkpoints/${firstCheckpoint.checkpoint_id}/resume`, { request_id: "lifecycle-resume" });
    assert.equal(repeated.status, 409);
    assert.equal(calls, 2);
  } finally { await server.close(); }
});
