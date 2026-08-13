import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.js";
import { completeConversationAction, getConversationAction, listConversationActions } from "../src/conversation-action-store.js";
import { listConversationEvents } from "../src/conversation-event-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { archiveSession, createSession, getSession, saveSession } from "../src/session-store.js";
import {
  beginTaskCheckpoint,
  getLatestTaskCheckpoint,
  getTaskCheckpointSessionAggregate,
  listTaskCheckpoints,
  markInterruptedCheckpointsForRecovery,
  transitionTaskCheckpoint,
  updateTaskCheckpointLongTaskRuntime,
} from "../src/task-checkpoint-store.js";
import {
  activeLongTaskElapsedMs,
  pauseLongTaskRuntimeBudget,
  resetLongTaskBudgetClocksForTest,
} from "../src/long-task-budget-clock.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

test("Task checkpoints enforce bounded mode-aware resume transitions", () => {
  resetTestRoot();
  const assisted = createSession({
    initial_message: "Continue a long task",
    autonomy_mode: "assisted",
    created_by: "checkpoint-user",
  });
  const assistedUser = createSessionMessage({
    session_id: assisted.session_id,
    role: "user",
    kind: "text",
    content: { text: "Continue a long task" },
  });
  const started = beginTaskCheckpoint({ session: assisted, sourceUserMessageId: assistedUser.message_id });
  assert.equal(started.status, "in_progress");
  assert.equal(started.auto_resume_eligible, true);
  const interrupted = transitionTaskCheckpoint(started, {
    status: "resumable",
    reason: "provider_interrupted",
    progressSummary: "Completed the first section.",
    nextAction: "Continue with the second section.",
  });
  const automaticallyResumed = beginTaskCheckpoint({
    session: assisted,
    sourceUserMessageId: assistedUser.message_id,
    resumeFrom: interrupted,
    automaticResume: true,
  });
  assert.equal(automaticallyResumed.reason, "automatic_resume");
  assert.equal(automaticallyResumed.resume_attempts, 1);
  assert.notEqual(automaticallyResumed.checkpoint_id, interrupted.checkpoint_id);
  assert.equal(automaticallyResumed.resume_from_checkpoint_id, interrupted.checkpoint_id);
  const resumeChain = listTaskCheckpoints(assisted.session_id);
  assert.equal(resumeChain.find((item) => item.checkpoint_id === interrupted.checkpoint_id)?.status, "superseded");

  const reviewFirst = createSession({
    initial_message: "Wait for review",
    autonomy_mode: "review_first",
    created_by: "checkpoint-user",
  });
  const reviewUser = createSessionMessage({
    session_id: reviewFirst.session_id,
    role: "user",
    kind: "text",
    content: { text: "Wait for review" },
  });
  const reviewStarted = beginTaskCheckpoint({ session: reviewFirst, sourceUserMessageId: reviewUser.message_id });
  assert.equal(reviewStarted.auto_resume_eligible, false);

  const autopilot = createSession({
    initial_message: "Run autonomously",
    autonomy_mode: "autopilot",
    created_by: "checkpoint-user",
  });
  const autopilotUser = createSessionMessage({
    session_id: autopilot.session_id,
    role: "user",
    kind: "text",
    content: { text: "Run autonomously" },
  });
  beginTaskCheckpoint({ session: autopilot, sourceUserMessageId: autopilotUser.message_id });
  const recovered = markInterruptedCheckpointsForRecovery();
  const recoveredAutopilot = recovered.find((checkpoint) => checkpoint.session_id === autopilot.session_id);
  assert.equal(recoveredAutopilot?.status, "resumable");
  assert.equal(recoveredAutopilot?.reason, "server_restart");
  assert.equal(recoveredAutopilot?.auto_resume_eligible, true);
});

test("Task checkpoint resume lineage inherits cumulative runtime without double-counting aggregate evidence", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Resume one cumulative task", created_by: "checkpoint-user" });
  const user = createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "Run, pause, then resume." },
  });
  const started = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  const accounted = updateTaskCheckpointLongTaskRuntime(started, {
    ...started.long_task_runtime,
    elapsed_ms: 2_500,
    cumulative_input_tokens: 120,
    cumulative_reported_input_tokens: 120,
    input_token_accounting: "reported",
    cumulative_output_tokens: 30,
    cumulative_total_tokens: 150,
    cumulative_tool_rounds: 4,
  });
  const resumable = transitionTaskCheckpoint(accounted, {
    status: "resumable",
    reason: "provider_interrupted",
  });
  const resumed = beginTaskCheckpoint({
    session,
    sourceUserMessageId: user.message_id,
    resumeFrom: resumable,
  });
  assert.equal(resumed.long_task_runtime.elapsed_ms, resumable.long_task_runtime.elapsed_ms);
  assert.equal(resumed.long_task_runtime.cumulative_total_tokens, 150);
  assert.equal(resumed.long_task_runtime.cumulative_tool_rounds, 4);

  const aggregate = getTaskCheckpointSessionAggregate(session.session_id);
  assert.equal(aggregate?.checkpoint_count, 2);
  assert.equal(aggregate?.cumulative_input_tokens, 120);
  assert.equal(aggregate?.cumulative_total_tokens, 150);
  assert.equal(aggregate?.tool_rounds, 4);
  assert.equal(aggregate?.resume_attempts, 1);
});

test("Long-task wall-time budget freezes while a checkpoint waits and resumes from the frozen value", () => {
  resetLongTaskBudgetClocksForTest();
  const checkpoint = {
    checkpoint_id: "taskcp_budget_pause",
    status: "in_progress",
    long_task_runtime: { elapsed_ms: 700 },
  } as Parameters<typeof activeLongTaskElapsedMs>[0];
  assert.equal(activeLongTaskElapsedMs(checkpoint, 1_000_000_000n), 700);
  assert.equal(activeLongTaskElapsedMs(checkpoint, 1_400_000_000n), 1_100);
  const frozen = pauseLongTaskRuntimeBudget(checkpoint, 1_650_000_000n);
  assert.equal(frozen.elapsed_ms, 1_350);
  assert.equal(activeLongTaskElapsedMs({
    ...checkpoint,
    status: "resumable",
    long_task_runtime: frozen,
  }, 9_000_000_000n), 1_350);
  assert.equal(activeLongTaskElapsedMs({
    ...checkpoint,
    checkpoint_id: "taskcp_budget_resume_child",
    long_task_runtime: frozen,
  }, 10_000_000_000n), 1_350);
  assert.equal(activeLongTaskElapsedMs({
    ...checkpoint,
    checkpoint_id: "taskcp_budget_resume_child",
    long_task_runtime: frozen,
  }, 10_250_000_000n), 1_600);
  resetLongTaskBudgetClocksForTest();
});

test("Task checkpoint Session aggregate keeps multi-turn token evidence visible", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Aggregate a long task", created_by: "checkpoint-user" });
  const firstUser = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "First turn" } });
  const first = beginTaskCheckpoint({ session, sourceUserMessageId: firstUser.message_id });
  updateTaskCheckpointLongTaskRuntime(first, {
    ...first.long_task_runtime,
    cumulative_input_tokens: 1_100_000,
    cumulative_reported_input_tokens: 1_100_000,
    cumulative_output_tokens: 2_000,
    cumulative_total_tokens: 1_102_000,
    cumulative_tool_rounds: 14,
    max_compaction_count: 2,
    input_token_accounting: "reported",
  });
  transitionTaskCheckpoint(getLatestTaskCheckpoint(session.session_id)!, { status: "completed", reason: "turn_completed" });
  const secondUser = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Second turn" } });
  const second = beginTaskCheckpoint({ session, sourceUserMessageId: secondUser.message_id });
  updateTaskCheckpointLongTaskRuntime(second, {
    ...second.long_task_runtime,
    cumulative_input_tokens: 250_000,
    cumulative_reported_input_tokens: 250_000,
    cumulative_output_tokens: 1_000,
    cumulative_total_tokens: 251_000,
    cumulative_tool_rounds: 5,
    max_compaction_count: 3,
    input_token_accounting: "reported",
  });
  createSessionMessage({
    session_id: session.session_id,
    role: "orchestrator",
    kind: "text",
    content: { text: "First provider result", response_source: "provider", tool_rounds: 14, compaction_count: 2 },
  });
  createSessionMessage({
    session_id: session.session_id,
    role: "orchestrator",
    kind: "text",
    content: { text: "Second provider result", response_source: "provider", tool_rounds: 5, compaction_count: 3 },
  });
  const aggregate = getTaskCheckpointSessionAggregate(session.session_id);
  assert.equal(aggregate?.checkpoint_count, 2);
  assert.equal(aggregate?.cumulative_reported_input_tokens, 1_350_000);
  assert.equal(aggregate?.cumulative_total_tokens, 1_353_000);
  assert.equal(aggregate?.input_token_accounting, "reported");
  assert.equal(aggregate?.tool_rounds, 19);
  assert.equal(aggregate?.compaction_count, 3);
  assert.equal(aggregate?.max_turn_attempts, second.long_task_runtime.max_turn_attempts);
});

test("trusted clock lookup bypasses the Provider and completes deterministically", async () => {
  resetTestRoot();
  let providerCalls = 0;
  const app = createApp({
    conversation: {
      fetchImpl: async () => {
        providerCalls += 1;
        throw new Error("The Provider must not run for a trusted clock lookup.");
      },
    },
  });
  const session = createSession({ initial_message: "What time is it right now?", created_by: "clock-test" });
  createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "What time is it right now?" },
  });
  const deltas: string[] = [];
  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    resumeLatestUser: true,
    onDelta: (delta: string) => { deltas.push(delta); },
  });
  assert.equal(providerCalls, 0);
  assert.match(deltas.join(""), /^It is \d{2}:\d{2}:\d{2} on \d{4}-\d{2}-\d{2} in /u);
  assert.equal(result.providerEvidence?.capability_projection?.profile, "clock_lookup");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
  assert.equal(listConversationActions(session.session_id).some((action) => action.tool_name === "system_clock_read"), true);
});

test("an exhausted resumable checkpoint cannot be persisted as in progress", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Respect the durable budget", created_by: "checkpoint-user" });
  const user = createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "Continue only if budget remains." },
  });
  const started = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  const exhausted = updateTaskCheckpointLongTaskRuntime(started, {
    ...started.long_task_runtime,
    elapsed_ms: started.long_task_runtime.max_wall_time_ms,
    exhausted: true,
    exhausted_reason: "wall_time",
  });
  const resumable = transitionTaskCheckpoint(exhausted, {
    status: "resumable",
    reason: "provider_interrupted",
  });
  assert.throws(
    () => beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id, resumeFrom: resumable }),
    (error: unknown) => (error as { code?: string }).code === "long_task_budget_exhausted",
  );
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "resumable");
});

test("Control Plane recovery preserves the Desktop capability channel for interrupted tool turns", async () => {
  resetTestRoot();
  let streamRound = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "checkpoint-desktop-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    streamRound += 1;
    if (streamRound === 1) {
      return new Response([
        `data: ${JSON.stringify({ type: "message_start", message: { model: "checkpoint-desktop-model", usage: { input_tokens: 4 } } })}\n\n`,
        `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "recovered-desktop-open", name: "desktop_application_open", input: { application_name: "Notepad" } } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response([
      `data: ${JSON.stringify({ type: "message_start", message: { model: "checkpoint-desktop-model", usage: { input_tokens: 5 } } })}\n\n`,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Recovered through the reattached Desktop capability." } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const connection = upsertProviderConnection({
    connection_id: "checkpoint-desktop-provider",
    name: "Checkpoint Desktop Provider",
    agent_runtime: "glm",
    provider: "anthropic-compatible",
    protocol: "anthropic-messages",
    base_url: "https://checkpoint-desktop.example",
    models: ["checkpoint-desktop-model"],
    default_model: "checkpoint-desktop-model",
    credential_source: "managed",
    api_key: "checkpoint-desktop-secret",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "checkpoint-desktop-model",
  });
  const app = createApp({ conversation: { fetchImpl: providerFetch } });
  const session = createSession({
    initial_message: "recover a Desktop tool turn",
    autonomy_mode: "autopilot",
    provider_connection_id: connection.connection_id,
    model: "checkpoint-desktop-model",
  });
  const user = createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "recover a Desktop tool turn" },
  });
  const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  let desktopRequests = 0;
  app.locals.setConversationDesktopCapabilityHandler(async (request: { session_id: string; action_id: string }) => {
    desktopRequests += 1;
    const action = getConversationAction(request.session_id, request.action_id);
    assert.ok(action);
    completeConversationAction({ action, result: { ok: true, application_name: "Notepad" } });
  });

  const recovery = await app.locals.recoverConversationCheckpoints();

  assert.equal(desktopRequests, 1);
  assert.equal(recovery.results.find((item: { checkpoint_id: string }) => item.checkpoint_id === checkpoint.checkpoint_id)?.status, "resumed");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
  assert.ok(listSessionMessages(session.session_id).some((message) =>
    message.role === "orchestrator" &&
    /reattached Desktop capability/u.test(String(message.content.text || ""))
  ));
});

test("Workspace runtime interruption stops the Provider loop until an explicit Continue", async () => {
  resetTestRoot();
  let conversationRound = 0;
  const executedCallIds: string[] = [];
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "workspace-interruption-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (!Array.isArray(body.tools)) {
      return new Response(JSON.stringify({
        model: "workspace-interruption-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "No durable memory update." }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    conversationRound += 1;
    if (conversationRound === 1) {
      return new Response([
        `data: ${JSON.stringify({ type: "message_start", message: { model: "workspace-interruption-model", usage: { input_tokens: 5 } } })}\n\n`,
        `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "interrupted-command", name: "workspace_run_command", input: { command: "node", args: ["long.js"], idempotency_key: "long-command" } } })}\n\n`,
        `data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "must-not-run", name: "workspace_run_command", input: { command: "node", args: ["second.js"], idempotency_key: "second-command" } } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (conversationRound === 2) {
      return new Response([
        `data: ${JSON.stringify({ type: "message_start", message: { model: "workspace-interruption-model", usage: { input_tokens: 6 } } })}\n\n`,
        `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "replacement-command", name: "workspace_run_command", input: { command: "node", args: ["replacement.js"], idempotency_key: "replacement-command" } } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response([
      `data: ${JSON.stringify({ type: "message_start", message: { model: "workspace-interruption-model", usage: { input_tokens: 7 } } })}\n\n`,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Replacement command completed and was verified." } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const connection = upsertProviderConnection({
    connection_id: "workspace-interruption-provider",
    name: "Workspace Interruption Provider",
    agent_runtime: "glm",
    provider: "anthropic-compatible",
    protocol: "anthropic-messages",
    base_url: "https://workspace-interruption.example",
    models: ["workspace-interruption-model"],
    default_model: "workspace-interruption-model",
    credential_source: "managed",
    api_key: "workspace-interruption-secret",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "workspace-interruption-model",
  });
  const app = createApp({
    conversation: {
      fetchImpl: providerFetch,
      toolExecutor: async ({ call }) => {
        executedCallIds.push(call.id);
        if (call.id === "interrupted-command") {
          return {
            tool_call_id: call.id,
            tool_name: call.name,
            action_id: "action-interrupted-command",
            is_error: true,
            content: {
              ok: false,
              code: "workspace_runtime_interrupted",
              exit_code: 137,
              message: "The Docker container stopped during execution.",
            },
          };
        }
        return {
          tool_call_id: call.id,
          tool_name: call.name,
          action_id: `action-${call.id}`,
          is_error: false,
          content: { ok: true, exit_code: 0, stdout: "DOCKER_RECOVERY_SUCCEEDED" },
        };
      },
    },
  });
  const session = createSession({
    title: "Workspace interruption recovery",
    autonomy_mode: "autopilot",
    provider_connection_id: connection.connection_id,
    model: "workspace-interruption-model",
  });
  const firstDeltas: string[] = [];
  await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: "Run the long command and verify its output.",
    onDelta: (delta: string) => { firstDeltas.push(delta); },
  });

  assert.deepEqual(executedCallIds, ["interrupted-command"]);
  assert.equal(conversationRound, 1);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "resumable");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.reason, "workspace_interrupted");
  assert.equal(getSession(session.session_id)?.status, "waiting_human");
  assert.match(firstDeltas.join(""), /persisted checkpoint/iu);

  const recovery = await app.locals.recoverConversationCheckpoints();
  assert.equal(recovery.results.some((item: { status: string }) => item.status === "deferred"), true);
  assert.equal(conversationRound, 1);
  assert.deepEqual(executedCallIds, ["interrupted-command"]);

  await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: "Continue from the persisted checkpoint, replace the interrupted command, and verify the result.",
    automaticResume: false,
    onDelta: () => {},
  });
  assert.equal(conversationRound, 3);
  assert.deepEqual(executedCallIds, ["interrupted-command", "replacement-command"]);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.resume_attempts, 1);
  assert.ok(listSessionMessages(session.session_id).some((message) =>
    message.role === "user" &&
    /replace the interrupted command/u.test(String(message.content.text || ""))
  ));
  assert.ok(listSessionMessages(session.session_id).some((message) =>
    /Replacement command completed/u.test(String(message.content.text || ""))
  ));
});

test("Autopilot and Assisted continue across safe checkpoints while Review First defers", async () => {
  resetTestRoot();
  const calls = new Map<string, number>();
  let releaseReviewResume!: () => void;
  const reviewResumeGate = new Promise<void>((resolve) => { releaseReviewResume = resolve; });
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "checkpoint-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const serializedMessages = JSON.stringify(body.messages || []);
    const key = serializedMessages.includes("exhaust checkpoint task")
      ? "exhaust"
      : serializedMessages.includes("budget checkpoint task")
        ? "budget"
      : serializedMessages.includes("timeout checkpoint task")
        ? "timeout"
      : serializedMessages.includes("transient auth checkpoint task")
        ? "transient_auth"
      : serializedMessages.includes("review_first checkpoint task")
        ? "review_first"
      : serializedMessages.includes("assisted checkpoint task")
        ? "assisted"
        : "autopilot";
    const call = (calls.get(key) || 0) + 1;
    calls.set(key, call);
    if (key === "review_first" && call === 2) await reviewResumeGate;
    if (key === "timeout") {
      throw Object.assign(
        new Error("Provider did not return a response within 90 seconds (provider.example)."),
        { code: "conversation_provider_timeout", timeout_ms: 90_000, target_host: "provider.example" },
      );
    }
    if (key === "transient_auth") {
      if (call === 1) {
        return new Response([
          `data: ${JSON.stringify({ type: "message_start", message: { model: "checkpoint-model", usage: { input_tokens: 4 } } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "transient_auth_host", name: "system_host_info", input: {} } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (call === 2) {
        return new Response(JSON.stringify({ error: "temporary upstream authorization failure" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      if (call === 3) {
        assert.match(serializedMessages, /checkpoint_evidence/u);
        assert.match(serializedMessages, /system_host_info/u);
        return new Response([
          `data: ${JSON.stringify({ type: "message_start", message: { model: "checkpoint-model", usage: { input_tokens: 4 } } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "transient_auth_host_repeated", name: "system_host_info", input: {} } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response([
        `data: ${JSON.stringify({ type: "message_start", message: { model: "checkpoint-model", usage: { input_tokens: 4 } } })}\n\n`,
        `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Recovered after the transient provider authorization failure." } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const text = key === "exhaust" || key === "budget" ? `Segment ${call}. ` : call === 1 ? "Phase one. " : "Phase two complete.";
    const reason = key === "exhaust" || key === "budget" || call === 1 ? "max_tokens" : "end_turn";
    return new Response([
      `data: ${JSON.stringify({ type: "message_start", message: { model: "checkpoint-model", usage: { input_tokens: 4 } } })}\n\n`,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 3 } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const app = createApp({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "checkpoint-provider",
      name: "Checkpoint Provider",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://checkpoint.example",
      models: ["checkpoint-model"],
      default_model: "checkpoint-model",
      max_continuation_rounds: 0,
      max_tool_rounds: 32,
      credential_source: "managed",
      api_key: "checkpoint-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/checkpoint-provider/test`, {});

    let reviewSessionId = "";
    let reviewCheckpointId = "";
    for (const mode of ["autopilot", "assisted", "review_first"] as const) {
      const session = createSession({
        initial_message: `${mode} checkpoint task`,
        autonomy_mode: mode,
        provider_connection_id: "checkpoint-provider",
        model: "checkpoint-model",
      });
      const user = createSessionMessage({
        session_id: session.session_id,
        role: "user",
        kind: "text",
        content: { text: `${mode} checkpoint task` },
      });
      const deltas: string[] = [];
      await app.locals.streamConversationTurn({
        sessionId: session.session_id,
        resumeLatestUser: true,
        onDelta: (delta: string) => { deltas.push(delta); },
      });
      const checkpoint = getLatestTaskCheckpoint(session.session_id);
      assert.ok(checkpoint);
      if (mode !== "review_first") {
        assert.equal(checkpoint.status, "completed");
        assert.equal(checkpoint.resume_attempts, 1);
        const attemptRecords = listTaskCheckpoints(session.session_id);
        assert.ok(attemptRecords.some((attempt) =>
          attempt.transitions.some((transition) => transition.reason === "continuation_limit"),
        ));
        assert.ok(checkpoint.transitions.some((transition) => transition.reason === "automatic_resume"));
        assert.equal(deltas.join(""), "Phase one. Phase two complete.");
        assert.ok(checkpoint.route_profile);
        const lineageProfiles = listTaskCheckpoints(session.session_id)
          .map((attempt) => attempt.route_profile)
          .filter((profile) => profile !== null);
        assert.ok(lineageProfiles.length >= 2);
        assert.equal(new Set(lineageProfiles.map((profile) => profile!.created_at)).size, 1,
          "automatic resume reuses the original Turn route/profile snapshot");
        assert.equal(new Set(lineageProfiles.map((profile) => profile!.source_user_message_id)).size, 1);
      } else {
        assert.equal(checkpoint.status, "resumable");
        assert.equal(checkpoint.resume_attempts, 0);
        assert.equal(deltas.join(""), "Phase one. ");
        reviewSessionId = session.session_id;
        reviewCheckpointId = checkpoint.checkpoint_id;
      }
      assert.equal(checkpoint.source_user_message_id, user.message_id);
      assert.equal(checkpoint.long_task_runtime.schema_version, 1);
      assert.ok(checkpoint.long_task_runtime.turn_attempts >= 1);
      assert.ok(checkpoint.long_task_runtime.cumulative_total_tokens >= 0);
      assert.ok(listSessionMessages(session.session_id).some(
        (message) => message.role === "orchestrator" && message.kind === "text",
      ));
    }

    const checkpointList = await getJson(
      `${server.baseUrl}/api/sessions/${reviewSessionId}/checkpoints`,
    );
    const checkpointLatest = await getJson(
      `${server.baseUrl}/api/sessions/${reviewSessionId}/checkpoints/latest`,
    );
    assert.equal(checkpointList.status, 200);
    assert.equal(checkpointLatest.body.checkpoint_id, reviewCheckpointId);
    const manualResume = await postJson(
      `${server.baseUrl}/api/sessions/${reviewSessionId}/checkpoints/${reviewCheckpointId}/resume`,
      { request_id: "manual-checkpoint-resume" },
    );
    assert.equal(manualResume.status, 202);
    assert.deepEqual(manualResume.body, {
      accepted: true,
      request_id: "manual-checkpoint-resume",
      session_id: reviewSessionId,
      checkpoint_id: reviewCheckpointId,
    });
    const duplicateResume = await postJson(
      `${server.baseUrl}/api/sessions/${reviewSessionId}/checkpoints/${reviewCheckpointId}/resume`,
      { request_id: "duplicate-checkpoint-resume" },
    );
    assert.equal(duplicateResume.status, 409);
    assert.equal(duplicateResume.body.code, "conversation_turn_in_progress");
    assert.equal(getLatestTaskCheckpoint(reviewSessionId)?.status, "in_progress");

    releaseReviewResume();
    const resumeDeadline = Date.now() + 5_000;
    while (getLatestTaskCheckpoint(reviewSessionId)?.status !== "completed" && Date.now() < resumeDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const completedManualResume = getLatestTaskCheckpoint(reviewSessionId);
    assert.equal(completedManualResume?.status, "completed");
    assert.equal(completedManualResume?.reason, "turn_completed");
    assert.equal(completedManualResume?.resume_attempts, 1);
    const manualResumeEvents = listConversationEvents({
      workspaceId: "default",
      sessionId: reviewSessionId,
    }).filter((event) => event.payload.request_id === "manual-checkpoint-resume");
    const manualResumeEventTypes = manualResumeEvents.map((event) => event.type);
    assert.equal(manualResumeEventTypes[0], "conversation.phase");
    assert.ok(manualResumeEventTypes.indexOf("conversation.started") > 0);
    assert.ok(manualResumeEventTypes.indexOf("conversation.delta") > manualResumeEventTypes.indexOf("conversation.started"));
    assert.equal(manualResumeEventTypes.at(-1), "conversation.completed");

    const interruptedSession = createSession({
      initial_message: "autopilot recovery checkpoint task",
      autonomy_mode: "autopilot",
      provider_connection_id: "checkpoint-provider",
      model: "checkpoint-model",
    });
    const interruptedUser = createSessionMessage({
      session_id: interruptedSession.session_id,
      role: "user",
      kind: "text",
      content: { text: "autopilot recovery checkpoint task" },
    });
    beginTaskCheckpoint({
      session: interruptedSession,
      sourceUserMessageId: interruptedUser.message_id,
    });
    const archivedSession = createSession({
      initial_message: "archived recovery checkpoint task",
      autonomy_mode: "autopilot",
      provider_connection_id: "checkpoint-provider",
      model: "checkpoint-model",
    });
    const archivedUser = createSessionMessage({
      session_id: archivedSession.session_id,
      role: "user",
      kind: "text",
      content: { text: "archived recovery checkpoint task" },
    });
    const archivedCheckpoint = beginTaskCheckpoint({
      session: archivedSession,
      sourceUserMessageId: archivedUser.message_id,
    });
    archiveSession(archivedSession.session_id, "checkpoint-test", "Do not resume archived work.");
    const recovery = await app.locals.recoverConversationCheckpoints();
    assert.equal(recovery.recovered, 2);
    assert.equal(recovery.results.find((item: { checkpoint_id: string; status: string }) => item.checkpoint_id === archivedCheckpoint.checkpoint_id)?.status, "deferred");
    assert.equal(recovery.results.find((item: { checkpoint_id: string; status: string }) => item.checkpoint_id !== archivedCheckpoint.checkpoint_id)?.status, "resumed");
    assert.equal(getLatestTaskCheckpoint(interruptedSession.session_id)?.status, "completed");

    const exhaustedSession = createSession({
      initial_message: "autopilot exhaust checkpoint task",
      autonomy_mode: "autopilot",
      provider_connection_id: "checkpoint-provider",
      model: "checkpoint-model",
    });
    createSessionMessage({
      session_id: exhaustedSession.session_id,
      role: "user",
      kind: "text",
      content: { text: "autopilot exhaust checkpoint task" },
    });
    await app.locals.streamConversationTurn({
      sessionId: exhaustedSession.session_id,
      resumeLatestUser: true,
      onDelta: () => {},
    });
    const exhausted = getLatestTaskCheckpoint(exhaustedSession.session_id);
    assert.equal(calls.get("exhaust"), 9);
    assert.equal(exhausted?.status, "failed");
    assert.equal(exhausted?.reason, "resume_limit");
    assert.equal(exhausted?.resume_attempts, 8);

    const budgetSession = createSession({
      initial_message: "assisted budget checkpoint task",
      autonomy_mode: "assisted",
      provider_connection_id: "checkpoint-provider",
      model: "checkpoint-model",
    });
    budgetSession.metadata = {
      ...budgetSession.metadata,
      long_task_budget: {
        max_turn_attempts: 2,
        max_total_tokens: 16_384,
        max_wall_time_ms: 60_000,
      },
    };
    saveSession(budgetSession);
    createSessionMessage({
      session_id: budgetSession.session_id,
      role: "user",
      kind: "text",
      content: { text: "assisted budget checkpoint task" },
    });
    await app.locals.streamConversationTurn({
      sessionId: budgetSession.session_id,
      resumeLatestUser: true,
      onDelta: () => {},
    });
    const budgetCheckpoint = getLatestTaskCheckpoint(budgetSession.session_id);
    assert.equal(calls.get("budget"), 2);
    assert.equal(budgetCheckpoint?.status, "waiting_human");
    assert.equal(budgetCheckpoint?.reason, "budget_limit");
    assert.equal(budgetCheckpoint?.long_task_runtime.exhausted, true);
    assert.equal(budgetCheckpoint?.long_task_runtime.exhausted_reason, "turn_attempts");
    assert.equal(budgetCheckpoint?.long_task_runtime.turn_attempts, 2);

    const transientAuthSession = createSession({
      initial_message: "assisted transient auth checkpoint task",
      autonomy_mode: "assisted",
      provider_connection_id: "checkpoint-provider",
      model: "checkpoint-model",
    });
    createSessionMessage({
      session_id: transientAuthSession.session_id,
      role: "user",
      kind: "text",
      content: { text: "assisted transient auth checkpoint task" },
    });
    const transientAuthDeltas: string[] = [];
    const transientAuthPhases: Array<{ phase: string; summary: string }> = [];
    await app.locals.streamConversationTurn({
      sessionId: transientAuthSession.session_id,
      resumeLatestUser: true,
      onDelta: (delta: string) => { transientAuthDeltas.push(delta); },
      onPhase: (phase: { phase: string; summary: string }) => { transientAuthPhases.push(phase); },
    });
    const transientAuthCheckpoint = getLatestTaskCheckpoint(transientAuthSession.session_id);
    assert.equal(calls.get("transient_auth"), 4);
    assert.equal(transientAuthCheckpoint?.status, "completed");
    assert.equal(transientAuthCheckpoint?.resume_attempts, 1);
    assert.ok(listTaskCheckpoints(transientAuthSession.session_id).some((attempt) =>
      attempt.transitions.some((transition) => transition.reason === "provider_interrupted"),
    ));
    assert.ok(transientAuthCheckpoint?.transitions.some((transition) => transition.reason === "automatic_resume"));
    assert.equal(transientAuthDeltas.join("").includes("Automatically resuming from the persistent checkpoint"), false);
    assert.ok(transientAuthPhases.some((phase) => phase.phase === "retrying" && /Retrying from the checkpoint/u.test(phase.summary)));
    assert.match(transientAuthDeltas.join(""), /Recovered after the transient provider authorization failure/u);
    const recoveredSession = getSession(transientAuthSession.session_id);
    assert.equal(
      (recoveredSession?.metadata.conversation_loop_context_snapshot as Record<string, unknown> | undefined)?.reason,
      "provider_interrupted_with_tool_evidence",
    );
    assert.match(String(transientAuthCheckpoint?.context_summary || ""), /system_host_info/u);
    const hostInfoActions = listConversationActions(transientAuthSession.session_id)
      .filter((action) => action.tool_name === "system_host_info");
    assert.equal(hostInfoActions.length, 1, "a resumed read-only call must reuse the checkpoint action");
    assert.equal(hostInfoActions[0]?.status, "succeeded");

    const timedOutSession = createSession({
      initial_message: "assisted timeout checkpoint task",
      autonomy_mode: "assisted",
      provider_connection_id: "checkpoint-provider",
      model: "checkpoint-model",
    });
    createSessionMessage({
      session_id: timedOutSession.session_id,
      role: "user",
      kind: "text",
      content: { text: "assisted timeout checkpoint task" },
    });
    const timeoutDeltas: string[] = [];
    const timeoutPhases: Array<{ phase: string; summary: string }> = [];
    await app.locals.streamConversationTurn({
      sessionId: timedOutSession.session_id,
      resumeLatestUser: true,
      onDelta: (delta: string) => { timeoutDeltas.push(delta); },
      onPhase: (phase: { phase: string; summary: string }) => { timeoutPhases.push(phase); },
    });
    const timedOutCheckpoint = getLatestTaskCheckpoint(timedOutSession.session_id);
    assert.equal(calls.get("timeout"), 1, "a first-response timeout must not consume automatic retries");
    assert.equal(timedOutCheckpoint?.status, "resumable");
    assert.equal(timedOutCheckpoint?.last_error_code, "conversation_provider_timeout");
    assert.equal(timedOutCheckpoint?.resume_attempts, 0);
    assert.equal(getSession(timedOutSession.session_id)?.status, "waiting_human");
    assert.equal(timeoutPhases.some((phase) => phase.phase === "retrying"), false);
    assert.match(timeoutDeltas.join(""), /did not return a response within 90 seconds/u);
    assert.match(String(timedOutCheckpoint?.next_action || ""), /Retry this response or switch/u);
    const timeoutRecovery = await app.locals.recoverConversationCheckpoints();
    assert.equal(
      timeoutRecovery.results.find((item: { checkpoint_id: string }) =>
        item.checkpoint_id === timedOutCheckpoint?.checkpoint_id
      )?.status,
      "deferred",
    );
    assert.equal(calls.get("timeout"), 1, "restart recovery must also wait for an explicit retry");
  } finally {
    await server.close();
  }
});
