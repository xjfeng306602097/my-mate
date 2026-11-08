import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.js";
import { DISCOVERY_DIRECT_TOOL_NAMES } from "../src/conversation-capability-projection.js";
import type { NodeProvisioner } from "../src/node-provisioner.js";
import { WorkerRuntimeDispatcher } from "../src/worker-runtime-dispatcher.js";
import type { RuntimeWorkerHub } from "../src/runtime-worker-hub.js";
import { createStubExecutionAdapter, postJson, resetTestRoot, startTestServer } from "./helpers.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, transitionTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { createAgentBindingSnapshot, createAgentRun, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentDagRetryPlan, getAgentTask, listAgentDagGates, saveAgentDag, saveAgentTask } from "../src/agent-orchestration-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import type { RuntimeWorkerJob, WorkerEvidence, WorkerEvent } from "../src/runtime-protocol.js";
import type { RuntimeDispatchResult } from "../src/runtime-dispatcher.js";
import { getConversationTurnLease } from "../src/conversation-turn-lease-store.js";
import { buildRuntimeWorkerJob } from "../src/runtime-protocol.js";
import { createRuntimeJobRecord, saveRuntimeJobRecord } from "../src/runtime/runtime-job-store.js";
import type { DispatchEnvelope } from "../src/types.js";
import { setTaskExecutionRoutePreference } from "../src/task-execution-route.js";
import { updateMemorySettings } from "../src/memory-settings-store.js";
import { setWebRequestForTests } from "../src/web-capabilities.js";
import { WebNetworkError } from "../src/web-network.js";
import { projectConversationCompletionContext } from "../src/conversation-capability-projection.js";

for (const complete of [true, false]) {
test(`a child turn at its tool limit ${complete ? "saves terminal prose as incomplete at the explicit budget" : "keeps truncated output resumable without standalone auto-replay"}`, async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture();
  session.metadata = { ...session.metadata, subagent: true };
  saveSession(session);
  let calls = 0;
  const app = createApp({ conversation: { fetchImpl: async () => {
    calls += 1;
    const delta = calls === 1
      ? { tool_calls: [{ index: 0, id: "read-clock", type: "function", function: { name: "system_clock_read", arguments: "{}" } }] }
      : { content: complete ? "The clock reading is ready." : "I will continue reading the clock before delivering the answer." };
    return new Response(`data: ${JSON.stringify({ model: "boundary-model", choices: [{ delta,
      finish_reason: calls === 1 ? "tool_calls" : complete ? "stop" : "length" }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } });
  } } });
  const response = await app.locals.streamConversationTurn({ sessionId: session.session_id,
    content: "Read the system clock and report the result.", allowedToolNames: ["system_clock_read"], maxToolRounds: 1,
    onDelta: () => {} });
  assert.equal(calls, 2 + response.providerEvidence.continuation_rounds);
  assert.equal(response.providerEvidence.tool_round_limit_reached, true);
  assert.equal(response.providerEvidence.completion_contract.status, "incomplete");
  assert.equal(response.providerEvidence.completion_contract.auto_resume_eligible, false);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "resumable");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.resume_attempts, 0);
  if (!complete) assert.doesNotMatch(getLatestTaskCheckpoint(session.session_id)?.next_action || "", /workspace_status|coding/iu);
  assert.equal(listSessionMessages(session.session_id).filter(message => message.role === "user").length, 1);
});
}

for (const requiresWebEvidence of [false, true]) {
test(`a failed Web lookup retains its network receipt with explicit evidence required=${requiresWebEvidence}`, async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture();
  let calls = 0;
  setWebRequestForTests(async () => { throw new WebNetworkError("web_dns_timeout", "Public DNS verification timed out."); });
  try {
    const app = createApp({ conversation: { fetchImpl: async () => {
      calls += 1;
      const delta = calls === 1
        ? { tool_calls: [{ index: 0, id: "fetch-weather", type: "function", function: {
          name: "web_fetch", arguments: JSON.stringify({ url: "https://www.weather.com.cn/weather/101280101.shtml" }),
        } }] }
        : { content: "无法确认广州今天的实时天气，因为公共 DNS 校验超时。" };
      return new Response(`data: ${JSON.stringify({ model: "boundary-model", choices: [{ delta,
        finish_reason: calls === 1 ? "tool_calls" : "stop" }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } });
    } } });
    const request = "广州今天的天气如何？适合做什么";
    const response = await app.locals.streamConversationTurn({ sessionId: session.session_id,
      content: request, allowedToolNames: ["web_fetch"], maxToolRounds: 1, onDelta: () => {},
      ...(requiresWebEvidence ? { completionContext: {
        ...projectConversationCompletionContext({ message: request, mode: "direct", requiresDag: false }), requires_web_evidence: true,
      } } : {}),
    });
    const contract = response.providerEvidence.completion_contract;
    assert.equal(contract.status, "incomplete");
    assert.equal(contract.auto_resume_eligible, false);
    assert.equal(contract.failed_action_ids.length, 1);
    assert.equal(listSessionMessages(session.session_id).some(message => JSON.stringify(message.content).includes("web_dns_timeout")), true);
    const checkpoint = getLatestTaskCheckpoint(session.session_id);
    assert.equal(checkpoint?.status, "resumable");
    assert.match(checkpoint?.next_action || "", /saved evidence|explicit tool budget/u);
    assert.doesNotMatch(checkpoint?.next_action || "", /workspace_status|coding/iu);
    if (requiresWebEvidence) assert.equal(checkpoint?.auto_resume_eligible, false);
    assert.equal(checkpoint?.resume_attempts, 0);
    assert.equal(calls, 2);
  } finally {
    setWebRequestForTests(null);
  }
});
}

test("a no-file common-knowledge question calls only the answering Provider, not a file classifier", async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture();
  let calls = 0;
  let observedBody = "";
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    calls += 1;
    observedBody = String(init?.body);
    return new Response([
      `data: ${JSON.stringify({ model: "boundary-model", choices: [{ delta: { content: "Blue light is scattered more strongly." } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}\n\n`,
      "data: [DONE]\n\n",
    ].join(""), { headers: { "content-type": "text/event-stream" } });
  } } });
  const response = await app.locals.streamConversationTurn({ sessionId: session.session_id,
    content: "请用一句话解释天空为什么是蓝色的，只回答这个常识问题，不联网，不创建文件，不委派子 Agent。", onDelta: () => {} });
  assert.equal(calls, 1);
  assert.doesNotMatch(observedBody, /FILE_OPERATION_CLASSIFICATION|INTENT_ROUTER_V1/);
  const body = JSON.parse(observedBody);
  const names = body.tools.map((tool: { function: { name: string } }) => tool.function.name);
  assert.equal(names.includes("tool_search"), true, names.join(","));
  assert.equal(names.includes("task_checklist_update"), true, names.join(","));
  assert.equal(names.includes("workspace_run_command"), false);
  assert.equal(names.includes("web_fetch"), false);
  assert.deepEqual([...names].sort(), [...DISCOVERY_DIRECT_TOOL_NAMES, "tool_result_read"].sort());
  assert.doesNotMatch(body.messages[0].content, /Enabled Skill catalog|Highlighted Skill descriptions/);
  assert.equal(response.assistantMessage.content.capability_projection?.profile, "general_direct", JSON.stringify({
    source: response.assistantMessage.content.response_source, keys: Object.keys(response.assistantMessage.content),
    error: getLatestTaskCheckpoint(session.session_id)?.last_error_message,
  }));
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
});

for (const prompt of [
  "用 web_fetch 读取 openai/codex 和 anomalyco/opencode 的 README，列出用途及安装命令并附来源。",
  "实际读取 Pydantic v2.14.2 发布配置，使用 web_fetch，format=text、max_chars=1000、find=requires-python。只依据 find 返回片段回答 Python 要求并给出来源；没有匹配就如实说明。",
  "使用 web_search 查询当前版本的 Requires-Python 并给出来源。",
  "联网核实 requests 和 httpx 的当前版本及 Python 版本要求。",
]) test(`fresh read-only Web lookup avoids a paid file classifier: ${prompt}`, async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture();
  session.current_goal = prompt;
  saveSession(session);
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: prompt } });
  let calls = 0;
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    calls++;
    assert.doesNotMatch(String(init?.body), /FILE_OPERATION_CLASSIFICATION|INTENT_ROUTER_V1/u);
    return new Response('data: {"choices":[{"delta":{"content":"Source unavailable; no verified values."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  } } });
  await app.locals.streamConversationTurn({ sessionId: session.session_id, resumeLatestUser: true, onDelta: () => undefined });
  assert.equal(calls, 1);
});

test("an explicit single PDF request still reaches file classification", async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture();
  const prompt = "联网查资料，给我 PDF。";
  session.current_goal = prompt;
  saveSession(session);
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: prompt } });
  let classifiers = 0;
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    if (String(init?.body).includes("FILE_OPERATION_CLASSIFICATION")) {
      classifiers++;
      return Response.json({ choices: [{ message: { content: '{"operation":"none","confidence":1}' }, finish_reason: "stop" }] });
    }
    return new Response('data: {"choices":[{"delta":{"content":"No verified source is available."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  } } });
  await app.locals.streamConversationTurn({ sessionId: session.session_id, resumeLatestUser: true, onDelta: () => undefined });
  assert.equal(classifiers, 1);
});

test("a no-file translation mentioning Agent collaboration uses only the answering Provider", async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture();
  let calls = 0;
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    calls += 1;
    assert.doesNotMatch(String(init?.body), /FILE_OPERATION_CLASSIFICATION|INTENT_ROUTER_V1/);
    return new Response('data: {"choices":[{"delta":{"content":"Multi-agent collaboration needs to reduce duplicated context."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  } } });
  const response = await app.locals.streamConversationTurn({ sessionId: session.session_id,
    content: "请把这句话翻译成英文：多 Agent 协作需要减少重复上下文，不要联网，不创建文件。", onDelta: () => {} });
  assert.equal(calls, 1);
  assert.equal(response.assistantMessage.content.capability_projection.profile, "general_direct");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
});

test("a discovery-first direct turn expands and executes real tools without changing the route", async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture();
  let calls = 0;
  let initialSystem = "";
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const names = body.tools.map((tool: { function: { name: string } }) => tool.function.name);
    calls += 1;
    if (calls === 1) {
      initialSystem = body.messages[0].content;
      assert.equal(names.includes("system_host_info"), false);
    } else {
      assert.equal(body.messages[0].content, initialSystem);
      assert.equal(names.includes("system_host_info"), true);
    }
    const delta = calls === 1
      ? { tool_calls: [{ index: 0, id: "discover-host", type: "function", function: { name: "tool_search", arguments: '{"query":"system_host_info"}' } }] }
      : calls === 2
        ? { tool_calls: [{ index: 0, id: "read-host", type: "function", function: { name: "system_host_info", arguments: "{}" } }] }
        : { content: "The verified host information is available." };
    if (calls === 3) {
      const results = body.messages.filter((message: { role: string }) => message.role === "tool");
      assert.equal(JSON.parse(results.at(-1).content).ok, true);
    }
    assert.ok(calls <= 3);
    return new Response(`data: ${JSON.stringify({ model: "boundary-model", choices: [{ delta, finish_reason: calls < 3 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } } });
  const result = await app.locals.streamConversationTurn({ sessionId: session.session_id, content: "Describe my machine", onDelta: () => {} });
  assert.equal(calls, 3);
  assert.equal(result.providerEvidence?.completion_contract.status, "satisfied");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
  assert.equal(getConversationTurnLease("default", session.session_id)?.status, "released");
});

function createWorkerDispatcher(): WorkerRuntimeDispatcher {
  const workerHub = {
    setEventHandler() {},
    setTerminalEventHandler() {},
    setStaleHandler() {},
    addEvidenceListener(_listener: (evidence: WorkerEvidence) => unknown) { return () => {}; },
    registerJobToolBridge() { return () => {}; },
    invalidateJobToolBridge() {},
  } as unknown as RuntimeWorkerHub;
  const provisioner: NodeProvisioner = {
    kind: "test-provisioner",
    async provisionWorker() {
      throw new Error("not used during application startup");
    },
  };
  return new WorkerRuntimeDispatcher(workerHub, provisioner, createStubExecutionAdapter());
}

test("public Worker turn forwards request cancellation to pending Desktop capability approval", async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  session.metadata = { ...session.metadata, execution_boundary: "runtime-worker", agent_binding_snapshot: binding };
  saveSession(session);
  const dispatcher = createWorkerDispatcher();
  let execute!: Parameters<WorkerRuntimeDispatcher["registerJobToolBridge"]>[1];
  dispatcher.registerJobToolBridge = (_job, handler) => { execute = handler; return () => {}; };
  let connected = true;
  dispatcher.dispatchJob = async () => {
    await execute({ call_id: "pending-browser", tool_name: "browser_navigate", arguments: { url: "https://example.com", mode: "isolated" } }, () => { if (!connected) throw new Error("Tool transport disconnected."); });
    throw new Error("Disconnected Desktop approval must not execute.");
  };
  let receivedAbort = false;
  const app = createApp({ dispatcher });
  await assert.rejects(app.locals.streamConversationTurn({ sessionId: session.session_id,
    content: "Open the assigned browser page", allowedToolNames: ["browser_navigate"], onDelta() {},
    onDesktopCapability: async (_request: unknown, signal: AbortSignal) => {
      connected = false;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Desktop capability request signal was not forwarded.")), 1500);
        signal.addEventListener("abort", () => { receivedAbort = true; clearTimeout(timer); resolve(); }, { once: true });
      });
      signal.throwIfAborted();
    },
  }));
  assert.equal(receivedAbort, true);
});

test("startup recovery settles a persisted terminal assistant response without replay", async () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Return the persisted result", autonomy_mode: "autopilot" });
  const user = createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "Return the persisted result" },
  });
  const started = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  const assistant = createSessionMessage({
    session_id: session.session_id,
    role: "orchestrator",
    kind: "text",
    content: {
      text: "The result was already persisted.",
      finish_reason: "stop",
      completion_contract: {
        status: "satisfied",
        reason: "Published the final result.",
        successful_action_ids: [],
        failed_action_ids: [],
      },
    },
  });
  transitionTaskCheckpoint(started, {
    status: "in_progress",
    reason: "turn_started",
    sourceAssistantMessageId: assistant.message_id,
    providerEvidence: {
      response_source: "provider",
      provider_connection_id: "persisted-provider",
      provider: "fixture",
      protocol: "openai-compatible",
      model: "persisted-model",
      requested_model: "persisted-model",
      response_model: "persisted-model",
      usage: { input_tokens: 1, output_tokens: 1 },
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
        status: "satisfied",
        reason: "Published the final result.",
        successful_action_ids: [],
        failed_action_ids: [],
      },
    },
  });
  const app = createApp({
    conversation: { fetchImpl: async () => { throw new Error("Provider replay must be suppressed"); } },
  });

  const recovery = await app.locals.recoverConversationCheckpoints();

  assert.equal(recovery.recovered, 0);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
  assert.equal(getSession(session.session_id)?.status, "completed");
  assert.equal(listSessionMessages(session.session_id).filter((message) => message.role === "orchestrator").length, 1);
});

test("default AgentDag boundary starts with a WorkerRuntimeDispatcher", () => {
  resetTestRoot();
  assert.doesNotThrow(() => createApp({ dispatcher: createWorkerDispatcher() }));
});

test("a stale supplied projection cannot route a fresh clock request through the Provider", async () => {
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
  const session = createSession({ created_by: "clock-regression" });
  createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "今天是几号？" },
  });

  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    resumeLatestUser: true,
    completionContext: {
      schema_version: 1,
      source_user_request: "今天是几号？",
      capability_projection: {
        profile: "general_direct",
        confidence: "low",
        allowed_tool_names: null,
        finalization_mode: "agent_loop",
        reason: "Legacy caller projection.",
      },
    },
    onDelta: () => {},
  });

  assert.equal(providerCalls, 0);
  const content = result.assistantMessage.content as Record<string, any>;
  assert.equal(content.capability_projection?.profile, "clock_lookup");
  assert.equal(content.usage, undefined);
  assert.equal(result.providerEvidence, undefined);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
  assert.equal(getSession(session.session_id)?.status, "completed");
  assert.equal(result.assistantMessage.content.response_source, "deterministic_fallback");
  assert.equal(result.assistantMessage.content.provider, undefined);
});

test("a fresh Chinese weekday request bypasses the answering model and intent classifier", async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture();
  updateMemorySettings({ intelligence: { intent_model_enabled: true } });
  let calls = 0;
  const app = createApp({ conversation: { fetchImpl: async () => { calls += 1; throw new Error("Weekday must not call a model"); } } });
  const response = await app.locals.streamConversationTurn({ sessionId: session.session_id, content: "现在星期几", onDelta: () => {} });
  assert.equal(calls, 0);
  assert.match(response.assistantMessage.content.text, /^今天是星期[一二三四五六日]。$/u);
  assert.equal(response.assistantMessage.content.capability_projection.profile, "clock_lookup");
  assert.equal(response.assistantMessage.content.usage, undefined);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
  assert.equal(getConversationTurnLease("default", session.session_id)?.status, "released");
});

test("a Chinese weekday followup bypasses semantic intent classification as well as the answering model", async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture();
  session.current_goal = "Explain scattering";
  saveSession(session);
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "Previous reply" } });
  updateMemorySettings({ intelligence: { intent_model_enabled: true } });
  let calls = 0;
  const app = createApp({ conversation: { fetchImpl: async () => { calls += 1; throw new Error("Clock must not call a model"); } } });
  const response = await app.locals.streamConversationTurn({ sessionId: session.session_id, content: "现在星期几", onDelta: () => {} });
  assert.equal(calls, 0);
  assert.equal(response.assistantMessage.content.response_source, "deterministic_fallback");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
});

test("a completed turn releases its lease without waiting for model memory extraction", async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture();
  updateMemorySettings({ intelligence: { extraction_mode: "hybrid" } });
  let releaseMemory!: () => void;
  const memoryGate = new Promise<void>((resolve) => { releaseMemory = resolve; });
  let memoryCalls = 0;
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    if (JSON.stringify(body).includes("MEMORY_EXTRACTION_V1")) {
      memoryCalls += 1;
      await memoryGate;
      return Response.json({ model: "boundary-model", choices: [{ message: { role: "assistant", content: '{"memories":[]}' }, finish_reason: "stop" }] });
    }
    return new Response(`data: ${JSON.stringify({ model: "boundary-model", choices: [{ delta: { content: "Hello, ready to help." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } } });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      app.locals.streamConversationTurn({ sessionId: session.session_id, content: "Remember: I always prefer concise Chinese replies. Confirm briefly without tools or delegated work.", allowedToolNames: [], onDelta: () => {} }),
      new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error("Completion waited for memory extraction")), 2_000); }),
    ]);
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
    assert.equal(getConversationTurnLease("default", session.session_id)?.status, "released");
    assert.equal(result.providerEvidence?.completion_contract.status, "satisfied");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(memoryCalls, 1);
  } finally {
    clearTimeout(timeout);
    releaseMemory();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(memoryCalls, 1, "task completion must not run a second extraction for the same user turn");
});

for (const request of ["今天是几号？", "为什么天空是蓝色的？", "Write a sentence about reliability."]) {
  test(`an unrelated fresh request does not resume a stale unfinished task: ${request}`, async () => {
    resetTestRoot();
    const { session } = configureBoundaryFixture();
    session.current_goal = "Start four parallel Agents and synthesize a city report.";
    session.metadata = { ...session.metadata, autonomy_mode: "review_first" };
    saveSession(session);
    const prior = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: session.current_goal } });
    createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "Previous unfinished task." } });
    const old = transitionTaskCheckpoint(beginTaskCheckpoint({ session, sourceUserMessageId: prior.message_id }), {
      status: "resumable", reason: "completion_contract_incomplete", autoResumeEligible: false,
      completionContract: { status: "incomplete", reason: "Old evidence gap", successful_action_ids: [], failed_action_ids: [] },
    });
    let calls = 0;
    const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
      calls += 1;
      assert.doesNotMatch(String(init?.body), /Continuing unfinished work|This turn requires one durable DAG Proposal/);
      return new Response('data: {"model":"boundary-model","choices":[{"delta":{"content":"Reliable software handles failures predictably."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } });
    } } });
    const result = await app.locals.streamConversationTurn({ sessionId: session.session_id, content: request, onDelta: () => {} });
    const checkpoint = getLatestTaskCheckpoint(session.session_id)!;
    assert.equal(checkpoint.status, "completed");
    assert.equal(checkpoint.resume_from_checkpoint_id, null);
    assert.equal(checkpoint.resume_attempts, 0);
    assert.notEqual(checkpoint.source_user_message_id, prior.message_id);
    assert.notEqual(checkpoint.checkpoint_id, old.checkpoint_id);
    assert.equal(checkpoint.route_profile?.orchestration_decision.requires_dag, false);
    assert.equal(result.assistantMessage.content.completion_contract.status, "satisfied");
    assert.equal(calls, request.includes("几号") ? 0 : 1);
  });
}

for (const scenario of ["completed", "new_user", "awaiting_reply", "approval"] as const) {
  test(`startup reconciles legacy deterministic completion without replay: ${scenario}`, async () => {
    resetTestRoot();
    const session = createSession({ initial_message: "What time is it?" });
    session.metadata = { ...session.metadata, orchestration_decision: { mode: "direct", requires_dag: false } };
    if (scenario === "approval") session.status = "waiting_human";
    saveSession(session);
    const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "What time is it?" } });
    const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
    const assistant = createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: {
      text: "The trusted clock answered the request.",
      completion_contract: { status: "satisfied", reason: "Trusted clock", successful_action_ids: [], failed_action_ids: [], awaiting_user_reply: scenario === "awaiting_reply" },
    } });
    transitionTaskCheckpoint(checkpoint, { status: "completed", reason: "turn_completed", sourceAssistantMessageId: assistant.message_id });
    if (scenario === "new_user") createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "A new unfinished task" } });
    let calls = 0;
    const app = createApp({ conversation: { fetchImpl: async () => { calls += 1; throw new Error("No replay"); } } });
    await app.locals.recoverConversationCheckpoints();
    assert.equal(getSession(session.session_id)?.status, scenario === "completed" ? "completed" : scenario === "approval" ? "waiting_human" : "draft");
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
    assert.equal(listSessionMessages(session.session_id).filter((message) => message.role === "orchestrator").length, 1);
    assert.equal(calls, 0);
  });
}

test("Desktop startup reconciles historical DAG receipts without auto-running them", async () => {
  const previousDesktopRuntime = process.env.MY_MATE_DESKTOP_RUNTIME;
  process.env.MY_MATE_DESKTOP_RUNTIME = "1";
  try {
    resetTestRoot();
    const { session, binding } = configureBoundaryFixture();
    const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Historical desktop DAG", objective: "Inspect the interrupted dispatch.", orchestratorBinding: binding, createdBy: "test", idempotencyKey: "desktop-historical-receipt" });
    const added = addAgentDagTask({ dag, name: "Historical work", objective: "Return the historical result.", binding, allowedTools: [], idempotencyKey: "desktop-historical-node" });
    const run = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id, metadata: { execution_generation: 1 } });
    const task = getAgentTask("default", added.task.task_id)!;
    task.status = "running";
    task.assigned_agent_run_id = run.agent_run_id;
    saveAgentTask(task);
    const node = dag.nodes.find((candidate) => candidate.node_id === added.node.node_id)!;
    node.status = "running";
    node.metadata = { ...node.metadata, execution_generation: 1 };
    dag.status = "running";
    saveAgentDag(dag);

    const jobs: RuntimeWorkerJob[] = [];
    const app = createApp({ dispatcher: completingWorkerDispatcher(jobs), agentDagExecutionBoundary: "runtime-worker" });
    const recovery = await app.locals.recoverAgentDags();
    const recovered = getAgentDag("default", dag.dag_id)!;

    assert.equal(recovery.recovered, 1);
    assert.deepEqual(recovery.resumed, []);
    assert.equal(recovered.status, "waiting_human");
    assert.equal(recovered.nodes[0]?.status, "blocked");
    assert.equal(jobs.length, 0, "Desktop startup must not execute historical DAG work.");
    assert.ok(listAgentDagGates("default", dag.dag_id).some((gate) => gate.category === "dispatch_receipt" && gate.status === "pending"));
    assert.equal(getAgentDagRetryPlan("default", dag.dag_id).reason_code, "agent_dag_dispatch_receipt_pending");
  } finally {
    if (previousDesktopRuntime === undefined) delete process.env.MY_MATE_DESKTOP_RUNTIME;
    else process.env.MY_MATE_DESKTOP_RUNTIME = previousDesktopRuntime;
  }
});

test("Desktop startup runs a DAG that the restart interrupted moments ago (docs/146 U-27)", async () => {
  const previousDesktopRuntime = process.env.MY_MATE_DESKTOP_RUNTIME;
  process.env.MY_MATE_DESKTOP_RUNTIME = "1";
  try {
    resetTestRoot();
    const { session, binding } = configureBoundaryFixture();
    // medxv4 after recovery: the DAG is ready again and its node is queued,
    // but no runner exists in the new process.
    const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Interrupted DAG", objective: "Finish the delegated work.", orchestratorBinding: binding, createdBy: "test", idempotencyKey: "desktop-interrupted" });
    addAgentDagTask({ dag, name: "Delegated work", objective: "Return the result.", binding, allowedTools: [], idempotencyKey: "desktop-interrupted-node" });
    dag.status = "ready";
    saveAgentDag(dag);

    const jobs: RuntimeWorkerJob[] = [];
    const app = createApp({ dispatcher: completingWorkerDispatcher(jobs), agentDagExecutionBoundary: "runtime-worker" });
    await app.locals.recoverAgentDags();
    await app.locals.waitForAgentDagSupervisorIdle();
    assert.equal(jobs.length, 1, "the interrupted DAG must not wait for someone to press Run");
    assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
  } finally {
    if (previousDesktopRuntime === undefined) delete process.env.MY_MATE_DESKTOP_RUNTIME;
    else process.env.MY_MATE_DESKTOP_RUNTIME = previousDesktopRuntime;
  }
});

function configureBoundaryFixture(maxToolRounds?: number) {
  const connection = upsertProviderConnection({
    connection_id: "worker-boundary-provider", name: "Worker boundary provider", agent_runtime: "glm",
    provider: "fixture", protocol: "openai-compatible", base_url: "https://provider.example",
    models: ["boundary-model"], default_model: "boundary-model", api_key: "fixture-key", credential_source: "managed", status: "active", metadata: {},
    ...(maxToolRounds === undefined ? {} : { max_tool_rounds: maxToolRounds }),
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "boundary-model" });
  upsertAgentDefinition({ agentId: "boundary-worker", name: "Boundary worker", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "boundary-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 },
    workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  } });
  const binding = createAgentBindingSnapshot({ agentId: "boundary-worker" });
  const session = createSession({ title: "Worker boundary", agent_id: binding.agent_id, provider_connection_id: connection.connection_id, model: "boundary-model", autonomy_mode: "autopilot" });
  return { session, binding };
}

test("delegated capability projection preserves the frozen worker deny ceiling", async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  binding.tool_policy.allowed_tools = ["workspace_read_text", "web_fetch"];
  binding.tool_policy.denied_tools = ["web_fetch"];
  session.metadata = { ...session.metadata, subagent: true, agent_binding_snapshot: binding };
  saveSession(session);
  let wireTools: string[] = [];
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    wireTools = body.tools.map((tool: { function: { name: string } }) => tool.function.name);
    return new Response('data: {"choices":[{"delta":{"content":"Local review completed."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
  } } });
  const result = await app.locals.streamConversationTurn({ sessionId: session.session_id,
    content: "Inspect the local Workspace for this running DAG.", allowedToolNames: ["workspace_read_text", "web_fetch"], onDelta: () => {} });
  assert.equal(result.providerEvidence.completion_contract.status, "satisfied");
  assert.ok(wireTools.includes("workspace_read_text"));
  assert.equal(wireTools.includes("web_fetch"), false);
  assert.equal(wireTools.includes("workspace_run_command"), false);
  assert.equal(wireTools.includes("dag_propose"), false);
});

test("delegated recovery replaces a stale Web requirement with its frozen task contract", async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  session.metadata = { ...session.metadata, subagent: true, agent_binding_snapshot: binding };
  saveSession(session);
  const objective = "Prepare a UX design from the supplied local requirements. Do not browse.";
  const projection = { profile: "general_direct" as const, confidence: "high" as const, allowed_tool_names: [], finalization_mode: "agent_loop" as const, reason: "Frozen local design task." };
  const app = createApp({ agentDagExecutionBoundary: "control-plane-in-process", conversation: { fetchImpl: async () => new Response(
    `data: ${JSON.stringify({ model: "boundary-model", choices: [{ delta: { content: "The local design covers login, task columns and persistent drag ordering using the supplied REST contract." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  ) } });
  await app.locals.streamConversationTurn({ sessionId: session.session_id, content: objective, allowedToolNames: [],
    completionContext: { schema_version: 1, source_user_request: objective, requires_web_evidence: true, capability_projection: projection }, onDelta: () => {} });
  const initial = getLatestTaskCheckpoint(session.session_id)!;
  assert.equal(initial.route_profile?.requires_web_evidence, true);
  assert.equal(initial.status, "resumable");
  await app.locals.streamConversationTurn({ sessionId: session.session_id, resumeLatestUser: true, allowedToolNames: [],
    completionContext: { schema_version: 1, source_user_request: objective, capability_projection: projection }, onDelta: () => {} });
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.route_profile?.requires_web_evidence, true);
  const result = await app.locals.streamConversationTurn({ sessionId: session.session_id, resumeLatestUser: true, allowedToolNames: [],
    completionContext: { schema_version: 1, source_user_request: objective, requires_web_evidence: false, capability_projection: projection }, onDelta: () => {} });
  const recovered = getLatestTaskCheckpoint(session.session_id)!;
  assert.equal(recovered.source_user_message_id, initial.source_user_message_id);
  assert.equal(recovered.route_profile?.requires_web_evidence, false);
  assert.equal(recovered.status, "completed", result.providerEvidence?.completion_contract.reason);
  assert.equal(result.providerEvidence?.completion_contract.status, "satisfied");
});

test("a caller tool-round budget counts batched rounds, not individual actions", async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture(2);
  session.metadata = { ...session.metadata, subagent: true };
  saveSession(session);
  let calls = 0;
  const app = createApp({ agentDagExecutionBoundary: "control-plane-in-process", conversation: { fetchImpl: async () => {
    calls += 1;
    const delta = calls <= 2 ? { tool_calls: Array.from({ length: 3 }, (_, index) => ({ index, id: `batch-${calls}-${index}`, type: "function",
      function: { name: "tool_search", arguments: JSON.stringify({ query: `unregistered-task-${calls}-${index}` }) } })) } : { content: "Both local tool-discovery batches completed." };
    return new Response(`data: ${JSON.stringify({ model: "boundary-model", choices: [{ delta, finish_reason: calls <= 2 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } });
  } } });
  const result = await app.locals.streamConversationTurn({ sessionId: session.session_id, content: "Execute two batches of three local capability lookups, then deliver the result.",
    allowedToolNames: ["tool_search"], maxToolRounds: 2, onDelta: () => {} });
  assert.equal(calls, 3, JSON.stringify({ rounds: result.providerEvidence?.tool_rounds, limit: result.providerEvidence?.tool_round_limit_reached,
    contract: result.providerEvidence?.completion_contract, text: result.assistantMessage.content.text }));
  assert.equal(result.providerEvidence?.tool_rounds, 2);
  assert.equal(result.providerEvidence?.completion_contract.status, "incomplete");
  const successful = result.providerEvidence!.completion_contract.successful_action_ids;
  assert.equal(successful.length, 6);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "resumable");
});

function completingWorkerDispatcher(jobs: RuntimeWorkerJob[]) {
  const dispatcher = createWorkerDispatcher();
  dispatcher.dispatchJob = async (job) => {
    jobs.push(job);
    const sessionId = String(job.envelope.input_payload.conversation_session_id);
    assert.equal(getConversationTurnLease("default", sessionId)?.status, "active");
    const eventBase = { worker_id: "boundary-worker", job_id: job.job_id, run_id: job.run_id, node_run_id: job.node_run_id, created_at: new Date().toISOString() };
    return { status: "accepted", worker_events: [{
      ...eventBase, kind: "worker.handoff", event_id: `${job.job_id}:handoff`, idempotency_key: `${job.job_id}:handoff`, sequence: 1,
      handoff: { node_id: job.node_id, port: "output", content: { summary: "Worker completed the assigned analysis." }, created_at: new Date().toISOString() },
    } as WorkerEvent, {
      kind: "worker.completed", event_id: `${job.job_id}:complete`, idempotency_key: `${job.job_id}:complete`,
      ...eventBase, sequence: 2,
      report: { status: "completed", progress: { message: "Worker completed the assigned analysis." } },
    } as WorkerEvent] } as RuntimeDispatchResult;
  };
  return dispatcher;
}

function persistCreatedWorkerTurn(session: ReturnType<typeof createSession>, checkpointId: string): void {
  const runId = `conversation-worker:${session.session_id}:startup-recovery`;
  const nodeRunId = "conversation-turn:startup-recovery";
  const job = buildRuntimeWorkerJob({
    run_id: runId,
    node_run_id: nodeRunId,
    template_id: "conversation-turn",
    template_version: 1,
    workspace_id: session.workspace_id || "default",
    requested_by: session.created_by || "test",
    intent: "Continue the Worker analysis",
    node_id: nodeRunId,
    node_name: "Agent conversation turn",
    node_type: "conversation_turn",
    agent_id: "boundary-worker",
    runtime_agent_ref: "boundary-model",
    agent_runtime: "glm",
    harness_profile: null,
    provider_connection: null,
    allowed_skills: [],
    allowed_tools: [],
    registry_provenance: {
      agent_id_requested: "boundary-worker",
      agent_id_resolved: "boundary-worker",
      agent_status: "active",
      agent_source: "registry",
      runtime_agent_ref_source: "registry",
      skill_bindings: [],
      tool_bindings: [],
    },
    timeout_seconds: 900,
    parallelism_budget: 1,
    retry_policy: { max_attempts: 2, attempt: 1 },
    input_payload: { node_config: {}, conversation_session_id: session.session_id },
    output_contract: {},
    trace_context: { run_id: runId, node_run_id: nodeRunId, requested_by: session.created_by || "test" },
  } satisfies DispatchEnvelope, { jobId: `job-${checkpointId}`, createdAt: "2026-09-15T00:00:00.000Z" });
  saveRuntimeJobRecord(createRuntimeJobRecord({ job, status: "created" }));
  session.metadata = {
    ...session.metadata,
    runtime_worker_turn: {
      checkpoint_id: checkpointId,
      job_id: job.job_id,
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      allowed_tools: [],
      unresolved_tool_call_ids: [],
    },
  };
  saveSession(session);
}

test("Worker DAG executes through the application with the same fenced turn lease", async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  const jobs: RuntimeWorkerJob[] = [];
  const app = createApp({ dispatcher: completingWorkerDispatcher(jobs), agentDagExecutionBoundary: "runtime-worker" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Worker DAG", objective: "Analyze the assigned question", orchestratorBinding: binding, createdBy: "test", idempotencyKey: "boundary-dag" });
  addAgentDagTask({ dag, name: "Analyze", objective: "Analyze the assigned question", binding, allowedTools: [], idempotencyKey: "boundary-node" });
  dag.status = "ready";
  saveAgentDag(dag);
  await app.locals.runAgentDag("default", dag.dag_id);
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
  assert.equal(jobs.length, 1);
  const childId = String(jobs[0]!.envelope.input_payload.conversation_session_id);
  assert.equal(getSession(childId)?.metadata.execution_boundary, "runtime-worker");
  assert.equal(getLatestTaskCheckpoint(childId)?.status, "completed");
  assert.equal(getConversationTurnLease("default", childId)?.status, "released");
  assert.equal(
    listAgentRuns("default").find((run) => run.workflow_run_id === dag.dag_id && run.session_id === childId)?.metadata.dispatch_binding,
    undefined,
    "compatibility storage has no relational budget reservation, so it must not install the receipt callback",
  );
});

for (const requiresWebEvidence of [false, true]) {
test(`public Worker turn persists the current-fact completion context with explicit evidence required=${requiresWebEvidence}`, async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  session.metadata = { ...session.metadata, execution_boundary: "runtime-worker", agent_binding_snapshot: binding };
  saveSession(session);
  const jobs: RuntimeWorkerJob[] = [];
  const app = createApp({ dispatcher: completingWorkerDispatcher(jobs) });
  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: "What is the stock price of AAPL today?",
    ...(requiresWebEvidence ? { completionContext: {
      ...projectConversationCompletionContext({ message: "What is the stock price of AAPL today?", mode: "direct", requiresDag: false }),
      requires_web_evidence: true,
    } } : {}),
    onDelta: () => {},
  });
  const contract = result.providerEvidence!.completion_contract;
  const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id);
  assert.equal(jobs.length, 1);
  assert.equal(contract.status, requiresWebEvidence ? "incomplete" : "satisfied");
  if (requiresWebEvidence) assert.match(contract.reason, /Web evidence/);
  else assert.match(contract.evidence_warnings?.join(" ") || "", /not a verified business result/);
  assert.deepEqual(result.providerEvidence?.completion_contract, contract);
  assert.equal(checkpoint?.status, requiresWebEvidence ? "resumable" : "completed");
  assert.equal(checkpoint?.reason, requiresWebEvidence ? "completion_contract_incomplete" : "turn_completed");
  if (requiresWebEvidence) assert.equal(checkpoint?.auto_resume_eligible, true);
  assert.equal(checkpoint?.resume_attempts, 0);
  assert.equal(checkpoint?.route_profile?.capability_projection.profile, "web_lookup");
  assert.equal(checkpoint?.route_profile?.requires_web_evidence, requiresWebEvidence);
});
}

for (const requiresWebEvidence of [false, true]) {
  test(`common-knowledge city reply finishes once, while a forced evidence contract stops no-progress retries: live=${requiresWebEvidence}`, async () => {
    resetTestRoot();
    const { session } = configureBoundaryFixture();
    let providerTurns = 0;
    const request = "分别整理北京、上海、广州：城市定位、三个代表性地标、一句话总结。请使用常识性知识，无需联网或查询最新统计数据。";
    const app = createApp({ agentDagExecutionBoundary: "control-plane-in-process", conversation: { fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}"));
      const content = "北京是首都，代表地标为故宫、天安门、天坛；上海是国际经济中心，代表地标为外滩、东方明珠、上海中心；广州是南方商贸中心，代表地标为广州塔、陈家祠、白云山。这些是常识性城市介绍，未进行联网检索。";
      if (body.stream) {
        providerTurns += 1;
        return new Response(`data: ${JSON.stringify({ model: "boundary-model", choices: [{ delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ model: "boundary-model", choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] });
    } } });
    const result = await app.locals.streamConversationTurn({
      sessionId: session.session_id, content: request, allowedToolNames: [], onDelta: () => {},
      ...(requiresWebEvidence ? { completionContext: {
        schema_version: 1 as const, source_user_request: request, requires_web_evidence: true,
        capability_projection: { profile: "general_direct" as const, confidence: "high" as const, allowed_tool_names: [], finalization_mode: "agent_loop" as const, reason: "Explicit live verification contract." },
      } } : {}),
    });
    const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
    assert.equal(providerTurns, requiresWebEvidence ? 2 : 1);
    assert.equal(checkpoint.route_profile?.capability_projection.profile, "general_direct");
    assert.equal(checkpoint.route_profile?.requires_web_evidence, requiresWebEvidence);
    assert.equal(checkpoint.status, requiresWebEvidence ? "resumable" : "completed");
    assert.equal(checkpoint.resume_attempts, requiresWebEvidence ? 1 : 0);
    assert.equal(result.providerEvidence?.completion_contract.status, requiresWebEvidence ? "incomplete" : "satisfied");
    if (requiresWebEvidence) {
      assert.equal(checkpoint.auto_resume_eligible, false);
      assert.match(checkpoint.next_action || "", /without new tool evidence/);
    }
  });
}

for (const liveVerification of [false, true]) {
for (const resumed of [false, true]) {
  test(`native child completion evaluates its assigned objective, not quoted upstream source requirements: live=${liveVerification}, resumed=${resumed}`, async () => {
    resetTestRoot();
    const { session, binding } = configureBoundaryFixture();
    session.metadata = { ...session.metadata, subagent: true, agent_binding_snapshot: binding };
    saveSession(session);
    const objective = liveVerification
      ? "Read the official source table from its website and report the values."
      : "Summarize the supplied city notes without browsing.";
    const content = `${objective}\n\nDirect dependency results: Official source document at https://official.example/cities. These supplied notes have not been independently verified.`;
    if (resumed) {
      const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: content } });
      transitionTaskCheckpoint(beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id }), {
        status: "resumable", reason: "server_restart", detail: "Interrupted delegated turn.", autoResumeEligible: true,
      });
    }
    const app = createApp({ agentDagExecutionBoundary: "control-plane-in-process", conversation: { fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}"));
      const content = "The supplied city notes identify Beijing as the capital, Shanghai as an international economic center, and Guangzhou as a southern commercial hub. Each city combines historical landmarks with modern architecture. These are common-knowledge summaries, not newly retrieved official source data.";
      return body.stream
        ? new Response(`data: ${JSON.stringify({ model: "boundary-model", choices: [{ delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json({ model: "boundary-model", choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] });
    } } });
    const result = await app.locals.streamConversationTurn({
      sessionId: session.session_id,
      ...(resumed ? { resumeLatestUser: true } : { content }),
      allowedToolNames: [],
      completionContext: {
        schema_version: 1, source_user_request: objective, requires_web_evidence: liveVerification,
        capability_projection: { profile: "general_direct", confidence: "high", allowed_tool_names: [], finalization_mode: "agent_loop", reason: "Assigned child task." },
      },
      onDelta: () => {},
    });
    const contract = result.assistantMessage.content.completion_contract as { status: string; reason: string };
    assert.equal(contract.status, liveVerification ? "incomplete" : "satisfied", contract.reason);
    const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
    assert.equal(checkpoint.route_profile?.requires_web_evidence, liveVerification);
    assert.equal(checkpoint.status, liveVerification ? "resumable" : "completed");
    if (liveVerification) assert.match(contract.reason, /official source table/);
  });
}
}

for (const resumed of [false, true]) for (const requiredCandidate of [false, true]) {
test(`delegated source recovery retains the frozen objective: resumed=${resumed}, required=${requiredCandidate}`, async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  session.metadata = { ...session.metadata, subagent: true, agent_binding_snapshot: binding };
  saveSession(session);
  const candidate = "https://official.example/empty";
  const primary = "https://official.example/population";
  const objective = "Extract population figures from the primary publication and disclose material limitations."
    + (requiredCandidate ? ` Read this exact source: ${candidate}` : "");
  const content = `${objective}\nFrozen task data: ${JSON.stringify({ optional_url: candidate, primary_url: primary })}`;
  if (resumed) {
    const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: content } });
    transitionTaskCheckpoint(beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id }), {
      status: "resumable", reason: "server_restart", detail: "Interrupted delegated turn.", autoResumeEligible: true,
    });
    session.status = "failed";
    saveSession(session);
  }
  setWebRequestForTests(async input => { const url = String(input.url); return { url, status: 200, headers: { "content-type": "text/html" },
    body: new TextEncoder().encode(url === candidate ? "<html><body></body></html>" : `<html><body><article><h1>Population publication</h1><p>${"The population estimate is 2484 million units in the sampled publication; interpret it only using the supplied reference date and survey methodology. ".repeat(5)}</p></article></body></html>`) }; });
  let calls = 0;
  try {
    const app = createApp({ agentDagExecutionBoundary: "control-plane-in-process", conversation: { fetchImpl: async () => {
      calls += 1;
      const delta = calls <= 2
        ? { tool_calls: [{ index: 0, id: `fetch-source-${calls}`, type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: calls === 1 ? candidate : primary }) } }] }
        : { content: `The primary publication reports the population estimate with its survey limitations. The optional candidate had no readable text. Source: ${primary}` };
      return new Response(`data: ${JSON.stringify({ model: "boundary-model", choices: [{ delta, finish_reason: calls <= 2 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    } } });
    const result = await app.locals.streamConversationTurn({ sessionId: session.session_id,
      ...(resumed ? { resumeLatestUser: true } : { content }), allowedToolNames: ["web_fetch"],
      completionContext: { schema_version: 1, source_user_request: objective, requires_web_evidence: true,
        capability_projection: { profile: "general_direct", confidence: "high", allowed_tool_names: ["web_fetch"], finalization_mode: "agent_loop", reason: "Frozen research task." } },
      onDelta: () => {},
    });
    const contract = result.providerEvidence!.completion_contract;
    assert.equal(contract.status, requiredCandidate ? "incomplete" : "satisfied", contract.reason);
    assert.equal(contract.failed_action_ids.length, 1);
    assert.equal(calls, 3);
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, requiredCandidate ? "resumable" : "completed");
  } finally { setWebRequestForTests(null); }
});
}

test("HTTP messages enter the protected Worker coordinator", async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  session.metadata = { ...session.metadata, execution_boundary: "runtime-worker", agent_binding_snapshot: binding };
  saveSession(session);
  const jobs: RuntimeWorkerJob[] = [];
  let directCalls = 0;
  const server = await startTestServer({
    dispatcher: completingWorkerDispatcher(jobs),
    conversation: { fetchImpl: async () => { directCalls += 1; throw new Error("HTTP Worker turn must not call Direct Provider"); } },
  });
  try {
    const response = await postJson(`${server.baseUrl}/api/sessions/${encodeURIComponent(session.session_id)}/messages`, {
      content: "Analyze this through the Runtime Worker.",
    });
    assert.equal(response.status, 201);
    assert.equal(jobs.length, 1);
    assert.equal(directCalls, 0);
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
    assert.equal(getConversationTurnLease("default", session.session_id)?.status, "released");
  } finally {
    await server.close();
  }
});

test("initial message keeps deferred semantics and appends the user request once", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
    const response = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Keep this initial request deferred.",
      defer_conversation_reply: true,
    });
    assert.equal(response.status, 201);
    assert.equal(response.body.conversation_deferred, true);
    const sessionId = String(response.body.session.session_id);
    const messages = listSessionMessages(sessionId);
    assert.equal(messages.filter((message) => message.role === "user").length, 1);
    assert.equal(messages.filter((message) => message.role === "orchestrator").length, 0);
  } finally {
    await server.close();
  }
});

for (const changeRoute of [false, true]) {
test(`manual Direct continuation preserves an explicit evidence contract${changeRoute ? " after a route change" : ""}`, async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture();
  // Keep the first incomplete answer at a durable manual boundary. Autopilot
  // would recursively retry it before this test can exercise a user Continue.
  session.metadata = { ...session.metadata, autonomy_mode: "review_first" };
  saveSession(session);
  const request = "What is the stock price of AAPL today?";
  const output = "The AAPL stock price today is 250 USD.";
  const app = createApp({
    dispatcher: createWorkerDispatcher(),
    conversation: {
      fetchImpl: async () => new Response([
        `data: {"model":"boundary-model","choices":[{"delta":{"content":"${output}"},"finish_reason":"stop"}]}\n\n`,
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } }),
    },
  });

  const first = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: request,
    completionContext: { ...projectConversationCompletionContext({ message: request, mode: "direct", requiresDag: false }), requires_web_evidence: true },
    // Permit the Provider finalization response while keeping this regression
    // independent of an actual web-tool invocation.
    maxToolRounds: 1,
    onDelta: () => {},
  });
  assert.equal((first.assistantMessage.content.completion_contract as { status: string }).status, "incomplete");
  const firstCheckpoint = getLatestTaskCheckpoint(session.session_id);
  assert.equal(firstCheckpoint?.status, "resumable");
  assert.equal(firstCheckpoint?.route_profile?.capability_projection.profile, "web_lookup");

  if (changeRoute) {
    const current = getSession(session.session_id)!;
    setTaskExecutionRoutePreference(current, { mode: "direct", source: "user" });
    saveSession(current);
  }
  const continued = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: "Continue",
    maxToolRounds: 1,
    onDelta: () => {},
  });
  const checkpoint = getLatestTaskCheckpoint(session.session_id);
  assert.equal(continued.providerEvidence?.capability_projection?.profile, changeRoute ? "general_direct" : "web_lookup");
  assert.equal((continued.assistantMessage.content.completion_contract as { status: string }).status, "incomplete");
  assert.equal(checkpoint?.status, "resumable");
  assert.equal(checkpoint?.route_profile?.capability_projection.profile, changeRoute ? "general_direct" : "web_lookup");
  assert.equal(checkpoint?.route_profile?.requires_web_evidence, true);
  if (changeRoute) {
    const repeated = await app.locals.streamConversationTurn({
      sessionId: session.session_id, content: "Continue", maxToolRounds: 1, onDelta: () => {},
    });
    assert.equal((repeated.assistantMessage.content.completion_contract as { status: string }).status, "incomplete");
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.route_profile?.requires_web_evidence, true);
  }
});
}

test("startup routes a standalone Worker checkpoint to Worker and leaves DAG recovery to its supervisor", async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  session.metadata = { ...session.metadata, execution_boundary: "runtime-worker", agent_binding_snapshot: binding };
  saveSession(session);
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Continue the Worker analysis" } });
  const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  persistCreatedWorkerTurn(session, checkpoint.checkpoint_id);
  const child = createSession({ title: "DAG owned child", autonomy_mode: "autopilot" });
  child.metadata = { ...child.metadata, subagent: true, agent_dag_id: "owner-dag", execution_boundary: "runtime-worker" };
  saveSession(child);
  const childUser = createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: "Owned by DAG" } });
  const childCheckpoint = beginTaskCheckpoint({ session: child, sourceUserMessageId: childUser.message_id });
  const jobs: RuntimeWorkerJob[] = [];
  let directCalls = 0;
  const app = createApp({ dispatcher: completingWorkerDispatcher(jobs), conversation: { fetchImpl: async () => { directCalls += 1; throw new Error("Worker recovery must not call Direct Provider"); } } });
  const recovery = await app.locals.recoverConversationCheckpoints();
  assert.equal(directCalls, 0);
  assert.equal(jobs.length, 1);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
  assert.equal(listSessionMessages(session.session_id).filter((message) => message.role === "user").length, 1);
  assert.equal(recovery.results.find((item: { checkpoint_id: string }) => item.checkpoint_id === childCheckpoint.checkpoint_id)?.status, "deferred");
});

test("startup fails closed when a standalone Worker checkpoint lacks a durable job mapping", async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  session.metadata = { ...session.metadata, execution_boundary: "runtime-worker", agent_binding_snapshot: binding };
  saveSession(session);
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Continue the Worker analysis" } });
  const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  const jobs: RuntimeWorkerJob[] = [];
  const app = createApp({ dispatcher: completingWorkerDispatcher(jobs), conversation: { fetchImpl: async () => { throw new Error("Worker recovery must not call Direct Provider"); } } });

  const recovery = await app.locals.recoverConversationCheckpoints();

  assert.equal(jobs.length, 0);
  const result = recovery.results.find((item: { checkpoint_id: string }) => item.checkpoint_id === checkpoint.checkpoint_id);
  assert.equal(result?.status, "failed");
  assert.match(result?.error || "", /cannot be mapped/i);
});

test("explicit worker boundary injects the worker turn adapter with durable DAG checkpoints", () => {
  resetTestRoot();
  assert.doesNotThrow(() => createApp({
    dispatcher: createWorkerDispatcher(),
    agentDagExecutionBoundary: "runtime-worker",
  }));
});
