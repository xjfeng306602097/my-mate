import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { checkpointResumeToolHistory, createApp } from "../src/app.js";
import { checkpointSuccessfulDagProposalActions, checkpointSuccessfulWriteActions } from "../src/conversation-checkpoint-evidence.js";
import { isCheckpointReusableReadOnlyTool } from "../src/capability-registry.js";
import { completeConversationAction, createConversationAction, getConversationAction, listConversationActions } from "../src/conversation-action-store.js";
import { listConversationEvents } from "../src/conversation-event-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage, listSessionMessages, saveSessionMessage } from "../src/session-message-store.js";
import { archiveSession, createSession, getSession, saveSession } from "../src/session-store.js";
import {
  beginTaskCheckpoint,
  getLatestTaskCheckpoint,
  getTaskCheckpointSessionAggregate,
  listTaskCheckpoints,
  markInterruptedCheckpointsForRecovery,
  taskCheckpointResumePrompt,
  transitionTaskCheckpoint,
  updateTaskCheckpointContinuation,
  updateTaskCheckpointLongTaskRuntime,
} from "../src/task-checkpoint-store.js";
import {
  activeLongTaskElapsedMs,
  pauseLongTaskRuntimeBudget,
  resetLongTaskBudgetClocksForTest,
} from "../src/long-task-budget-clock.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";
import { streamProviderConversationReply, type ConversationProviderEvidence } from "../src/conversation-provider.js";
import { buildLongTaskRuntimeState } from "../src/conversation-usage-accounting.js";
import { TASK_CHECKPOINTS_DIR } from "../src/config.js";
import { getJsonStorageBackend } from "../src/storage-backend.js";
import type { SessionMessageRecord } from "../src/types.js";

const LEGACY_CLARIFICATION_REASON =
  "The Provider needs additional user input before it can deliver the requested outcome.";
const NORMALIZED_CLARIFICATION_REASON =
  "The Provider completed a clarification response; no structured user action is pending.";

test("resumed task prompts use the current caller allocation rather than historical zero capacity", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Perform the assigned checks.", created_by: "checkpoint-user" });
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text",
    content: { text: "Node execution limits: 0 tool rounds remain." } });
  const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  assert.match(taskCheckpointResumePrompt(checkpoint, { remainingToolRounds: 12 }), /current caller allocation: 12 tool rounds remain/u);
  assert.match(taskCheckpointResumePrompt(checkpoint, { remainingToolRounds: 0 }), /current caller allocation: 0 tool rounds remain/u);
  assert.doesNotMatch(taskCheckpointResumePrompt(checkpoint), /current caller allocation/u);
  assert.equal(listSessionMessages(session.session_id)[0]?.content.text, "Node execution limits: 0 tool rounds remain.");
});

test("delayed startup recovery never marks a newly started live turn as interrupted", async () => {
  resetTestRoot();
  const oldSession = createSession({ initial_message: "old interrupted turn" });
  const oldUser = createSessionMessage({ session_id: oldSession.session_id, role: "user", kind: "text", content: { text: "old turn" } });
  const old = beginTaskCheckpoint({ session: oldSession, sourceUserMessageId: oldUser.message_id });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const cutoff = new Date().toISOString();
  const liveSession = createSession({ initial_message: "new live turn" });
  const liveUser = createSessionMessage({ session_id: liveSession.session_id, role: "user", kind: "text", content: { text: "new turn" } });
  const live = beginTaskCheckpoint({ session: liveSession, sourceUserMessageId: liveUser.message_id });
  const recovered = markInterruptedCheckpointsForRecovery(cutoff);
  assert.ok(recovered.some((checkpoint) => checkpoint.checkpoint_id === old.checkpoint_id));
  assert.equal(recovered.some((checkpoint) => checkpoint.checkpoint_id === live.checkpoint_id), false);
  assert.equal(getLatestTaskCheckpoint(liveSession.session_id)?.status, "in_progress");
  assert.equal(getLatestTaskCheckpoint(liveSession.session_id)?.reason, "turn_started");
});

function seedLegacyClarification(input: { request: string; reply: string }) {
  const session = createSession({ initial_message: input.request, created_by: "checkpoint-user" });
  const userMessage = createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: input.request },
  });
  const assistantMessage = createSessionMessage({
    session_id: session.session_id,
    role: "orchestrator",
    kind: "text",
    content: {
      text: input.reply,
      completion_contract: {
        status: "blocked",
        reason: LEGACY_CLARIFICATION_REASON,
        successful_action_ids: [],
        failed_action_ids: [],
      },
    },
  });
  const started = beginTaskCheckpoint({ session, sourceUserMessageId: userMessage.message_id });
  const providerEvidence = {
    response_source: "provider",
    provider_connection_id: "legacy-clarification-provider",
    provider: "openai-compatible",
    protocol: "openai-compatible",
    model: "legacy-clarification-model",
    requested_model: "legacy-clarification-model",
    response_model: "legacy-clarification-model",
    usage: { input_tokens: null, output_tokens: null },
    finish_reason: "stop",
    continuation_rounds: 0,
    semantic_repair_rounds: 0,
    continuation_limit_reached: false,
    context_compacted: false,
    compaction_count: 0,
    in_loop_compaction_count: 0,
    context_snapshot_id: null,
    context_pressure_peak_tokens: 0,
    active_context_tokens: null,
    pruned_tool_result_count: 0,
    repeated_tool_call_limit_reached: false,
    tool_rounds: 0,
    tool_round_limit_reached: false,
    action_ids: [],
    memory_context_id: null,
    active_skills: [],
    completion_contract: {
      status: "blocked",
      reason: LEGACY_CLARIFICATION_REASON,
      successful_action_ids: [],
      failed_action_ids: [],
    },
  } as ConversationProviderEvidence;
  const waiting = transitionTaskCheckpoint(started, {
    status: "waiting_human",
    reason: "waiting_approval",
    sourceAssistantMessageId: assistantMessage.message_id,
    progressSummary: input.reply,
    nextAction: LEGACY_CLARIFICATION_REASON,
    providerEvidence,
  });
  const waitingSession = saveSession({
    ...session,
    status: "waiting_human",
    updated_at: new Date(Date.now() - 60_000).toISOString(),
    metadata: {
      ...session.metadata,
      pending_decision: LEGACY_CLARIFICATION_REASON,
      latest_orchestrator_intent: "task_completion_blocked",
    },
  });
  return { session: waitingSession, userMessage, assistantMessage, checkpoint: waiting };
}

test("startup completion reconciliation leaves post-cutoff sessions to their live turn", async () => {
  resetTestRoot();
  const contract = { status: "satisfied" as const, reason: "Completed", successful_action_ids: [], failed_action_ids: [] };
  function seedCompletedTurn() {
    const session = saveSession({ ...createSession({ initial_message: "Read-only verification" }),
      metadata: { orchestration_decision: { mode: "direct", requires_dag: false }, open_questions: [] } });
    const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Verify" } });
    const assistant = createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "Verified", completion_contract: contract } });
    const checkpoint = transitionTaskCheckpoint(beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id }), {
      status: "completed", reason: "turn_completed", sourceAssistantMessageId: assistant.message_id, completionContract: contract,
    });
    return { session, checkpoint };
  }
  const historical = seedCompletedTurn();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const cutoff = new Date().toISOString();
  const live = seedCompletedTurn();
  const app = createApp();
  await app.locals.recoverConversationCheckpoints(cutoff);
  assert.equal(getSession(historical.session.session_id)?.status, "completed");
  assert.equal(getSession(live.session.session_id)?.status, "draft");
  assert.deepEqual(getLatestTaskCheckpoint(live.session.session_id), live.checkpoint);
});

test("DeepSeek checkpoint tool history carries reasoning_content on the first resumed request", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "checkpoint-reasoning-provider",
    name: "Checkpoint Reasoning Provider",
    agent_runtime: "codex",
    provider: "openai-compatible",
    protocol: "openai-compatible",
    base_url: "https://checkpoint-reasoning.example",
    models: ["deepseek-v4-pro"],
    default_model: "deepseek-v4-pro",
    credential_source: "managed",
    api_key: "checkpoint-reasoning-secret",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "deepseek-v4-pro",
  });
  const session = createSession({
    initial_message: "Resume the verified checkpoint.",
    provider_connection_id: connection.connection_id,
    model: "deepseek-v4-pro",
  });
  const userMessage = createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "Resume the verified checkpoint." },
  });
  const completedAction = completeConversationAction({
    action: createConversationAction({
      workspaceId: "default",
      sessionId: session.session_id,
      toolCallId: "original-checkpoint-call",
      toolName: "system_host_info",
      arguments: {},
      riskLevel: "T0",
    }),
    result: { ok: true, platform: "test" },
  });
  let requestBody: Record<string, unknown> | null = null;
  const providerFetch: typeof fetch = async (_url, init) => {
    requestBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    const resumedAssistant = ((requestBody.messages || []) as Array<Record<string, unknown>>)
      .find((message) => message.role === "assistant" && message.reasoning_content === "persisted DeepSeek reasoning");
    if (!resumedAssistant) {
      return Response.json({
        error: {
          type: "invalid_request_error",
          code: "invalid_request_error",
          message: "The `reasoning_content` in the thinking mode must be passed back to the API.",
        },
      }, { status: 400 });
    }
    return new Response([
      'data: {"model":"deepseek-v4-pro","choices":[{"delta":{"content":"Checkpoint resumed."},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  const reply = await streamProviderConversationReply({
    session,
    messages: [userMessage],
    fetchImpl: providerFetch,
    resumeToolHistory: checkpointResumeToolHistory([completedAction], "persisted DeepSeek reasoning"),
    onDelta: () => {},
  });
  const capturedRequest = requestBody as Record<string, unknown> | null;
  const checkpointEvidence = (((capturedRequest && capturedRequest.messages) || []) as Array<Record<string, unknown>>)
    .find((message) => message.role === "assistant" && message.reasoning_content === "persisted DeepSeek reasoning");
  assert.equal(reply.text, "Checkpoint resumed.");
  assert.ok(checkpointEvidence);
});

test("interrupted Provider reasoning survives checkpoint persistence and relational reload", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Resume thinking work.", created_by: "checkpoint-user" });
  const userMessage = createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "Resume thinking work." },
  });
  const started = beginTaskCheckpoint({ session, sourceUserMessageId: userMessage.message_id });
  const reasoning = "reasoning captured before the Provider connection dropped";
  const resumable = transitionTaskCheckpoint(started, {
    status: "resumable",
    reason: "provider_interrupted",
    providerEvidence: {
      response_source: "provider",
      provider_connection_id: "checkpoint-provider",
      provider: "openai-compatible",
      protocol: "openai-compatible",
      model: "deepseek-v4-pro",
      requested_model: "deepseek-v4-pro",
      response_model: "deepseek-v4-pro",
      usage: { input_tokens: null, output_tokens: null },
      finish_reason: "tool_calls",
      continuation_rounds: 0,
      semantic_repair_rounds: 0,
      continuation_limit_reached: false,
      context_compacted: false,
      compaction_count: 0,
      in_loop_compaction_count: 0,
      context_snapshot_id: null,
      context_pressure_peak_tokens: 0,
      active_context_tokens: null,
      pruned_tool_result_count: 0,
      repeated_tool_call_limit_reached: false,
      tool_rounds: 1,
      tool_round_limit_reached: false,
      action_ids: [],
      memory_context_id: null,
      active_skills: [],
      reasoning_content: reasoning,
      completion_contract: {
        status: "incomplete",
        reason: "Provider interrupted before final response.",
        successful_action_ids: [],
        failed_action_ids: [],
      },
    },
  });

  assert.equal(resumable.provider_state?.reasoning_content, reasoning);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.provider_state?.reasoning_content, reasoning);
});

test("a resumed checkpoint carries only its own successful dag proposal as non-replayable evidence", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Draft a durable workflow.", created_by: "checkpoint-user" });
  const userMessage = createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "Draft a durable workflow." },
  });
  const dagAction = completeConversationAction({
    action: createConversationAction({
      workspaceId: "default",
      sessionId: session.session_id,
      toolCallId: "checkpoint-dag-propose",
      toolName: "dag_propose",
      arguments: { title: "Recovered proposal" },
      riskLevel: "T1",
    }),
    result: { ok: true, proposal_id: "proposal-recovered" },
  });
  const unrelatedSession = createSession({ initial_message: "Other workflow", created_by: "checkpoint-user" });
  const unrelatedAction = completeConversationAction({
    action: createConversationAction({
      workspaceId: "default",
      sessionId: unrelatedSession.session_id,
      toolCallId: "other-dag-propose",
      toolName: "dag_propose",
      arguments: { title: "Other proposal" },
      riskLevel: "T1",
    }),
    result: { ok: true, proposal_id: "proposal-other" },
  });
  const started = beginTaskCheckpoint({ session, sourceUserMessageId: userMessage.message_id });
  const resumable = transitionTaskCheckpoint(started, {
    status: "resumable",
    reason: "provider_interrupted",
    providerEvidence: {
      action_ids: [dagAction.action_id, unrelatedAction.action_id],
      completion_contract: {
        status: "incomplete",
        reason: "Provider interrupted after the durable proposal.",
        successful_action_ids: [dagAction.action_id, unrelatedAction.action_id],
        failed_action_ids: [],
      },
    } as unknown as ConversationProviderEvidence,
    completionContract: {
      status: "incomplete",
      reason: "Provider interrupted after the durable proposal.",
      successful_action_ids: [dagAction.action_id, unrelatedAction.action_id],
      failed_action_ids: [],
    },
  });

  const recovered = checkpointSuccessfulDagProposalActions(session.session_id, resumable);
  assert.deepEqual(recovered.map((action) => action.action_id), [dagAction.action_id]);
  assert.deepEqual(checkpointResumeToolHistory(recovered).flatMap((message) =>
    message.role === "tool_results" ? message.results.map((result) => result.action_id) : [],
  ), [dagAction.action_id]);
});

test("checkpoint restores successful Agent provisioning as evidence and refreshes stale Agent catalogs", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Prepare city researchers" });
  const other = createSession({ initial_message: "Unrelated task" });
  const receipt = (sessionId: string, ok: boolean) => completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId, toolCallId: sessionId + String(ok), toolName: "agent_provision",
      arguments: { idempotency_key: sessionId, name: "Researcher" }, idempotencyKey: sessionId, riskLevel: "T1" }),
    result: { ok, agent_id: "agent-existing", agent_version: 1 }, ...(ok ? {} : { errorCode: "invalid_arguments" }),
  });
  const own = receipt(session.session_id, true);
  const failed = receipt(session.session_id, false);
  const foreign = receipt(other.session_id, true);
  const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Prepare city researchers" } });
  const started = beginTaskCheckpoint({ session, sourceUserMessageId: message.message_id });
  const contract = { status: "incomplete" as const, reason: "Interrupted", successful_action_ids: [own.action_id, failed.action_id, foreign.action_id], failed_action_ids: [] };
  const saved = transitionTaskCheckpoint(started, { status: "resumable", reason: "provider_interrupted", completionContract: contract,
    providerEvidence: { action_ids: contract.successful_action_ids, completion_contract: contract } as unknown as ConversationProviderEvidence });
  assert.deepEqual(checkpointSuccessfulWriteActions(session.session_id, saved).map(action => action.action_id), [own.action_id]);
  assert.equal(isCheckpointReusableReadOnlyTool("agent_list"), false);
  const history = checkpointResumeToolHistory(checkpointSuccessfulWriteActions(session.session_id, saved));
  assert.match(JSON.stringify(history), /agent-existing/);
  assert.match(JSON.stringify(history), /agent_provision/);
});

test("checkpoint continuation provenance is durable and legacy records normalize safely", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Persist continuation provenance", created_by: "checkpoint-user" });
  const userMessage = createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "Persist continuation provenance" },
  });
  const started = beginTaskCheckpoint({ session, sourceUserMessageId: userMessage.message_id });
  assert.equal(started.continuation_mode, "native");
  assert.deepEqual(started.reused_action_ids, []);
  assert.equal(started.continuation_source_checkpoint_id, null);
  assert.equal(started.provider_message_format_version, null);

  const interrupted = transitionTaskCheckpoint(started, {
    status: "resumable",
    reason: "provider_interrupted",
  });
  const resumed = beginTaskCheckpoint({ session, sourceUserMessageId: userMessage.message_id, resumeFrom: interrupted });
  // Resume creation records lineage first. The app marks synthetic replay only
  // after it has classified which completed actions are safe to reuse.
  assert.equal(resumed.continuation_mode, "native");
  assert.equal(resumed.continuation_source_checkpoint_id, interrupted.checkpoint_id);
  const replayed = updateTaskCheckpointContinuation(resumed, {
    continuation_mode: "synthetic_replay",
    reused_action_ids: ["action-a", "action-a", "action-b"],
    source_checkpoint_id: interrupted.checkpoint_id,
    provider_message_format_version: 1,
  });
  assert.equal(replayed.continuation_mode, "synthetic_replay");
  assert.deepEqual(replayed.reused_action_ids, ["action-a", "action-b"]);
  assert.equal(replayed.continuation_source_checkpoint_id, interrupted.checkpoint_id);
  assert.equal(replayed.provider_message_format_version, 1);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.continuation_mode, "synthetic_replay");

  const storage = getJsonStorageBackend();
  const legacyPath = path.join(
    TASK_CHECKPOINTS_DIR,
    encodeURIComponent(resumed.workspace_id),
    encodeURIComponent(resumed.session_id),
    `${encodeURIComponent(resumed.checkpoint_id)}.json`,
  );
  const legacy = storage.readJson<Record<string, unknown>>(legacyPath);
  delete legacy.continuation_mode;
  delete legacy.reused_action_ids;
  delete legacy.continuation_source_checkpoint_id;
  delete legacy.provider_message_format_version;
  storage.writeJson(legacyPath, legacy);
  const normalizedLegacy = getTaskCheckpointSessionAggregate(session.session_id);
  assert.ok(normalizedLegacy);
  const normalizedCheckpoint = getLatestTaskCheckpoint(session.session_id);
  // Legacy records infer replay mode from their resume lineage when the new
  // provenance fields are absent.
  assert.equal(normalizedCheckpoint?.continuation_mode, "synthetic_replay");
  assert.deepEqual(normalizedCheckpoint?.reused_action_ids, []);
  assert.equal(normalizedCheckpoint?.continuation_source_checkpoint_id, interrupted.checkpoint_id);
  assert.equal(normalizedCheckpoint?.provider_message_format_version, null);
});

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

  const restarted = transitionTaskCheckpoint(automaticallyResumed, {
    status: "resumable",
    reason: "server_restart",
    detail: "The process stopped after the automatic resume checkpoint was persisted.",
  });
  const resumedAfterRestart = beginTaskCheckpoint({
    session: assisted,
    sourceUserMessageId: assistedUser.message_id,
    resumeFrom: restarted,
    automaticResume: true,
  });
  const aggregate = getTaskCheckpointSessionAggregate(assisted.session_id);
  assert.ok(aggregate);
  assert.deepEqual(
    aggregate?.lineage_transitions.map((transition) => transition.reason),
    [
      "turn_started",
      "provider_interrupted",
      "automatic_resume",
      "automatic_resume",
      "server_restart",
      "automatic_resume",
      "automatic_resume",
    ],
  );
  assert.equal(
    aggregate?.lineage_transitions.filter((transition) => transition.reason === "server_restart").length,
    1,
  );
  assert.equal(resumedAfterRestart.resume_from_checkpoint_id, restarted.checkpoint_id);

  const manuallyStoppedSession = createSession({
    initial_message: "Continue after stopping a task",
    autonomy_mode: "assisted",
    created_by: "checkpoint-user",
  });
  const manuallyStoppedUser = createSessionMessage({
    session_id: manuallyStoppedSession.session_id,
    role: "user",
    kind: "text",
    content: { text: "Continue after stopping a task" },
  });
  const manuallyStopped = transitionTaskCheckpoint(beginTaskCheckpoint({
    session: manuallyStoppedSession,
    sourceUserMessageId: manuallyStoppedUser.message_id,
  }), {
    status: "resumable",
    reason: "manual_interrupt",
    autoResumeEligible: false,
  });
  const explicitlyContinued = beginTaskCheckpoint({
    session: manuallyStoppedSession,
    sourceUserMessageId: manuallyStoppedUser.message_id,
    resumeFrom: manuallyStopped,
    automaticResume: false,
  });
  assert.equal(explicitlyContinued.auto_resume_eligible, true);
  const recoveredAfterExplicitContinue = markInterruptedCheckpointsForRecovery()
    .find((checkpoint) => checkpoint.session_id === manuallyStoppedSession.session_id);
  assert.equal(recoveredAfterExplicitContinue?.status, "resumable");
  assert.equal(recoveredAfterExplicitContinue?.auto_resume_eligible, true);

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

test("startup recovery tolerates legacy provider state without a completion contract", () => {
  resetTestRoot();
  const legacySession = createSession({ initial_message: "Recover a legacy checkpoint", created_by: "checkpoint-user" });
  const legacyMessage = createSessionMessage({
    session_id: legacySession.session_id,
    role: "user",
    kind: "text",
    content: { text: "Recover legacy work" },
  });
  const legacyCheckpoint = beginTaskCheckpoint({ session: legacySession, sourceUserMessageId: legacyMessage.message_id });
  const modernSession = createSession({ initial_message: "Recover a modern checkpoint", created_by: "checkpoint-user" });
  const modernMessage = createSessionMessage({
    session_id: modernSession.session_id,
    role: "user",
    kind: "text",
    content: { text: "Recover modern work" },
  });
  beginTaskCheckpoint({ session: modernSession, sourceUserMessageId: modernMessage.message_id });

  const storage = getJsonStorageBackend();
  const legacyPath = path.join(
    TASK_CHECKPOINTS_DIR,
    encodeURIComponent(legacyCheckpoint.workspace_id),
    encodeURIComponent(legacyCheckpoint.session_id),
    `${encodeURIComponent(legacyCheckpoint.checkpoint_id)}.json`,
  );
  const legacyRecord = storage.readJson<Record<string, unknown>>(legacyPath);
  legacyRecord.provider_state = {
    finish_reason: "stop",
    continuation_rounds: 0,
    continuation_limit_reached: false,
    context_compacted: false,
    compaction_count: 0,
    in_loop_compaction_count: 0,
    context_snapshot_id: null,
    context_pressure_peak_tokens: 0,
    active_context_tokens: null,
    pruned_tool_result_count: 0,
    repeated_tool_call_limit_reached: false,
    tool_rounds: 0,
    tool_round_limit_reached: false,
    action_ids: [],
  };
  storage.writeJson(legacyPath, legacyRecord);

  const recovered = markInterruptedCheckpointsForRecovery();
  const recoveredLegacy = recovered.find((checkpoint) => checkpoint.session_id === legacySession.session_id);
  const recoveredModern = recovered.find((checkpoint) => checkpoint.session_id === modernSession.session_id);
  assert.equal(recoveredLegacy?.status, "resumable");
  assert.equal(recoveredLegacy?.provider_state?.completion_contract.status, "incomplete");
  assert.equal(recoveredModern?.status, "resumable");
});

test("session detail migrates the persisted direct clarification blocker", async () => {
  resetTestRoot();
  const { session, assistantMessage, checkpoint } = seedLegacyClarification({
    request: "今天天气如何？",
    reply: "今天的天气需要先知道你的位置才能查询。请告诉我城市名，我马上帮你查。",
  });
  assert.equal(checkpoint.status, "waiting_human");
  const legacyUpdatedAt = session.updated_at;

  const server = await startTestServer();
  try {
    const [response, concurrentResponse] = await Promise.all([
      getJson(`${server.baseUrl}/api/sessions/${session.session_id}`),
      getJson(`${server.baseUrl}/api/sessions/${session.session_id}`),
    ]);
    assert.equal(response.status, 200);
    assert.equal(concurrentResponse.status, 200);
    assert.equal(response.body.session.status, "completed");
    assert.equal(concurrentResponse.body.session.status, "completed");
    assert.equal(response.body.task_checkpoint.status, "completed");
    assert.equal(response.body.task_checkpoint.provider_state.completion_contract.status, "satisfied");
    assert.equal(response.body.session.pending_decision, null);
    assert.notEqual(response.body.session.updated_at, legacyUpdatedAt);
    assert.equal(
      response.body.session.metadata.legacy_clarification_state_normalized_at,
      response.body.session.updated_at,
    );
    const projectedAssistant = response.body.messages.find((message: { message_id: string }) => message.message_id === assistantMessage.message_id);
    assert.equal(projectedAssistant.content.completion_contract.status, "satisfied");
    assert.equal(getSession(session.session_id)?.status, "completed");
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
  } finally {
    await server.close();
  }
});

test("session detail migrates an English non-location clarification blocker", async () => {
  resetTestRoot();
  const { session, assistantMessage } = seedLegacyClarification({
    request: "Prepare the export.",
    reply: "Do you prefer CSV or JSON?",
  });

  const server = await startTestServer();
  try {
    const response = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.session.status, "completed");
    assert.equal(response.body.task_checkpoint.status, "completed");
    const projectedAssistant = response.body.messages.find(
      (message: { message_id: string }) => message.message_id === assistantMessage.message_id,
    );
    assert.equal(projectedAssistant.content.completion_contract.status, "satisfied");
  } finally {
    await server.close();
  }
});

test("session detail finishes migration after message and checkpoint were already normalized", async () => {
  resetTestRoot();
  const { session, assistantMessage, checkpoint } = seedLegacyClarification({
    request: "Check the latest price.",
    reply: "Could you provide the stock ticker symbol so I can continue?",
  });
  const satisfiedContract = {
    status: "satisfied" as const,
    reason: NORMALIZED_CLARIFICATION_REASON,
    successful_action_ids: [],
    failed_action_ids: [],
  };
  saveSessionMessage({
    ...assistantMessage,
    content: { ...assistantMessage.content, completion_contract: satisfiedContract },
  });
  transitionTaskCheckpoint(checkpoint, {
    status: "completed",
    reason: "turn_completed",
    nextAction: null,
    completionContract: satisfiedContract,
  });

  const server = await startTestServer();
  try {
    const response = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.session.status, "completed");
    assert.equal(response.body.session.pending_decision, null);
    assert.equal(getSession(session.session_id)?.status, "completed");
  } finally {
    await server.close();
  }
});

test("legacy clarification migration rewrites only the checkpoint-linked assistant message", async () => {
  resetTestRoot();
  const { session, assistantMessage } = seedLegacyClarification({
    request: "Check the latest price.",
    reply: "Could you provide the stock ticker symbol so I can continue?",
  });
  const newerMessage = createSessionMessage({
    session_id: session.session_id,
    role: "orchestrator",
    kind: "text",
    content: {
      text: "Could you provide a preferred currency so I can continue?",
      completion_contract: {
        status: "blocked",
        reason: LEGACY_CLARIFICATION_REASON,
        successful_action_ids: [],
        failed_action_ids: [],
      },
    },
  });

  const server = await startTestServer();
  try {
    const response = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(response.status, 200);
    const sourceMessage = response.body.messages.find(
      (message: { message_id: string }) => message.message_id === assistantMessage.message_id,
    );
    const appendedMessage = response.body.messages.find(
      (message: { message_id: string }) => message.message_id === newerMessage.message_id,
    );
    assert.equal(sourceMessage.content.completion_contract.status, "satisfied");
    assert.equal(appendedMessage.content.completion_contract.status, "blocked");
  } finally {
    await server.close();
  }
});

test("legacy clarification migration preserves a session with durable task activity", async () => {
  resetTestRoot();
  const { session, checkpoint } = seedLegacyClarification({
    request: "Check the latest price.",
    reply: "Could you provide the stock ticker symbol so I can continue?",
  });
  createConversationAction({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    toolCallId: "durable-activity-call",
    toolName: "system_host_info",
    arguments: {},
    riskLevel: "T0",
  });

  const server = await startTestServer();
  try {
    const response = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.session.status, "waiting_human");
    assert.equal(response.body.task_checkpoint.status, "waiting_human");
    assert.equal(getSession(session.session_id)?.status, "waiting_human");
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.checkpoint_id, checkpoint.checkpoint_id);
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "waiting_human");
  } finally {
    await server.close();
  }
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

test("Runtime rebuild preserves native total-only tokens and bills without recharging replay", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Preserve native usage", created_by: "checkpoint-user" });
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Preserve native usage" } });
  let checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  checkpoint = updateTaskCheckpointLongTaskRuntime(checkpoint, {
    ...checkpoint.long_task_runtime,
    cumulative_input_tokens: 100,
    cumulative_reported_input_tokens: 100,
    cumulative_output_tokens: 20,
    cumulative_total_tokens: 150,
    input_token_accounting: "reported",
    last_accounted_provider_message_id: "runtime-worker:run:job",
    cumulative_costs: { USD: "0.10" },
    cost_status: "complete",
  });
  const rebuilt = buildLongTaskRuntimeState(session, checkpoint);
  assert.equal(rebuilt.cumulative_total_tokens, 150);
  assert.deepEqual(rebuilt.cumulative_costs, { USD: "0.10" });
  assert.equal(rebuilt.cost_status, "complete");
  const evidence = { provider_attempt_id: "new-attempt", usage: {
    input_tokens: 20, input_tokens_reported: 20, output_tokens: 5,
  }, tool_rounds: 0, compaction_count: 0 } as ConversationProviderEvidence;
  checkpoint = updateTaskCheckpointLongTaskRuntime(checkpoint,
    buildLongTaskRuntimeState(session, checkpoint, { evidence, messageId: "next-receipt" }));
  assert.equal(checkpoint.long_task_runtime.cumulative_total_tokens, 175);
  assert.deepEqual(checkpoint.long_task_runtime.cumulative_costs, { USD: "0.10" });
  assert.equal(checkpoint.long_task_runtime.cost_status, "partial");
  const replayed = buildLongTaskRuntimeState(session, checkpoint, { evidence, messageId: "visible-replay" });
  assert.equal(replayed.cumulative_total_tokens, 175);
  assert.deepEqual(replayed.cumulative_costs, { USD: "0.10" });
  assert.equal(replayed.cost_status, "partial");
});

test("Output accounting stays independent of reported input across replay and resume lineage", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Track output sources", created_by: "checkpoint-user" });
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Track output sources" } });
  let checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  const estimated = { provider_attempt_id: "estimated-output", usage: {
    input_tokens: 100, input_tokens_reported: 100, input_token_accounting: "reported",
    output_tokens: 50, output_token_accounting: "estimated",
  }, tool_rounds: 0, compaction_count: 0 } as ConversationProviderEvidence;
  checkpoint = updateTaskCheckpointLongTaskRuntime(checkpoint,
    buildLongTaskRuntimeState(session, checkpoint, { evidence: estimated, messageId: "estimated-receipt" }));
  checkpoint = updateTaskCheckpointLongTaskRuntime(checkpoint,
    buildLongTaskRuntimeState(session, checkpoint, { evidence: estimated, messageId: "estimated-replay" }));
  assert.equal(checkpoint.long_task_runtime.input_token_accounting, "reported");
  assert.equal(checkpoint.long_task_runtime.output_token_accounting, "estimated");
  assert.equal(checkpoint.long_task_runtime.cumulative_total_tokens, 150);
  checkpoint = transitionTaskCheckpoint(checkpoint, { status: "resumable", reason: "provider_interrupted" });
  checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id, resumeFrom: checkpoint });
  const reported = { ...estimated, provider_attempt_id: "reported-output", usage: {
    ...estimated.usage, output_tokens: 7, output_token_accounting: "reported",
  } } as ConversationProviderEvidence;
  checkpoint = updateTaskCheckpointLongTaskRuntime(checkpoint,
    buildLongTaskRuntimeState(session, checkpoint, { evidence: reported, messageId: "reported-receipt" }));
  const aggregate = getTaskCheckpointSessionAggregate(session.session_id)!;
  assert.equal(checkpoint.long_task_runtime.output_token_accounting, "mixed");
  assert.equal(aggregate.input_token_accounting, "reported");
  assert.equal(aggregate.output_token_accounting, "mixed");
  assert.equal(aggregate.cumulative_output_tokens, 57);
  assert.equal(aggregate.cumulative_total_tokens, 257);
});

test("Legacy output counters remain intact without borrowing reported input provenance", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Keep legacy output", created_by: "checkpoint-user" });
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Keep legacy output" } });
  let checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  const legacy = { ...checkpoint.long_task_runtime,
    cumulative_input_tokens: 100, cumulative_reported_input_tokens: 100,
    input_token_accounting: "reported" as const, cumulative_output_tokens: 20, cumulative_total_tokens: 120,
  };
  delete legacy.output_token_accounting;
  checkpoint = updateTaskCheckpointLongTaskRuntime(checkpoint, legacy);
  const rebuilt = buildLongTaskRuntimeState(session, checkpoint);
  assert.equal(rebuilt.output_token_accounting, "unavailable");
  assert.equal(rebuilt.cumulative_output_tokens, 20);
  assert.equal(rebuilt.cumulative_total_tokens, 120);
  const aggregate = getTaskCheckpointSessionAggregate(session.session_id)!;
  assert.equal(aggregate.output_token_accounting, "unavailable");
  assert.equal(aggregate.input_token_accounting, "reported");
  assert.equal(aggregate.cumulative_output_tokens, 20);
  assert.equal(aggregate.cumulative_total_tokens, 120);
});

test("Provider attempt accounting is idempotent across visible messages, recovery, and replay", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Recover cost evidence", created_by: "checkpoint-user" });
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Recover cost evidence" } });
  let checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  const evidence = (attemptId: string) => ({ provider_attempt_id: attemptId,
    usage: { input_tokens: 120, input_tokens_reported: 100, input_tokens_estimated: 20, output_tokens: 30,
      cache_read_tokens: 80, cache_write_tokens: 0, reasoning_tokens: 10 },
    tool_rounds: 2, compaction_count: 1 } as ConversationProviderEvidence);
  checkpoint = updateTaskCheckpointLongTaskRuntime(checkpoint,
    buildLongTaskRuntimeState(session, checkpoint, { evidence: evidence("attempt-one"), messageId: "interrupted-one" }));
  checkpoint = updateTaskCheckpointLongTaskRuntime(checkpoint,
    buildLongTaskRuntimeState(session, checkpoint, { evidence: evidence("attempt-one"), messageId: "visible-one" }));
  assert.equal(checkpoint.long_task_runtime.cumulative_total_tokens, 150);
  checkpoint = transitionTaskCheckpoint(checkpoint, { status: "resumable", reason: "provider_interrupted" });
  checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id, resumeFrom: checkpoint });
  checkpoint = updateTaskCheckpointLongTaskRuntime(checkpoint,
    buildLongTaskRuntimeState(session, checkpoint, { evidence: evidence("attempt-two"), messageId: "visible-two" }));
  checkpoint = updateTaskCheckpointLongTaskRuntime(checkpoint,
    buildLongTaskRuntimeState(session, checkpoint, { evidence: evidence("attempt-one"), messageId: "delayed-replay" }));
  const runtime = getLatestTaskCheckpoint(session.session_id)!.long_task_runtime;
  assert.equal(runtime.cumulative_total_tokens, 300);
  assert.equal(runtime.cumulative_reported_input_tokens, 200);
  assert.equal(runtime.cumulative_estimated_input_tokens, 40);
  assert.equal(runtime.cumulative_cache_read_tokens, 160);
  assert.equal(runtime.cumulative_reasoning_tokens, 20);
  assert.equal(runtime.cumulative_tool_rounds, 4);
  assert.deepEqual(runtime.accounted_provider_attempt_ids, ["attempt-one", "attempt-two"]);
  assert.equal(getTaskCheckpointSessionAggregate(session.session_id)?.cumulative_total_tokens, 300);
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
    output_token_accounting: "reported",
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
    output_token_accounting: "estimated",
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
  assert.equal(aggregate?.output_token_accounting, "mixed");
  assert.equal(aggregate?.tool_rounds, 19);
  assert.equal(aggregate?.compaction_count, 3);
  assert.equal(aggregate?.max_turn_attempts, second.long_task_runtime.max_turn_attempts);
});

test("a hung Provider turn converges to a resumable checkpoint instead of staying in progress", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "hung-provider-checkpoint",
    name: "Hung Provider Checkpoint",
    agent_runtime: "codex",
    provider: "openai-compatible",
    protocol: "openai-compatible",
    base_url: "https://hung-provider.example",
    models: ["hung-model"],
    default_model: "hung-model",
    credential_source: "managed",
    credential_env: "OPENAI_API_KEY",
    api_key: "hung-provider-secret",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "hung-model",
  });
  const app = createApp({
    conversation: {
      fetchImpl: async () => await new Promise<Response>(() => {}),
      firstResponseTimeoutMs: 5_000,
    },
  });
  const session = createSession({
    initial_message: "Wait for a bounded Provider failure.",
    provider_connection_id: connection.connection_id,
    model: "hung-model",
  });
  createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "Wait for a bounded Provider failure." },
  });
  const startedAt = Date.now();
  await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    resumeLatestUser: true,
    onDelta: () => {},
  });
  assert.ok(Date.now() - startedAt < 15_000, "a hung Provider must converge within the configured test timeout");
  const checkpoint = getLatestTaskCheckpoint(session.session_id);
  assert.equal(checkpoint?.status, "resumable");
  assert.equal(checkpoint?.reason, "provider_interrupted");
  assert.equal(checkpoint?.last_error_code, "conversation_provider_timeout");
  assert.equal(getSession(session.session_id)?.status, "waiting_human");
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
  assert.equal((result.assistantMessage.content.capability_projection as { profile: string }).profile, "clock_lookup");
  assert.equal(result.providerEvidence, undefined);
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
        `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "recover-discovery", name: "tool_search", input: { query: "desktop_application_open" } } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (streamRound === 2) {
      assert.ok(JSON.stringify(body.tools).includes("desktop_application_open"));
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

  assert.equal(desktopRequests, 1, JSON.stringify({ recovery, checkpoint: getLatestTaskCheckpoint(session.session_id), streamRound }));
  assert.equal(streamRound, 3);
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
          `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "transient_auth_discovery", name: "tool_search", input: { query: "system_host_info" } } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (call === 2) {
        return new Response([
          `data: ${JSON.stringify({ type: "message_start", message: { model: "checkpoint-model", usage: { input_tokens: 4 } } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "transient_auth_host", name: "system_host_info", input: {} } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (call === 3) {
        return new Response(JSON.stringify({ error: "temporary upstream authorization failure" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      if (call === 4) {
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
        const replies = listSessionMessages(session.session_id).filter((message) => message.role === "orchestrator" && message.kind === "text");
        assert.equal(replies.filter((message) => message.content.publish_to_conversation !== false).length, 1);
        assert.equal(replies[0]?.content.recovery_attempt, true);
        const projected = app.locals.buildSessionThreadMessages(session.session_id) as SessionMessageRecord[];
        assert.equal(projected.filter((message) => message.role === "orchestrator" && message.kind === "text").length, 1);
        assert.equal(projected.filter((message) => message.kind === "orchestrator_turn").length, 1,
          "a recovery attempt must not reappear via its narrative fallback");
        const hiddenReply = replies[0]!;
        saveSessionMessage({ ...hiddenReply, content: Object.fromEntries(Object.entries(hiddenReply.content)
          .filter(([key]) => !["recovery_attempt", "publish_to_conversation"].includes(key))) });
        for (const narrative of listSessionMessages(session.session_id).filter((message) =>
          message.kind === "orchestrator_turn" && message.content.source_assistant_message_id === hiddenReply.message_id)) {
          const { source_assistant_message_id: _sourceId, ...legacyContent } = narrative.content;
          saveSessionMessage({ ...narrative, content: legacyContent });
        }
        assert.equal(app.locals.buildSessionThreadMessages(session.session_id)
          .filter((message: SessionMessageRecord) => message.kind === "orchestrator_turn").length, 1,
          "legacy recovery lineage also suppresses its unlinked narrative fallback");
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
        assert.ok(listSessionMessages(session.session_id).some((message) => message.kind === "text" && message.role === "orchestrator" && message.content.publish_to_conversation !== false));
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
    const idempotentResume = await postJson(
      `${server.baseUrl}/api/sessions/${reviewSessionId}/checkpoints/${reviewCheckpointId}/resume`,
      { request_id: "manual-checkpoint-resume" },
    );
    assert.equal(idempotentResume.status, 202);
    assert.deepEqual(idempotentResume.body, {
      accepted: true,
      idempotent_replay: true,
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
    assert.equal(duplicateResume.body.active_request_id, "manual-checkpoint-resume");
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
    const legacyManualSession = createSession({
      initial_message: "legacy manual interruption",
      autonomy_mode: "autopilot",
      provider_connection_id: "checkpoint-provider",
      model: "checkpoint-model",
    });
    const legacyManualUser = createSessionMessage({ session_id: legacyManualSession.session_id, role: "user", kind: "text", content: { text: "legacy manual interruption" } });
    const legacyManualCheckpoint = transitionTaskCheckpoint(beginTaskCheckpoint({
      session: legacyManualSession,
      sourceUserMessageId: legacyManualUser.message_id,
    }), { status: "resumable", reason: "manual_interrupt", errorCode: "conversation_manual_interrupt", detail: "legacy stop" });
    assert.equal(legacyManualCheckpoint.auto_resume_eligible, true);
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
    assert.equal(recovery.recovered, 3);
    assert.equal(recovery.results.find((item: { checkpoint_id: string; status: string }) => item.checkpoint_id === archivedCheckpoint.checkpoint_id)?.status, "deferred");
    assert.equal(recovery.results.find((item: { checkpoint_id: string; status: string }) => item.checkpoint_id === legacyManualCheckpoint.checkpoint_id)?.status, "deferred");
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
    assert.equal(calls.get("transient_auth"), 5);
    assert.equal(transientAuthCheckpoint?.status, "completed");
    assert.equal(transientAuthCheckpoint?.resume_attempts, 1);
    assert.ok(listTaskCheckpoints(transientAuthSession.session_id).some((attempt) =>
      attempt.transitions.some((transition) => transition.reason === "provider_interrupted"),
    ));
    assert.ok(transientAuthCheckpoint?.transitions.some((transition) => transition.reason === "automatic_resume"));
    assert.equal(transientAuthDeltas.join("").includes("Automatically resuming from the persistent checkpoint"), false);
    assert.ok(transientAuthPhases.some((phase) => phase.phase === "retrying" && /Retrying from the checkpoint/u.test(phase.summary)));
    assert.match(transientAuthDeltas.join(""), /Recovered after the transient provider authorization failure/u);
    const transientAuthPersistedMessages = listSessionMessages(transientAuthSession.session_id);
    const transientAuthVisibleMessages = app.locals.buildSessionThreadMessages(transientAuthSession.session_id);
    assert.ok(transientAuthPersistedMessages.some((message: SessionMessageRecord) =>
      message.content.recovery_attempt === true &&
      message.content.publish_to_conversation === false,
    ));
    assert.equal(
      transientAuthVisibleMessages.some((message: SessionMessageRecord) => message.content.recovery_attempt === true),
      false,
      "automatic recovery attempts stay out of the normal conversation projection",
    );
    assert.equal(
      transientAuthVisibleMessages.filter((message: SessionMessageRecord) => message.role === "orchestrator" && message.kind === "text").length,
      1,
      "the recovered turn publishes one visible assistant reply",
    );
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
    assert.ok((timedOutCheckpoint?.long_task_runtime.cumulative_input_tokens || 0) > 0);
    assert.equal(
      timedOutCheckpoint?.long_task_runtime.cumulative_total_tokens,
      timedOutCheckpoint?.long_task_runtime.cumulative_input_tokens,
    );
    assert.equal(timedOutCheckpoint?.long_task_runtime.input_token_accounting, "estimated");
    const timedOutUsageMessage = listSessionMessages(timedOutSession.session_id).find((message) => message.content.usage);
    assert.ok(timedOutUsageMessage);
    assert.equal(timedOutCheckpoint?.long_task_runtime.cumulative_input_tokens,
      (timedOutUsageMessage.content.usage as { input_tokens: number }).input_tokens,
      "interrupted evidence and its visible reply must account for one Provider attempt");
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
