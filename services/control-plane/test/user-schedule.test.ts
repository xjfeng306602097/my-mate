import assert from "node:assert/strict";
import test from "node:test";
import { createNotification, listNotifications } from "../src/notification-store.js";
import { getSession, saveSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import {
  createUserSchedule,
  getUserSchedule,
  listUserSchedules,
  listUserScheduleRuns,
  nextScheduleRunAt,
  saveUserSchedule,
  updateUserSchedule,
} from "../src/user-schedule-store.js";
import { UserScheduleRunner } from "../src/user-schedule-runner.js";
import {
  executeConversationTool,
  getConversationToolDefinitions,
  scheduledConversationToolNames,
} from "../src/conversation-tools.js";
import { createSession } from "../src/session-store.js";
import { ensureWorkspace, upsertWorkspaceMember } from "../src/workspace-store.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";

function seedScheduleProvider(connectionId = "schedule-provider", workspaceId = "default"): void {
  runWithSystemWorkspaceContext(workspaceId, () => {
    upsertProviderConnection({ connection_id: connectionId, name: "Schedule provider", agent_runtime: "codex",
      provider: "fixture", protocol: "openai-compatible", base_url: "https://invalid.example", models: ["model-a", "model-b"],
      default_model: "model-a", credential_source: "managed", api_key: "synthetic-schedule-key", status: "active", metadata: {} });
    for (const model of ["model-a", "model-b"]) recordProviderConnectionVerification(connectionId, {
      status: "verified", tested_at: new Date().toISOString(), detail: "Synthetic schedule fixture", duration_ms: 1, model,
    });
  });
}

function authorizeOwner(workspaceId: string, owner: string): void {
  ensureWorkspace({ workspaceId, name: workspaceId, createdBy: owner });
  upsertWorkspaceMember({ workspaceId, principal: { principal_id: owner, display_name: owner, principal_type: "user" }, role: "operator" });
}

test("timezone-aware cron and interval schedules calculate bounded next runs", () => {
  assert.equal(
    nextScheduleRunAt({
      recurrence: { kind: "cron", expression: "0 9 * * *" },
      timezone: "Asia/Shanghai",
      after: new Date("2026-07-17T00:00:00.000Z"),
    }),
    "2026-07-17T01:00:00.000Z",
  );
  assert.equal(
    nextScheduleRunAt({
      recurrence: { kind: "interval", interval_minutes: 30 },
      timezone: "UTC",
      after: new Date("2026-07-17T00:00:00.000Z"),
    }),
    "2026-07-17T00:30:00.000Z",
  );
  assert.throws(() => nextScheduleRunAt({
    recurrence: { kind: "cron", expression: "not cron" },
    timezone: "UTC",
    after: new Date(),
  }), /SCHEDULE_CRON_INVALID/u);
});

test("explicit invalid schedule Agent selections fail without persisting a fallback", async () => {
  resetTestRoot();
  seedScheduleProvider();
  const params = { workspaceId: "default", name: "Agent selection", prompt: "Use the selected Agent.", timezone: "UTC",
    recurrence: { kind: "interval" as const, interval_minutes: 60 }, createdBy: "schedule-owner", providerConnectionId: "schedule-provider", model: "model-a" };
  assert.throws(() => createUserSchedule({ ...params, agentId: "missing-explicit-agent" }), { code: "agent_not_found" });
  assert.throws(() => createUserSchedule({ ...params, agentId: "default-agent", agentVersion: 999 }), { code: "agent_version_not_found" });
  assert.equal(listUserSchedules("default").length, 0);
  const server = await startTestServer();
  try {
    const response = await postJson(`${server.baseUrl}/api/schedules`, {
      name: params.name, prompt: params.prompt, timezone: params.timezone, recurrence: params.recurrence,
      provider_connection_id: params.providerConnectionId, model: params.model, agent_id: "missing-explicit-agent",
    });
    assert.equal(response.status, 400);
    assert.match(response.body.message, /missing-explicit-agent/u);
    assert.equal(listUserSchedules("default").length, 0);
  } finally { await server.close(); }
});

test("schedule model changes update the persisted binding and actual Runner Session atomically", async () => {
  resetTestRoot();
  seedScheduleProvider();
  authorizeOwner("default", "schedule-owner");
  const original = createUserSchedule({ workspaceId: "default", name: "Model selection", prompt: "Use the selected model.",
    timezone: "UTC", recurrence: { kind: "interval", interval_minutes: 60 }, createdBy: "schedule-owner",
    providerConnectionId: "schedule-provider", model: "model-a" });
  const server = await startTestServer();
  let patched = original;
  try {
    const response = await fetch(`${server.baseUrl}/api/schedules/${original.schedule_id}`, { method: "PATCH",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "model-b" }) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.model, "model-b");
    assert.equal(body.agent_binding_snapshot.model, "model-b");
    patched = getUserSchedule("default", original.schedule_id)!;
  } finally { await server.close(); }
  assert.equal(original.agent_binding_snapshot?.model, "model-a");
  assert.equal(patched.agent_binding_snapshot?.model, "model-b");
  assert.throws(() => updateUserSchedule(patched, { model: "missing-model", name: "Should not persist" }), { code: "agent_model_unavailable" });
  assert.deepEqual(getUserSchedule("default", original.schedule_id), patched);
  seedScheduleProvider("other-workspace-provider", "other-workspace");
  assert.throws(() => updateUserSchedule(patched, { provider_connection_id: "other-workspace-provider" }), { code: "agent_provider_unavailable" });
  assert.deepEqual(getUserSchedule("default", original.schedule_id), patched);
  let observedModel: unknown;
  const runner = new UserScheduleRunner({ turnHandler: async (input) => {
    const session = getSession(input.sessionId)!;
    observedModel = session.metadata.conversation_model;
    session.status = "completed";
    saveSession(session, { recovery: true });
    return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "Model confirmed." } }) };
  } });
  try {
    await runner.runNow(patched);
    await runner.idle();
    assert.equal(observedModel, "model-b");
    assert.equal(listUserScheduleRuns("default", original.schedule_id)[0]?.status, "completed");
  } finally { runner.stop(); }
});

test("schedule metadata edits preserve due time while timing changes and reenable recompute it", () => {
  resetTestRoot();
  const original = createUserSchedule({ workspaceId: "default", name: "Hourly", prompt: "Review progress.", timezone: "UTC",
    recurrence: { kind: "interval", interval_minutes: 60 }, createdBy: "schedule-owner", now: new Date("2026-11-11T00:00:00Z") });
  const editedAt = new Date("2026-11-11T00:59:00Z");
  const renamed = updateUserSchedule(original, { name: "Renamed", prompt: "Updated prompt.", enabled: true,
    timezone: "UTC", recurrence: { kind: "interval", interval_minutes: 60 } }, editedAt);
  assert.equal(renamed.next_run_at, "2026-11-11T01:00:00.000Z");
  const changed = updateUserSchedule(renamed, { recurrence: { kind: "interval", interval_minutes: 30 } }, editedAt);
  assert.equal(changed.next_run_at, "2026-11-11T01:29:00.000Z");
  const disabled = updateUserSchedule(changed, { enabled: false }, editedAt);
  assert.equal(disabled.next_run_at, null);
  const enabled = updateUserSchedule(disabled, { enabled: true }, new Date("2026-11-11T02:00:00Z"));
  assert.equal(enabled.next_run_at, "2026-11-11T02:30:00.000Z");
  const once = createUserSchedule({ workspaceId: "default", name: "One-time", prompt: "Run once.", timezone: "UTC",
    recurrence: { kind: "once", run_at: "2026-11-11T01:00:00Z" }, createdBy: "schedule-owner", now: new Date("2026-11-11T00:00:00Z") });
  assert.equal(updateUserSchedule(once, { name: "Due but renamed" }, new Date("2026-11-11T01:01:00Z")).next_run_at, once.next_run_at);
});

test("Conversation Agent creates and manages a real cron schedule with bounded preauthorization", async () => {
  resetTestRoot();
  seedScheduleProvider();
  const session = createSession({
    initial_message: "Every day at 9 AM review the project",
    created_by: "schedule-user",
    autonomy_mode: "assisted",
    provider_connection_id: "schedule-provider",
    model: "model-a",
  });
  const created = await executeConversationTool({
    session,
    call: {
      id: "schedule-create-tool",
      name: "schedule_create",
      arguments: {
        name: "Daily project review",
        prompt: "Review the project and summarize blockers.",
        cron_expression: "0 9 * * *",
        timezone: "Asia/Shanghai",
        autonomy_mode: "assisted",
      },
    },
  });
  assert.equal(created.is_error, false);
  const schedule = (created.content.schedule || {}) as { schedule_id?: string; next_run_at?: string; provider_connection_id?: string; model?: string };
  assert.ok(schedule.schedule_id);
  assert.ok(schedule.next_run_at);
  assert.equal(schedule.provider_connection_id, "schedule-provider");
  assert.equal(schedule.model, "model-a");

  const listed = await executeConversationTool({
    session,
    call: { id: "schedule-list-tool", name: "schedule_list", arguments: {} },
  });
  assert.equal(listed.content.count, 1);

  const updated = await executeConversationTool({
    session,
    call: {
      id: "schedule-update-tool",
      name: "schedule_update",
      arguments: { schedule_id: schedule.schedule_id, cron_expression: "30 9 * * 1-5" },
    },
  });
  assert.equal(updated.is_error, false);
  assert.equal(((updated.content.schedule as { recurrence?: { expression?: string } }).recurrence?.expression), "30 9 * * 1-5");

  const invalid = await executeConversationTool({
    session,
    call: {
      id: "schedule-invalid-tool",
      name: "schedule_update",
      arguments: { schedule_id: schedule.schedule_id, cron_expression: "not cron" },
    },
  });
  assert.equal(invalid.is_error, true);
  assert.equal(invalid.content.code, "schedule_cron_invalid");

  assert.equal(getConversationToolDefinitions().some((tool) => tool.name === "schedule_create"), true);
  assert.equal(scheduledConversationToolNames("default", "review_first").includes("workspace_apply_operations"), false);
  assert.equal(scheduledConversationToolNames("default", "assisted").includes("workspace_apply_operations"), false);
  assert.equal(scheduledConversationToolNames("default", "autopilot").includes("workspace_apply_operations"), true);
  assert.equal(scheduledConversationToolNames("default", "autopilot").includes("schedule_create"), false);
});

test("due schedules execute through Conversation without a Desktop approval channel", async () => {
  resetTestRoot();
  const clock = new Date("2026-07-17T08:00:00.000Z");
  const schedule = createUserSchedule({
    workspaceId: "default",
    name: "Morning review",
    prompt: "Review the current plan and stop for approval.",
    autonomyMode: "review_first",
    timezone: "Asia/Shanghai",
    recurrence: { kind: "interval", interval_minutes: 60 },
    createdBy: "schedule-owner",
    now: new Date("2026-07-17T06:00:00.000Z"),
  });
  schedule.next_run_at = "2026-07-17T07:00:00.000Z";
  saveUserSchedule(schedule);
  authorizeOwner(schedule.workspace_id, schedule.created_by);
  const runner = new UserScheduleRunner({
    now: () => clock,
    turnHandler: async (input) => {
      assert.equal(input.onDesktopCapability, undefined);
      const session = getSession(input.sessionId)!;
      assert.equal(session.metadata.autonomy_mode, "review_first");
      assert.equal(session.metadata.schedule_invocation, true);
      assert.equal(session.metadata.schedule_id, schedule.schedule_id);
      assert.equal(typeof session.metadata.schedule_run_id, "string");
      session.status = "waiting_human";
      session.metadata = { ...session.metadata, pending_decision: "Approve the reviewed plan." };
      saveSession(session);
      const assistantMessage = createSessionMessage({
        session_id: session.session_id,
        role: "orchestrator",
        kind: "text",
        content: { text: "Plan prepared for review." },
      });
      return { session, assistantMessage };
    },
  });

  await runner.runDue();
  await runner.idle(); runner.stop();
  const runs = listUserScheduleRuns("default", schedule.schedule_id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.status, "waiting_human");
  assert.equal(listUserScheduleRuns("default", schedule.schedule_id).length, 1);
  const notifications = listNotifications("default", "unread");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.kind, "human_input_required");
  assert.equal(notifications[0]?.session_id, runs[0]?.session_id);
});

test("background schedules create Sessions in the persisted Workspace", async () => {
  resetTestRoot();
  const workspaceId = "cron-workspace";
  const schedule = createUserSchedule({
    workspaceId,
    name: "Workspace-bound cron",
    prompt: "Return the workspace id.",
    autonomyMode: "assisted",
    timezone: "UTC",
    recurrence: { kind: "interval", interval_minutes: 60 },
    createdBy: "schedule-owner",
    now: new Date("2026-07-17T06:00:00.000Z"),
  });
  schedule.next_run_at = "2026-07-17T07:00:00.000Z";
  saveUserSchedule(schedule);
  authorizeOwner(schedule.workspace_id, schedule.created_by);
  const runner = new UserScheduleRunner({
    now: () => new Date("2026-07-17T08:00:00.000Z"),
    turnHandler: async (input) => {
      const session = getSession(input.sessionId)!;
      assert.equal(session.workspace_id, workspaceId);
      session.status = "completed";
      saveSession(session, { recovery: true });
      return {
        session,
        assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "Workspace confirmed." } }),
      };
    },
  });
  await runner.runDue(); await runner.idle(); runner.stop();
  const [run] = listUserScheduleRuns(workspaceId, schedule.schedule_id);
  assert.equal(run?.status, "completed");
  const sessionId = run?.session_id;
  assert.ok(sessionId);
  assert.equal(getSession(sessionId)?.workspace_id, workspaceId);
});

test("a real clock-driven scan fires a due one-time schedule without runNow", async () => {
  resetTestRoot();
  let modelTurns = 0;
  authorizeOwner("default", "timer-test");
  const schedule = createUserSchedule({
    workspaceId: "default",
    name: "Clock driven review",
    prompt: "Return CLOCK_TRIGGERED.",
    autonomyMode: "assisted",
    timezone: "UTC",
    recurrence: { kind: "once", run_at: new Date(Date.now() + 120).toISOString() },
    createdBy: "timer-test",
  });
  const runner = new UserScheduleRunner({
    turnHandler: async (input) => {
      modelTurns += 1;
      const session = getSession(input.sessionId)!;
      session.status = "completed";
      saveSession(session, { recovery: true });
      const assistantMessage = createSessionMessage({
        session_id: session.session_id,
        role: "orchestrator",
        kind: "text",
        content: { text: "CLOCK_TRIGGERED" },
      });
      return { session, assistantMessage };
    },
  });
  const fired = await new Promise<boolean>((resolve, reject) => {
    const deadline = setTimeout(() => {
      clearInterval(timer);
      reject(new Error("Clock-driven schedule did not fire."));
    }, 2_000);
    const timer = setInterval(() => {
      void runner.runDue().then((runs) => {
        if (!runs.length) return;
        clearTimeout(deadline);
        clearInterval(timer);
        resolve(true);
      }).catch(reject);
    }, 25);
  });
  assert.equal(fired, true);
  await runner.idle(); runner.stop();
  assert.equal(modelTurns, 1);
  assert.equal(listUserScheduleRuns("default", schedule.schedule_id)[0]?.status, "completed");
});

test("schedule and notification APIs expose durable lifecycle operations", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
    const created = await postJson(`${server.baseUrl}/api/schedules`, {
      name: "One-time review",
      prompt: "Review the release notes.",
      timezone: "Asia/Shanghai",
      recurrence: { kind: "once", run_at: "2027-07-17T09:00:00.000Z" },
      autonomy_mode: "assisted",
    });
    assert.equal(created.status, 201);
    const scheduleId = created.body.schedule_id;
    const listed = await getJson(`${server.baseUrl}/api/schedules`);
    assert.equal(listed.body.items.length, 1);

    const patchedResponse = await fetch(`${server.baseUrl}/api/schedules/${scheduleId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(patchedResponse.status, 200);
    assert.equal((await patchedResponse.json()).enabled, false);

    const notification = createNotification({
      workspace_id: "default",
      kind: "schedule_completed",
      title: "Review completed",
      body: "The scheduled review completed.",
      severity: "success",
      schedule_id: scheduleId,
      schedule_run_id: null,
      session_id: null,
      resource_type: "schedule",
      resource_id: scheduleId,
    });
    const notifications = await getJson(`${server.baseUrl}/api/notifications?status=unread`);
    assert.equal(notifications.body.items[0].notification_id, notification.notification_id);
    const read = await postJson(`${server.baseUrl}/api/notifications/${notification.notification_id}/read`, {});
    assert.equal(read.status, 200);
    assert.ok(read.body.read_at);
    const dismissed = await postJson(`${server.baseUrl}/api/notifications/${notification.notification_id}/dismiss`, {});
    assert.equal(dismissed.status, 200);
    assert.ok(dismissed.body.dismissed_at);

    const deleted = await fetch(`${server.baseUrl}/api/schedules/${scheduleId}`, { method: "DELETE" });
    assert.equal(deleted.status, 204);
  } finally {
    await server.close();
  }
});

test("schedule API preserves invalid trigger error contract", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
    const response = await postJson(`${server.baseUrl}/api/schedules`, {
      name: "Invalid schedule",
      prompt: "Should fail validation.",
      recurrence: { kind: "unsupported" },
    });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, {
      code: "invalid_schedule",
      message: "SCHEDULE_RECURRENCE_INVALID",
    });
  } finally {
    await server.close();
  }
});
