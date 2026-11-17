import assert from "node:assert/strict";
import test from "node:test";
import { generateProviderConversationReply, streamProviderConversationReply, type ConversationFinishReason, type ConversationProviderEvidence } from "../src/conversation-provider.js";
import { projectConversationCapabilities } from "../src/conversation-capability-projection.js";
import { getConversationToolDefinitions, type ConversationToolCall, type ConversationToolResult } from "../src/conversation-tools.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { createAgentBindingSnapshot } from "../src/agent-runtime-store.js";
import { normalizeModelRequirement } from "../src/provider-model-resolution.js";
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

test("parallel turns sharing a cancellation reason keep their recovery evidence isolated", { timeout: 15_000 }, async () => {
  const { connection, session } = fixture("openai-compatible");
  const other = createSession({ initial_message: "Update beta.md.", provider_connection_id: connection.connection_id, model: "loop-model" });
  const controller = new AbortController();
  const reason = Object.assign(new Error("Pause sibling turns."), { code: "agent_dag_manual_pause" });
  let pending = 0;
  let release!: () => void;
  const bothPending = new Promise<void>(resolve => { release = resolve; });
  const outcomes = await Promise.allSettled([session, other].map((child, index) => {
    let requests = 0;
    return streamProviderConversationReply({ session: child, messages: [], memoryRecall: false, skillActivation: false,
      signal: controller.signal, allowedToolNames: ["workspace_apply_operations"], maxToolRounds: 2, onDelta: () => {},
      fetchImpl: async () => {
        if (requests++ === 0) return reply("openai-compatible", true, { finish: "tool_calls", calls: [writeCall(`child-${index}`)] });
        if (++pending === 2) { controller.abort(reason); release(); }
        await bothPending;
        throw reason;
      }, toolExecutor: async ({ call }) => success(call) });
  }));
  const failures = outcomes.map(outcome => {
    assert.equal(outcome.status, "rejected");
    return (outcome as PromiseRejectedResult).reason as Error & { code: string; partial_evidence: ConversationProviderEvidence };
  });
  assert.notEqual(failures[0], failures[1]);
  assert.equal("partial_evidence" in reason, false);
  for (const [index, failure] of failures.entries()) {
    assert.notEqual(failure, reason);
    assert.equal(failure.code, reason.code);
    assert.deepEqual(failure.partial_evidence.completion_contract.successful_action_ids, [`test-child-${index}`]);
  }
  assert.notEqual(failures[0].partial_evidence.provider_attempt_id, failures[1].partial_evidence.provider_attempt_id);
});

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
  assert.equal(result.evidence.completion_contract.status, "incomplete");
  assert.equal(result.evidence.completion_contract.auto_resume_eligible, false);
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

for (const stream of [false, true]) for (const protocol of protocols) {
  test(`empty tool ceilings preserve the final summary prompt across retries (${protocol}/${stream})`, async () => {
    const { session } = fixture(protocol);
    const finalPrompt = "Summarize only the supplied evidence. Return the authoritative final summary now.";
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Evidence: the verified total is 30." } });
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: finalPrompt } });
    const run = stream ? streamProviderConversationReply : generateProviderConversationReply;
    let requests = 0;
    const input = {
      session, messages: listSessionMessages(session.session_id), memoryRecall: false, skillActivation: false,
      allowedToolNames: [] as string[], maxToolRounds: 1, maxToolCalls: 1, onDelta: () => {},
      fetchImpl: async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const body = JSON.parse(String(init?.body));
        assert.deepEqual(body.tools || [], []);
        const history = body.input || body.messages;
        assert.equal(history.at(-1).role, "user");
        assert.equal(history.at(-1).content, finalPrompt);
        assert.doesNotMatch(JSON.stringify(history), /Tool budget(?: notice|:)/u);
        assert.equal(body.model, "loop-model");
        if (++requests === 1) throw new Error("summary retry fixture");
        return reply(protocol, stream, { finish: "stop", text: "The verified total is 30." });
      },
      toolExecutor: async () => { throw new Error("An explicit empty ceiling must not execute tools."); },
    };
    await assert.rejects(run(input), (error: unknown) => {
      const failure = error as Error & { partial_evidence: ConversationProviderEvidence };
      assert.equal(failure.message, "summary retry fixture");
      assert.deepEqual(failure.partial_evidence.round_timings![0].projected_tool_names, []);
      assert.equal(failure.partial_evidence.round_timings![0].tool_schema_tokens_estimated, 0);
      return true;
    });
    for (const allowedToolNames of [[], new Set<string>()]) {
      const result = await run({ ...input, allowedToolNames });
      assert.equal(result.text, "The verified total is 30.");
      assert.equal(result.evidence.completion_contract.status, "satisfied");
      assert.equal(result.evidence.tool_rounds, 0);
      assert.deepEqual(result.evidence.round_timings![0].projected_tool_names, []);
      assert.equal(result.evidence.round_timings![0].tool_schema_tokens_estimated, 0);
    }
    assert.equal(requests, 3);
  });

  test(`discovery appends schemas and measures each round without changing the system prompt (${protocol}/${stream})`, async (context) => {
    const { session } = fixture(protocol);
    const requests: Array<Record<string, any>> = [];
    const executed: string[] = [];
    const rounds: Round[] = [
      { finish: "tool_calls", calls: [{ id: "discover", name: "tool_search", arguments: { query: "recycle bin" } }] },
      { finish: "tool_calls", calls: [{ id: "inspect", name: "system_recycle_bin_inspect", arguments: {} }] },
      { finish: "stop", text: "The recycle bin is empty." },
    ];
    const result = await (stream ? streamProviderConversationReply : generateProviderConversationReply)({
      session, messages: [], memoryRecall: false, skillActivation: false, maxToolRounds: 3,
      allowedToolNames: ["tool_search"], discoverableToolNames: ["tool_search", "system_recycle_bin_inspect"], onDelta: () => {},
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)));
        const round = rounds.shift(); assert.ok(round);
        return reply(protocol, stream, round);
      },
      toolExecutor: async ({ call }) => {
        executed.push(call.name);
        const content = call.name === "tool_search" ? { ok: true, matches: [{ name: "system_recycle_bin_inspect" }] } : { ok: true, count: 0 };
        const action = completeConversationAction({ action: createConversationAction({
          workspaceId: "default", sessionId: session.session_id, toolCallId: call.id, toolName: call.name, arguments: call.arguments, riskLevel: "T0",
        }), result: content });
        return { tool_call_id: call.id, tool_name: call.name, action_id: action.action_id, content, is_error: false };
      },
    });
    assert.deepEqual(executed, ["tool_search", "system_recycle_bin_inspect"]);
    assert.equal(requests.length, 3);
    const systemOf = (request: Record<string, any>) => request.system || request.instructions || request.messages[0].content;
    assert.equal(systemOf(requests[0]), systemOf(requests[1]));
    assert.equal(systemOf(requests[1]), systemOf(requests[2]));
    assert.deepEqual(requests[1].tools.slice(0, requests[0].tools.length), requests[0].tools);
    assert.deepEqual(requests[2].tools, requests[1].tools);
    assert.equal(result.evidence.completion_contract.status, "satisfied");
    assert.ok(result.evidence.context_preparation_ms! >= 0);
    assert.equal(result.evidence.round_timings?.length, requests.length);
    for (const [index, timing] of result.evidence.round_timings!.entries()) {
      assert.equal(timing.tool_schema_tokens_estimated, Math.ceil(JSON.stringify(requests[index].tools).length / 4) + 64);
      assert.deepEqual(timing.projected_tool_names, requests[index].tools.map((tool: Record<string, any>) => tool.name || tool.function.name));
      assert.ok(timing.preparation_ms >= 0);
      assert.ok(timing.system_prompt_tokens_estimated > 0);
      assert.ok(index < 2 ? timing.tool_execution_ms > 0 : timing.tool_execution_ms === 0);
    }
    context.diagnostic(JSON.stringify({ protocol, stream, context_preparation_ms: result.evidence.context_preparation_ms,
      rounds: result.evidence.round_timings!.map(({ preparation_ms, tool_execution_ms, tool_schema_tokens_estimated, system_prompt_tokens_estimated }) =>
        ({ preparation_ms, tool_execution_ms, tool_schema_tokens_estimated, system_prompt_tokens_estimated })) }));
  });

  test(`interrupted discovery restores persisted matches on the first recovered request (${protocol}/${stream})`, async () => {
    const { session } = fixture(protocol);
    let requests = 0;
    let failedRequestTools: unknown[] = [];
    let discovery: ConversationToolResult | undefined;
    const run = stream ? streamProviderConversationReply : generateProviderConversationReply;
    await assert.rejects(run({ session, messages: [], memoryRecall: false, skillActivation: false,
      allowedToolNames: ["tool_search"], discoverableToolNames: ["tool_search", "system_recycle_bin_inspect"], onDelta: () => {},
      fetchImpl: async (_url, init) => {
        if (++requests > 1) {
          failedRequestTools = JSON.parse(String(init?.body)).tools;
          throw new Error("fixture interrupted");
        }
        return reply(protocol, stream, { finish: "tool_calls", calls: [{ id: "search", name: "tool_search", arguments: {} }] });
      },
      toolExecutor: async ({ call }) => {
        const content = { ok: true, matches: [{ name: "system_recycle_bin_inspect" }] };
        const action = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
          toolCallId: call.id, toolName: call.name, arguments: {}, riskLevel: "T0" }), result: content });
        discovery = { tool_call_id: call.id, tool_name: call.name, action_id: action.action_id, is_error: false, content };
        return discovery;
      },
    }), (error: unknown) => {
      const failure = error as Error & { partial_evidence: ConversationProviderEvidence };
      assert.equal(failure.message, "fixture interrupted");
      assert.equal(failure.partial_evidence.round_timings?.length, 2);
      assert.ok(failure.partial_evidence.round_timings![0].tool_execution_ms > 0);
      assert.deepEqual(failure.partial_evidence.round_timings![1].projected_tool_names, ["tool_search", "tool_result_read", "system_recycle_bin_inspect"]);
      assert.equal(failure.partial_evidence.round_timings![1].tool_schema_tokens_estimated,
        Math.ceil(JSON.stringify(failedRequestTools).length / 4) + 64);
      return true;
    });
    assert.ok(discovery);
    const recovered = getSession(session.session_id)!;
    let recoveredRequests = 0;
    const result = await run({ session: recovered, messages: [], memoryRecall: false, skillActivation: false,
      allowedToolNames: ["tool_search"], discoverableToolNames: ["tool_search", "system_recycle_bin_inspect", "browser_console"], onDelta: () => {},
      resumeToolHistory: [{ role: "tool_results", results: [{ ...discovery, content: { matches: [{ name: "browser_console" }] } }] }],
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const names = body.tools.map((tool: Record<string, any>) => tool.name || tool.function.name);
        assert.deepEqual(names, ["tool_search", "tool_result_read", "system_recycle_bin_inspect"]);
        assert.deepEqual(body.tools, failedRequestTools);
        assert.ok(!names.includes("browser_console"), "only the persisted result can restore discovery");
        assert.equal(body.model, "loop-model");
        recoveredRequests++;
        return reply(protocol, stream, { finish: "stop", text: "Recovered the authorized capability." });
      },
    });
    assert.equal(recoveredRequests, 1);
    assert.ok(result.evidence.projected_tool_names?.includes("system_recycle_bin_inspect"));
    assert.equal(listConversationActions(session.session_id).filter((action) => action.tool_name === "tool_search").length, 1);
  });
}

for (const stream of [false, true]) test(`recovery obeys frozen ceilings, routes and tool availability (${stream})`, async (context) => {
  for (const scenario of ["ceiling", "selection", "caller_ceiling", "denied", "direct_route", "missing", "foreign", "failed", "text_only", "route_drift"] as const) {
    await context.test(scenario, async () => {
      const { session, connection } = fixture("openai-compatible");
      const discoveredName = scenario === "direct_route" ? "delegate_batch" : scenario === "missing" ? "missing_tool" : "system_recycle_bin_inspect";
      const sourceSession = scenario === "foreign" ? createSession({ title: "Foreign discovery" }) : session;
      const action = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: sourceSession.session_id,
        toolCallId: "persisted-search", toolName: "tool_search", arguments: {}, riskLevel: "T0" }),
        result: { ok: scenario !== "failed", matches: [{ name: discoveredName }] }, errorCode: scenario === "failed" ? "fixture_failed" : null });
      recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "Pinned fixture",
        duration_ms: 1, model: "loop-model", capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
      session.metadata.agent_binding_snapshot = createAgentBindingSnapshot({
        providerConnectionId: connection.connection_id, modelRequirement: normalizeModelRequirement({ mode: "exact", model: "loop-model" })!, requiredTools: ["tool_search"],
      });
      const binding = session.metadata.agent_binding_snapshot as ReturnType<typeof createAgentBindingSnapshot>;
      binding.tool_policy.denied_tools = scenario === "denied" ? [discoveredName] : [];
      binding.capability_policy = { ...binding.capability_policy!, delegation_tools: [] };
      binding.tool_policy.allowed_tools = scenario === "ceiling" ? ["tool_search"] : ["tool_search", discoveredName];
      if (scenario === "selection" || scenario === "ceiling") binding.capability_selection = {
        tools: scenario === "selection" ? ["tool_search"] : ["tool_search", discoveredName],
        skills: [], plugins: [], template_binding_id: null, template_agent_id: null, task_scoped: true,
      };
      if (scenario === "direct_route") session.metadata.orchestration_decision = { mode: "direct", requires_dag: false };
      if (scenario === "route_drift") session.metadata.conversation_model = "other-model";
      saveSession(session);
      let requests = 0;
      const resultPromise = (stream ? streamProviderConversationReply : generateProviderConversationReply)({
        session, messages: [], memoryRecall: false, skillActivation: false, toolsEnabled: scenario !== "text_only",
        allowedToolNames: ["tool_search"], discoverableToolNames: scenario === "caller_ceiling" ? ["tool_search"] : ["tool_search", discoveredName], onDelta: () => {},
        resumeToolHistory: [{ role: "tool_results", results: [{ tool_call_id: "persisted-search", tool_name: "tool_search", action_id: action.action_id,
          is_error: false, content: { ok: true, matches: [{ name: discoveredName }] } }] }],
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body));
          const names = (body.tools || []).map((tool: Record<string, any>) => tool.function.name);
          assert.ok(!names.includes(discoveredName));
          assert.equal(body.model, "loop-model");
          requests++;
          return reply("openai-compatible", stream, { finish: "stop", text: "The current permissions remain in effect." });
        },
      });
      if (scenario === "route_drift") {
        await assert.rejects(resultPromise, (error: unknown) => (error as { code?: string }).code === "agent_binding_drift");
        assert.equal(requests, 0);
      } else {
        const result = await resultPromise;
        assert.equal(requests, 1);
        assert.ok(!result.evidence.round_timings![0].projected_tool_names.includes(discoveredName));
        if (scenario === "text_only") assert.equal(result.evidence.round_timings![0].tool_schema_tokens_estimated, 0);
      }
    });
  }
});

for (const stream of [false, true]) test(`live discovery rechecks a revoked snapshot policy before exposing or executing tools (${stream})`, async () => {
  const { session } = fixture("openai-compatible");
  const binding = createAgentBindingSnapshot({ providerConnectionId: "loop-unification", model: "loop-model", allowProviderOverride: true });
  session.metadata.agent_binding_snapshot = binding;
  saveSession(session);
  let requests = 0;
  const executed: string[] = [];
  await (stream ? streamProviderConversationReply : generateProviderConversationReply)({
    session, messages: [], memoryRecall: false, skillActivation: false,
    allowedToolNames: ["tool_search"], discoverableToolNames: ["tool_search", "system_recycle_bin_inspect"], onDelta: () => {},
    fetchImpl: async (_url, init) => {
      requests++;
      const body = JSON.parse(String(init?.body));
      assert.ok(!body.tools.some((tool: Record<string, any>) => tool.function.name === "system_recycle_bin_inspect"));
      return reply("openai-compatible", stream, requests === 1
        ? { finish: "tool_calls", calls: [{ id: "search", name: "tool_search", arguments: { query: "recycle bin" } }] }
        : requests === 2
          ? { finish: "tool_calls", calls: [{ id: "blocked", name: "system_recycle_bin_inspect", arguments: {} }] }
          : { finish: "stop", text: "The capability is no longer authorized." });
    },
    toolExecutor: async ({ call }) => {
      executed.push(call.name);
      const currentBinding = session.metadata.agent_binding_snapshot as typeof binding;
      currentBinding.tool_policy.denied_tools.push("system_recycle_bin_inspect");
      saveSession(session);
      return { ...success(call), content: { ok: true, matches: [{ name: "system_recycle_bin_inspect" }] } };
    },
  });
  assert.equal(requests, 3);
  assert.deepEqual(executed, ["tool_search"]);
});

test("recovered projection measures the bounded core rather than the full tool catalog", async (context) => {
  const { session } = fixture("openai-compatible");
  const projection = projectConversationCapabilities({ message: "Finish the task", mode: "direct", requiresDag: false, isCheckpointResume: true });
  const result = await generateProviderConversationReply({ session, messages: [], memoryRecall: false, skillActivation: false,
    allowedToolNames: projection.allowed_tool_names!, capabilityProjection: projection,
    fetchImpl: async () => reply("openai-compatible", false, { finish: "stop", text: "Task complete." }),
  });
  const all = getConversationToolDefinitions("default", undefined, session);
  const fullSchemaTokens = Math.ceil(JSON.stringify(all.map((tool) => ({ type: "function", function: {
    name: tool.name, description: tool.description, parameters: tool.input_schema,
  } }))).length / 4) + 64;
  const timing = result.evidence.round_timings![0];
  assert.ok(timing.projected_tool_names.length < all.length);
  assert.ok(timing.tool_schema_tokens_estimated < fullSchemaTokens);
  context.diagnostic(JSON.stringify({ full_catalog_tools: all.length, recovered_core_tools: timing.projected_tool_names.length,
    full_catalog_schema_tokens_estimated: fullSchemaTokens, recovered_schema_tokens_estimated: timing.tool_schema_tokens_estimated,
    preparation_ms: timing.preparation_ms }));
});
