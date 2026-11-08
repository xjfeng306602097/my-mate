import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import {
  completionContractForReply,
  completionContractToolResults,
  delegationHandoffText,
  generateProviderConversationReply,
  sameDelegatedBatchWork,
  streamProviderConversationReply,
  unresolvedCarriedDelegationFailureActionIds,
} from "../src/conversation-provider.js";
import { configureAgentDagExecutionHandler, executeConversationTool } from "../src/conversation-tools.js";
import { carryDelegatedAgentDagLinks, sessionHasUnfinishedAgentDag } from "../src/agent-dag-session-status.js";
import { addAgentDagTask, createAgentDag, getAgentDag, listAgentDags, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { desktopStartupHistoricalDagIds, MAX_STARTUP_RESUMED_DAGS, recentlyInterruptedDagIds } from "../src/desktop-startup-dags.js";
import { createInlineToolCallStreamFilter, parseInlineToolCalls } from "../src/provider-inline-tool-calls.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import type { AgentDagRecord } from "../src/types.js";
import { resetTestRoot, seedAgentProfile } from "./helpers.js";

// The exact shape DeepSeek wrote into the medxv4 reply (full-width double bars).
const FW = "｜｜DSML｜｜";
const medxv4Markup = [
  `<${FW} calls>`,
  `<${FW} invoke name="dag_status">`,
  `<${FW} parameter name="dag_id" string="true">agent_dag_cf856234</${FW} parameter>`,
  `<${FW} parameter name="include_nodes" string="false">true</${FW} parameter>`,
  `</${FW} invoke>`,
  `</${FW} calls>`,
].join("\n");

test("DSML tool-call markup becomes tool calls and never stays in the reply text", () => {
  const parsed = parseInlineToolCalls(`Checking the delegated work.\n\n${medxv4Markup}`, "call_test");
  assert.equal(parsed.markup, "parsed");
  assert.equal(parsed.visibleText, "Checking the delegated work.");
  assert.deepEqual(parsed.calls, [{ id: "call_test_1", name: "dag_status", arguments: { dag_id: "agent_dag_cf856234", include_nodes: true } }]);

  const ascii = parseInlineToolCalls([
    "<|DSML|function_calls>",
    '<|DSML|invoke name="web_search">',
    '<|DSML|parameter name="query" string="true">Guangzhou 2026</|DSML|parameter>',
    '<|DSML|parameter name="limit" string="false">5</|DSML|parameter>',
    "</|DSML|invoke>",
    '<|DSML|invoke name="system_clock_read">',
    "</|DSML|invoke>",
    "</|DSML|function_calls>",
  ].join("\n"), "call_ascii");
  assert.equal(ascii.markup, "parsed");
  assert.equal(ascii.visibleText, "");
  assert.deepEqual(ascii.calls.map((call) => [call.name, call.arguments]), [["web_search", { query: "Guangzhou 2026", limit: 5 }], ["system_clock_read", {}]]);

  // The model stopped before closing the block: complete invokes still count.
  const unclosed = parseInlineToolCalls(medxv4Markup.split("\n").slice(0, 5).join("\n"), "call_open");
  assert.equal(unclosed.markup, "parsed");
  assert.equal(unclosed.calls[0]?.name, "dag_status");
  assert.equal(unclosed.visibleText, "");

  const malformed = parseInlineToolCalls(`Done.\n<${FW} calls>\n<${FW} invoke name="dag_status">`, "call_bad");
  assert.equal(malformed.markup, "malformed");
  assert.deepEqual(malformed.calls, []);
  assert.equal(malformed.visibleText, "Done.");

  const plain = parseInlineToolCalls("Use a <| b |> operator; nothing to run here.");
  assert.equal(plain.markup, null);
  assert.equal(plain.visibleText, "Use a <| b |> operator; nothing to run here.");
});

test("the stream filter holds DSML back even when an opener is split across deltas", () => {
  const filter = createInlineToolCallStreamFilter();
  const visible = ["Dispatched. <", "｜｜DS", "ML｜｜ calls>\n<｜｜DSML｜｜ invoke", ' name="dag_status">'].map((delta) => filter.push(delta)).join("");
  assert.equal(visible, "Dispatched. ");
  const held = filter.finish();
  assert.equal(held.tail, "");
  assert.match(held.captured, /^<｜｜DSML｜｜ calls>/u);

  const ordinary = createInlineToolCallStreamFilter();
  assert.equal(ordinary.push("a <｜"), "a ");
  assert.equal(ordinary.push(" is not markup"), "<｜ is not markup");
  assert.equal(ordinary.push(" and ends with <"), " and ends with ");
  assert.deepEqual(ordinary.finish(), { tail: "<", captured: "" });
});

function configureProvider(connectionId: string) {
  const connection = upsertProviderConnection({
    connection_id: connectionId, name: "DSML provider", agent_runtime: "codex",
    provider: "deepseek", protocol: "openai-compatible", base_url: "https://fixture.example",
    models: ["deepseek-flash"], default_model: "deepseek-flash", credential_source: "managed",
    api_key: "test-only", status: "active", metadata: { test_fixture: true },
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), model: "deepseek-flash", detail: "test", duration_ms: 0,
    capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
  });
  return connection;
}

function providerResponse(streaming: boolean, message: { content?: string; tool_calls?: unknown[] }, finishReason: string): Response {
  if (!streaming) return Response.json({ model: "deepseek-flash", choices: [{ message: { role: "assistant", ...message }, finish_reason: finishReason }] });
  const frames: unknown[] = [];
  if (message.tool_calls) {
    frames.push({ model: "deepseek-flash", choices: [{ delta: { tool_calls: message.tool_calls.map((call, index) => ({ index, ...(call as object) })) }, finish_reason: null }] });
  } else {
    // Split the content in small pieces so the DSML opener crosses deltas.
    const text = message.content || "";
    for (let index = 0; index < text.length; index += 7) {
      frames.push({ model: "deepseek-flash", choices: [{ delta: { content: text.slice(index, index + 7) }, finish_reason: null }] });
    }
  }
  frames.push({ model: "deepseek-flash", choices: [{ delta: {}, finish_reason: finishReason }] });
  return new Response(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

for (const streaming of [false, true]) {
  test(`DSML written with tools open runs as a real tool call (${streaming ? "stream" : "non-stream"})`, async () => {
    resetTestRoot();
    const connection = configureProvider("dsml-open-provider");
    const session = createSession({ title: "DSML clock", provider_connection_id: connection.connection_id, model: "deepseek-flash" });
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "What time is it in UTC?" } });
    let round = 0;
    const executed: string[] = [];
    const deltas: string[] = [];
    const input = {
      session, messages: listSessionMessages(session.session_id), memoryRecall: false, allowedToolNames: ["system_clock_read"],
      toolExecutor: async (call: Parameters<typeof executeConversationTool>[0]) => {
        executed.push(call.call.name);
        return executeConversationTool(call);
      },
      fetchImpl: async () => {
        round += 1;
        return round === 1
          ? providerResponse(streaming, { content: `<${FW} calls>\n<${FW} invoke name="system_clock_read">\n</${FW} invoke>\n</${FW} calls>` }, "stop")
          : providerResponse(streaming, { content: "It is the time shown by the clock tool." }, "stop");
      },
    };
    const reply = streaming
      ? await streamProviderConversationReply({ ...input, onDelta: (delta: string) => { deltas.push(delta); } })
      : await generateProviderConversationReply(input);
    assert.equal(round, 2);
    assert.deepEqual(executed, ["system_clock_read"]);
    assert.equal(reply.text, "It is the time shown by the clock tool.");
    assert.doesNotMatch(`${reply.text}${deltas.join("")}`, /DSML/u);
    assert.equal(reply.evidence.inline_tool_call_rounds, 1);
  });

  test(`after a dispatch, DSML in the tools-closed handoff is repaired, then replaced by a plain handoff (${streaming ? "stream" : "non-stream"})`, async () => {
    resetTestRoot();
    const connection = configureProvider("dsml-closed-provider");
    seedAgentProfile({ profile_id: "default-agent", name: "Main", description: "Main", provider_connection_id: connection.connection_id,
      agent_runtime: "codex", default_skills: [], allowed_tools: ["delegate_batch"], policy_tags: [], status: "active", metadata: {} });
    upsertAgentDefinition({ agentId: "specialist", name: "Specialist", createdBy: "test", version: {
      role: "specialist", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "deepseek-flash", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 8 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    } });
    const session = createSession({ title: "DSML handoff", provider_connection_id: connection.connection_id, model: "deepseek-flash", agent_id: "default-agent" });
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Research two sources and synthesize them." } });
    const args = {
      idempotency_key: "dsml-handoff", name: "Research", objective: "Compare two sources",
      tasks: ["First", "Second"].map((name) => ({ name, objective: `Research ${name.toLowerCase()}`, role: "specialist", agent_id: "specialist" })),
      synthesis: { name: "Report", objective: "Synthesize the research", role: "specialist", agent_id: "specialist" },
    };
    const requests: Array<Record<string, any>> = [];
    const deltas: string[] = [];
    configureAgentDagExecutionHandler(async ({ dagId }) => ({ ok: true, dag_id: dagId, queued: true }));
    try {
      const input = {
        session, messages: listSessionMessages(session.session_id), memoryRecall: false, allowedToolNames: ["delegate_batch"],
        fetchImpl: async (_url: unknown, init?: RequestInit) => {
          requests.push(JSON.parse(String(init?.body || "{}")));
          return requests.length === 1
            ? providerResponse(streaming, { tool_calls: [{ id: "dispatch", type: "function", function: { name: "delegate_batch", arguments: JSON.stringify(args) } }] }, "tool_calls")
            : providerResponse(streaming, { content: medxv4Markup }, "stop");
        },
      };
      const reply = streaming
        ? await streamProviderConversationReply({ ...input, onDelta: (delta: string) => { deltas.push(delta); } })
        : await generateProviderConversationReply(input);
      assert.equal(listAgentDags("default", session.session_id).length, 1);
      assert.equal(requests.length, 4, "one dispatch, one DSML handoff, two repair attempts");
      for (const body of requests.slice(1)) assert.ok(!Array.isArray(body.tools) || body.tools.length === 0, "the handoff rounds offer no tools");
      assert.match(JSON.stringify(requests[2]!.messages), /Tools are closed for this reply/u);
      assert.equal(reply.text, delegationHandoffText("Research two sources and synthesize them."));
      assert.doesNotMatch(`${reply.text}${deltas.join("")}`, /DSML/u);
      assert.equal(reply.evidence.completion_contract.status, "satisfied");
      assert.equal(reply.evidence.inline_tool_call_rounds, 3);
    } finally {
      configureAgentDagExecutionHandler(null);
    }
  });
}

test("the handoff fallback answers in the user's language", () => {
  assert.match(delegationHandoffText("调研九个城市并汇总"), /子 Agent/u);
  assert.match(delegationHandoffText("Research nine cities"), /Sub Agents/u);
});

// medxv4: the rejected batch came back with one task renamed and the synthesis
// objective reworded. That is the same work.
const medxv4Rejected = {
  idempotency_key: "cities-v1", name: "中国城市生活成本调查", objective: "比较九个城市的生活成本并形成报告",
  tasks: [
    { name: "A组-一线城市调查", objective: "调查北上广深", role: "specialist", agent_id: "city-researcher" },
    { name: "B组-九市调查与全国代表性数据", objective: "调查九个城市并补充全国代表性数据", role: "specialist", agent_id: "city-researcher" },
    { name: "C组-政策与统计口径", objective: "整理统计口径", role: "specialist", agent_id: "policy-researcher" },
  ],
  synthesis: { name: "汇总报告", objective: "汇总三组调查结果，形成九城生活成本对比报告", role: "reviewer", agent_id: "city-researcher" },
};
const medxv4Retried = {
  ...structuredClone(medxv4Rejected),
  idempotency_key: "cities-v2",
  tasks: medxv4Rejected.tasks.map((task, index) => index === 1 ? { ...task, name: "B组-九市调查与全国实测数据", objective: "调查九个城市并补充全国实测数据" } : task),
  synthesis: { ...medxv4Rejected.synthesis, role: "specialist", objective: "汇总三组调查结果，形成九个城市生活成本的对比报告" },
};

test("a reworded retry of the same batch is the same work; different work is not", () => {
  assert.equal(sameDelegatedBatchWork(medxv4Rejected, medxv4Retried), true);
  const dropped = { ...structuredClone(medxv4Retried), tasks: medxv4Retried.tasks.slice(0, 2) };
  assert.equal(sameDelegatedBatchWork(medxv4Rejected, dropped), false);
  const swapped = structuredClone(medxv4Retried);
  swapped.tasks[2]!.agent_id = "city-researcher";
  assert.equal(sameDelegatedBatchWork(medxv4Rejected, swapped), false);
  const otherSynthesis = { ...structuredClone(medxv4Retried), synthesis: { ...medxv4Retried.synthesis, objective: "写一份与调查无关的宣传文案" } };
  assert.equal(sameDelegatedBatchWork(medxv4Rejected, otherSynthesis), false);
  const otherBatch = { ...structuredClone(medxv4Retried), name: "海外市场调查", objective: "调查海外市场" };
  assert.equal(sameDelegatedBatchWork(medxv4Rejected, otherBatch), false);
});

test("the medxv4 corrected delegation resolves the rejected one and the dispatch turn is satisfied", () => {
  resetTestRoot();
  const session = createSession({ title: "Nine cities" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "调研九个城市的生活成本并汇总。" } });
  const failure = completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "rejected", toolName: "delegate_batch", arguments: medxv4Rejected, riskLevel: "T1" }),
    result: { ok: false }, errorCode: "agent_role_binding_mismatch",
  });
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { completion_contract: { failed_action_ids: [failure.action_id] } } });
  const success = completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "retried", toolName: "delegate_batch", arguments: medxv4Retried, riskLevel: "T1" }),
    result: { ok: true, delegated: true, dag_id: "agent_dag_cf856234", execution: { accepted: true } },
  });
  assert.deepEqual(unresolvedCarriedDelegationFailureActionIds(session, listSessionMessages(session.session_id), []), []);
  const results = [failure, success].map((action) => ({ tool_call_id: action.tool_call_id, tool_name: action.tool_name, action_id: action.action_id,
    is_error: action.status === "failed", content: { ...action.result, code: action.error_code } }));
  const contract = completionContractForReply({ session, text: "已派发。", finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false,
    orchestrationBoundaryReached: true, toolResults: completionContractToolResults(session, results, []) });
  assert.equal(contract.status, "satisfied");
  assert.deepEqual(contract.failed_action_ids, [], "a corrected dispatch must not expose the superseded validation failure");

  // A runtime failure of the same work is never repaired by a new dispatch.
  resetTestRoot();
  const other = createSession({ title: "Runtime failure" });
  createSessionMessage({ session_id: other.session_id, role: "user", kind: "text", content: { text: "调研九个城市的生活成本并汇总。" } });
  const runtimeFailure = completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: other.session_id, toolCallId: "failed", toolName: "delegate_batch", arguments: medxv4Rejected, riskLevel: "T1" }),
    result: { ok: false }, errorCode: "delegation_failed",
  });
  createSessionMessage({ session_id: other.session_id, role: "orchestrator", kind: "text", content: { completion_contract: { failed_action_ids: [runtimeFailure.action_id] } } });
  completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: other.session_id, toolCallId: "retried", toolName: "delegate_batch", arguments: medxv4Retried, riskLevel: "T1" }),
    result: { ok: true, delegated: true, dag_id: "agent_dag_other" },
  });
  assert.deepEqual(unresolvedCarriedDelegationFailureActionIds(other, listSessionMessages(other.session_id), []), [runtimeFailure.action_id]);
});

function dagFixture(sessionId: string, key: string) {
  const connection = configureProvider(`dag-${key}-provider`);
  upsertAgentDefinition({ agentId: "carry-worker", name: "Carry worker", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "deepseek-flash", allow_runtime_override: false },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  } });
  const binding = createAgentBindingSnapshot({ agentId: "carry-worker" });
  const dag = createAgentDag({ workspaceId: "default", sessionId, title: `DAG ${key}`, objective: "Delegated work", orchestratorBinding: binding, createdBy: "test", idempotencyKey: `dag-${key}` });
  addAgentDagTask({ dag, name: "Work", objective: "Do the work", binding, allowedTools: [], idempotencyKey: `node-${key}` });
  dag.status = "ready";
  return saveAgentDag(dag);
}

test("a turn's stale Session copy keeps the DAG links that delegation wrote meanwhile", () => {
  resetTestRoot();
  const session = createSession({ title: "Lost update" });
  // The turn loaded the Session before delegate_batch ran.
  const turnCopy = structuredClone(getSession(session.session_id)!);
  const dag = dagFixture(session.session_id, "carry");
  const stored = getSession(session.session_id)!;
  stored.status = "running";
  stored.metadata = { ...stored.metadata, latest_agent_dag_id: dag.dag_id, latest_delegated_agent_dag_id: dag.dag_id, active_agent_dag_ids: [dag.dag_id] };
  saveSession(stored);

  assert.equal(sessionHasUnfinishedAgentDag(turnCopy), false, "without the fix the turn sees no delegated work");
  assert.equal(carryDelegatedAgentDagLinks(turnCopy, getSession(session.session_id)), true);
  assert.equal(turnCopy.metadata.latest_delegated_agent_dag_id, dag.dag_id);
  assert.deepEqual(turnCopy.metadata.active_agent_dag_ids, [dag.dag_id]);
  assert.equal(turnCopy.status, "running");
  assert.equal(sessionHasUnfinishedAgentDag(turnCopy), true, "auto-resume and direct completion stay blocked");
  assert.equal(carryDelegatedAgentDagLinks(turnCopy, getSession(session.session_id)), false, "carrying twice changes nothing");

  // Terminal DAGs are not carried into the active list.
  const finished = getAgentDag("default", dag.dag_id)!;
  finished.status = "cancelled";
  saveAgentDag(finished);
  const freshCopy = structuredClone(getSession(session.session_id)!);
  freshCopy.metadata = {};
  carryDelegatedAgentDagLinks(freshCopy, getSession(session.session_id));
  assert.equal(freshCopy.metadata.active_agent_dag_ids, undefined);
  assert.equal(freshCopy.metadata.latest_delegated_agent_dag_id, dag.dag_id);
});

function dagRecord(dagId: string, status: AgentDagRecord["status"], updatedAt: string): AgentDagRecord {
  return { dag_id: dagId, status, updated_at: updatedAt, created_at: updatedAt } as AgentDagRecord;
}

test("Desktop startup resumes only DAGs that the restart interrupted", () => {
  const now = Date.parse("2026-09-26T02:37:30.000Z");
  const dags = [
    dagRecord("medxv4", "running", "2026-09-26T02:35:58.000Z"),
    dagRecord("queued-recent", "ready", "2026-09-26T01:40:00.000Z"),
    dagRecord("old-running", "running", "2026-09-20T08:00:00.000Z"),
    dagRecord("waiting", "waiting_human", "2026-09-26T02:30:00.000Z"),
    dagRecord("done", "completed", "2026-09-26T02:36:00.000Z"),
  ];
  assert.deepEqual([...recentlyInterruptedDagIds(dags, now)], ["medxv4", "queued-recent"]);
  assert.deepEqual([...desktopStartupHistoricalDagIds(dags, now)].sort(), ["done", "old-running", "waiting"]);
  const burst = Array.from({ length: MAX_STARTUP_RESUMED_DAGS + 3 }, (_, index) =>
    dagRecord(`burst-${index}`, "running", new Date(now - index * 60_000).toISOString()));
  assert.deepEqual([...recentlyInterruptedDagIds(burst, now)], burst.slice(0, MAX_STARTUP_RESUMED_DAGS).map((dag) => dag.dag_id));
});

for (const retry of ["different-work", "same-work"] as const) {
  test(`a dispatch turn keeps its DAG links: no auto-resume, no false completion (medxv4, ${retry})`, async () => {
    resetTestRoot();
    const connection = configureProvider("dsml-app-provider");
    seedAgentProfile({ profile_id: "default-agent", name: "Main", description: "Main", provider_connection_id: connection.connection_id,
      agent_runtime: "codex", default_skills: [], allowed_tools: ["delegate_batch"], policy_tags: ["autopilot"], status: "active", metadata: {} });
    upsertAgentDefinition({ agentId: "specialist", name: "Specialist", createdBy: "test", version: {
      role: "specialist", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "deepseek-flash", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 8 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    } });
    const session = createSession({ title: "Source research", provider_connection_id: connection.connection_id, model: "deepseek-flash", agent_id: "default-agent", autonomy_mode: "autopilot" });
    const rejected = {
      idempotency_key: "app-v1", name: "Research", objective: "Compare three sources",
      tasks: ["First", "Second", "Third"].map((name) => ({ name, objective: `Research ${name.toLowerCase()}`, role: "specialist", agent_id: "specialist" })),
      synthesis: { name: "Report", objective: "Synthesize the research", role: "orchestrator", agent_id: "specialist" },
    };
    // Dropping a task leaves the rejected call unresolved (the turn ends incomplete);
    // the same work with the corrected role resolves it (the turn is satisfied).
    const retried = { ...rejected, idempotency_key: "app-v2", tasks: retry === "same-work" ? rejected.tasks : rejected.tasks.slice(0, 2), synthesis: { ...rejected.synthesis, role: "specialist" } };
    const bodies: Array<Record<string, any>> = [];
    const fetchImpl = async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}"));
      bodies.push(body);
      const streaming = body.stream === true;
      const history = JSON.stringify(body.messages || []);
      if (!history.includes('"tool_call_id":"rejected"')) return providerResponse(streaming, { tool_calls: [{ id: "rejected", type: "function", function: { name: "delegate_batch", arguments: JSON.stringify(rejected) } }] }, "tool_calls");
      if (!history.includes('"tool_call_id":"retried"')) return providerResponse(streaming, { tool_calls: [{ id: "retried", type: "function", function: { name: "delegate_batch", arguments: JSON.stringify(retried) } }] }, "tool_calls");
      return providerResponse(streaming, { content: "The research batch is running." }, "stop");
    };
    const app = createApp({ conversation: { fetchImpl } });
    configureAgentDagExecutionHandler(async ({ dagId }) => ({ ok: true, dag_id: dagId, queued: true }));
    try {
      const result = await app.locals.streamConversationTurn({ sessionId: session.session_id, content: "Delegate this research to an agent to investigate these sources in parallel.", onDelta: () => {} });
      const dags = listAgentDags("default", session.session_id);
      assert.equal(dags.length, 1);
      const contract = result.assistantMessage.content.completion_contract as { status: string };
      assert.equal(contract.status, retry === "same-work" ? "satisfied" : "incomplete");
      const stored = getSession(session.session_id)!;
      assert.equal(stored.metadata.latest_delegated_agent_dag_id, dags[0]!.dag_id);
      assert.ok((stored.metadata.active_agent_dag_ids as string[]).includes(dags[0]!.dag_id));
      assert.equal(stored.status, "running", "the Task is not completed while its Sub Agents work");
      const mainAgentRounds = bodies.filter((body) => body.stream === true).length;
      assert.equal(mainAgentRounds, 3, "the Main Agent must not be auto-resumed while its Sub Agents own the work");
    } finally {
      configureAgentDagExecutionHandler(null);
    }
  });
}
