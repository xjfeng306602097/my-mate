import assert from "node:assert/strict";
import test from "node:test";
import { generateProviderConversationReply, streamProviderConversationReply, type ConversationFinishReason } from "../src/conversation-provider.js";
import { type ConversationToolCall, type ConversationToolResult } from "../src/conversation-tools.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { readConversationToolResultPage } from "../src/conversation-tool-result-reader.js";
import { completeConversationAction, createConversationAction, listConversationActions } from "../src/conversation-action-store.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { resetTestRoot } from "./helpers.js";

const protocols = ["openai-compatible", "openai-responses", "anthropic-messages"] as const;
type Protocol = typeof protocols[number];
type Round = { finish: ConversationFinishReason; calls?: ConversationToolCall[]; text?: string };

function fixture(protocol: Protocol) {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "loop-unification", name: "Loop unification", agent_runtime: protocol === "anthropic-messages" ? "glm" : "codex",
    provider: "test", protocol, base_url: "https://loop.example", models: ["loop-model"], default_model: "loop-model",
    credential_source: "managed", credential_env: protocol === "anthropic-messages" ? "GLM_API_KEY" : "OPENAI_API_KEY", api_key: "test-only", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "loop-model",
  });
  const session = createSession({ initial_message: "Update alpha.md.", provider_connection_id: connection.connection_id, model: "loop-model" });
  return { connection, session };
}

function reply(protocol: Protocol, stream: boolean, round: Round): Response {
  const calls = round.calls || [];
  const toolCalls = calls.map((call, index) => ({ index, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }));
  const frames: unknown[] = [];
  let body: Record<string, unknown>;
  if (protocol === "openai-compatible") {
    const message = { role: "assistant", content: round.text || "", ...(calls.length ? { tool_calls: toolCalls } : {}) };
    body = { model: "loop-model", choices: [{ message, finish_reason: round.finish === "unknown" ? null : round.finish }], usage: { prompt_tokens: 25, completion_tokens: 5 } };
    frames.push({ ...body, choices: [{ delta: message, finish_reason: round.finish === "unknown" ? null : round.finish }] });
  } else if (protocol === "openai-responses") {
    body = {
      model: "loop-model", status: ["length", "content_filter"].includes(round.finish) ? "incomplete" : round.finish === "unknown" ? "in_progress" : "completed",
      incomplete_details: round.finish === "length" ? { reason: "max_output_tokens" } : round.finish === "content_filter" ? { reason: "content_filter" } : null,
      output: [
        ...calls.map((call) => ({ type: "function_call", call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) })),
        ...(round.text ? [{ type: "message", content: [{ type: "output_text", text: round.text }] }] : []),
      ], usage: { input_tokens: 25, output_tokens: 5 },
    };
    if (round.finish === "unknown") {
      // No response.completed/incomplete frame: EOF alone cannot authorize execution.
      for (const item of body.output as unknown[]) frames.push({ type: "response.output_item.done", output_index: frames.length, item });
    } else frames.push({ type: body.status === "completed" ? "response.completed" : "response.incomplete", response: body });
  } else {
    const stop = round.finish === "length" ? "max_tokens" : round.finish === "tool_calls" ? "tool_use" : round.finish === "content_filter" ? "refusal" : round.finish === "unknown" ? null : "end_turn";
    body = { model: "loop-model", stop_reason: stop, content: [
      ...calls.map((call) => ({ type: "tool_use", id: call.id, name: call.name, input: call.arguments })),
      ...(round.text ? [{ type: "text", text: round.text }] : []),
    ], usage: { input_tokens: 25, output_tokens: 5 } };
    frames.push({ type: "message_start", message: { model: "loop-model", usage: { input_tokens: 25 } } });
    calls.forEach((call, index) => frames.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: call.id, name: call.name, input: call.arguments } }));
    if (round.text) frames.push({ type: "content_block_delta", delta: { type: "text_delta", text: round.text } });
    frames.push({ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 5 } });
  }
  return stream
    ? new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
    : Response.json(body);
}

function writeCall(id: string, file = "alpha.md"): ConversationToolCall {
  return { id, name: "workspace_apply_operations", arguments: { idempotency_key: file, operations: [{ path: file, content: "done" }] } };
}
function success(call: ConversationToolCall): ConversationToolResult {
  return { tool_call_id: call.id, tool_name: call.name, action_id: `test-${call.id}`, is_error: false, content: { ok: true } };
}

for (const stream of [false, true]) for (const protocol of protocols) {
  const run = stream ? streamProviderConversationReply : generateProviderConversationReply;
  const label = `${protocol}/${stream ? "stream" : "generate"}`;
  for (const differentWrite of [false, true]) test(`truncated writes require the same operation to resolve (${label}, different=${differentWrite})`, async () => {
    const { session } = fixture(protocol);
    const requests: string[] = [];
    const executed: string[] = [];
    const rounds: Round[] = [
      { finish: "length", calls: [writeCall("truncated")] },
      { finish: "tool_calls", calls: [writeCall("retry", differentWrite ? "beta.md" : "alpha.md")] },
      { finish: "stop", text: "Update finished." },
    ];
    const result = await run({ session, messages: [], memoryRecall: false, allowedToolNames: ["workspace_apply_operations"],
      fetchImpl: async (_url, init) => {
        requests.push(String(init?.body));
        const round = rounds.shift(); assert.ok(round, "bounded number of provider requests");
        return reply(protocol, stream, round);
      },
      toolExecutor: async ({ call }) => { executed.push(call.id); return success(call); }, onDelta: () => {},
    });
    assert.deepEqual(executed, ["retry"]);
    assert.match(requests[1]!, /provider_output_truncated/);
    assert.equal(result.evidence.completion_contract.status, differentWrite ? "incomplete" : "satisfied");
    assert.equal(result.evidence.active_context_tokens, 25);
    assert.equal(result.evidence.usage.input_tokens, 75);
  });
  for (const finish of ["unknown", "content_filter"] as const) test(`non-success tool response has zero effects (${label}, ${finish})`, async () => {
    const { session } = fixture(protocol);
    let executed = 0;
    await assert.rejects(run({ session, messages: [], memoryRecall: false, allowedToolNames: ["workspace_apply_operations"],
      fetchImpl: async () => reply(protocol, stream, { finish, calls: [writeCall("unsafe")] }),
      toolExecutor: async ({ call }) => { executed++; return success(call); }, onDelta: () => {},
    }), (error: unknown) => (error as { code?: string }).code === "conversation_provider_tool_call_incomplete");
    assert.equal(executed, 0);
  });
  test(`cancel during batch preserves first outcome and prevents later effects (${label})`, async () => {
    const { session } = fixture(protocol);
    const controller = new AbortController();
    const executed: string[] = [];
    let requests = 0;
    await assert.rejects(run({ session, messages: [], signal: controller.signal, memoryRecall: false,
      allowedToolNames: ["workspace_apply_operations"], onDelta: () => {},
      fetchImpl: async () => { requests++; return reply(protocol, stream, { finish: "tool_calls", calls: [writeCall("first"), writeCall("second", "beta.md")] }); },
      toolExecutor: async ({ call }) => { executed.push(call.id); controller.abort(new Error("cancel batch")); return success(call); },
    }), (error: unknown) => {
      const failure = error as Error & { partial_evidence: { completion_contract: { successful_action_ids: string[] } } };
      assert.equal(failure.message, "cancel batch");
      assert.deepEqual(failure.partial_evidence.completion_contract.successful_action_ids, ["test-first"]);
      return true;
    });
    assert.deepEqual(executed, ["first"]);
    assert.equal(requests, 1);
  });
}

for (const stream of [false, true]) test(`history compression persists complete constraints before moving the cursor (${stream})`, async () => {
  const protocol = "openai-compatible";
  const { session, connection } = fixture(protocol);
  upsertProviderConnection({ ...connection, model_descriptors: [{ model: "loop-model", context_window: 4096, max_output_tokens: 1024 }], context_compression_enabled: true, context_compression_threshold_percent: 50 });
  const original = `${"reference material ".repeat(900)}Never publish; verify digest sha256:${"a".repeat(64)}.`;
  const syntheticSnapshot = "LONG_TASK_CONTEXT_SNAPSHOT: This is not a user requirement.";
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: original } });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Finish the analysis." } });
  const requests: string[] = [];
  const result = await (stream ? streamProviderConversationReply : generateProviderConversationReply)({
    session, messages: listSessionMessages(session.session_id), toolsEnabled: false, memoryRecall: false, onDelta: () => {},
    resumeToolHistory: [
      { role: "user", origin: "control_plane", content: "Private Control Plane continuation instruction." },
      { role: "user", origin: "context_snapshot", content: syntheticSnapshot, contextSnapshot: true },
    ],
    fetchImpl: async (_url, init) => {
      const raw = String(init?.body); requests.push(raw);
      const body = JSON.parse(raw);
      const isSummary = body.messages?.[0]?.content?.startsWith("Compress a long-running");
      return reply(protocol, isSummary ? false : stream, { finish: "stop", text: isSummary ? "An analysis was requested." : "Analysis complete." });
    },
  });
  assert.equal(result.evidence.context_compacted, true);
  const snapshot = getSession(session.session_id)?.metadata.conversation_loop_context_snapshot as { action_id: string; digest: string };
  assert.ok(snapshot?.action_id);
  let saved = "";
  for (let page = 1; ; page++) {
    const part = readConversationToolResultPage({ session, actionId: snapshot.action_id, digest: snapshot.digest, page });
    saved += part.content;
    if (page >= Number(part.page_count)) break;
  }
  assert.ok((JSON.parse(saved).user_messages as string[]).includes(original));
  assert.ok(!(JSON.parse(saved).user_messages as string[]).some((message) => message.includes("Private Control Plane continuation instruction")));
  assert.ok(!String(requests.at(-1)).includes(`- user: ${syntheticSnapshot}`), "a prior context snapshot must not become a user requirement in the compacted summary");
  const other = createSession({ initial_message: "Other task" });
  assert.throws(() => readConversationToolResultPage({ session: other, actionId: snapshot.action_id, digest: snapshot.digest, page: 1 }), /not available/);
});

for (const stream of [false, true]) test(`resumed read does not consume the remaining execution budget (${stream})`, async () => {
  const protocol = "openai-compatible";
  const { session } = fixture(protocol);
  const cached = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
    toolCallId: "old-read", toolName: "system_host_info", arguments: {}, riskLevel: "T0" }), result: { ok: true, platform: "checkpoint-host" } });
  let requests = 0;
  const result = await runWithSystemWorkspaceContext("default", () => (stream ? streamProviderConversationReply : generateProviderConversationReply)({
    session, messages: [], memoryRecall: false, maxToolCalls: 1, reusableActionIds: [cached.action_id],
    allowedToolNames: ["system_host_info", "system_clock_read"], onDelta: () => {},
    fetchImpl: async (_url, init) => {
      requests++;
      if (requests === 2) assert.match(String(init?.body), /checkpoint_cached_replay/);
      assert.ok(requests <= 3);
      return reply(protocol, stream, requests < 3
        ? { finish: "tool_calls", calls: [{ id: `call-${requests}`, name: requests === 1 ? "system_host_info" : "system_clock_read", arguments: {} }] }
        : { finish: "stop", text: "Restored host and read current time." });
    },
  }));
  assert.equal(result.evidence.completion_contract.status, "satisfied");
  assert.ok(result.evidence.action_ids.includes(cached.action_id));
  assert.equal(listConversationActions(session.session_id).filter((action) => action.tool_name === "system_host_info").length, 1);
  assert.equal(listConversationActions(session.session_id).filter((action) => action.tool_name === "system_clock_read" && action.status === "succeeded").length, 1);
});

for (const stream of [false, true]) test(`budget admission uses compacted context rather than discarded history (${stream})`, async () => {
  const protocol = "openai-compatible";
  const { session, connection } = fixture(protocol);
  upsertProviderConnection({ ...connection, model_descriptors: [{ model: "loop-model", context_window: 8192, max_output_tokens: 1024 }], context_compression_enabled: true, context_compression_threshold_percent: 50 });
  let requests = 0;
  const result = await (stream ? streamProviderConversationReply : generateProviderConversationReply)({
    session, messages: [], toolsEnabled: false, memoryRecall: false, onDelta: () => {},
    resumeToolHistory: [
      ...Array.from({ length: 8 }, () => ({ role: "user" as const, content: "old material ".repeat(900) })),
      ...Array.from({ length: 4 }, () => ({ role: "user" as const, content: "Finish the existing analysis." })),
    ],
    executionBudget: { remainingTotalTokens: 6000, monotonicDeadlineNs: process.hrtime.bigint() + 60_000_000_000n },
    fetchImpl: async () => { requests++; return reply(protocol, stream, { finish: "stop", text: "Analysis complete." }); },
  });
  assert.equal(requests, 1);
  assert.ok(result.evidence.context_pressure_peak_tokens > 6000);
  assert.equal(result.evidence.in_loop_compaction_count, 1);
  assert.equal(result.evidence.budget_limit_reached, false);
  assert.equal(result.evidence.completion_contract.status, "satisfied");
});
