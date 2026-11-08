import assert from "node:assert/strict";
import test from "node:test";

import { createApp } from "../src/app.js";
import { upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { listAgentDags } from "../src/agent-orchestration-store.js";
import { listConversationActions } from "../src/conversation-action-store.js";
import { generateProviderConversationReply, streamProviderConversationReply } from "../src/conversation-provider.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { listSessionDagProposals } from "../src/dag-proposal-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { evaluateOrchestrationPolicy } from "../src/orchestration-policy.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { setTaskExecutionRoutePreference } from "../src/task-execution-route.js";
import { resetTestRoot } from "./helpers.js";

const discoverable = ["tool_search", "dag_propose", "dag_run", "agent_list", "provider_model_search", "workspace_start_service", "delegate_task"];

function fixture() {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "discovery-provider", name: "Discovery fixture", agent_runtime: "codex",
    protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: ["discovery-model"], default_model: "discovery-model",
    api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
    model: "discovery-model", duration_ms: 1, detail: "fixture" });
  upsertAgentDefinition({ agentId: "discovery-worker", name: "Discovery worker", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "discovery-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
    workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  } });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "discovery-model", agent_id: "default-agent" });
  setTaskExecutionRoutePreference(session, { mode: "workflow", source: "user" });
  saveSession(session);
  return session;
}

test("a clarification can continue the existing misclassified DAG request without changing sessions", async () => {
  const session = fixture();
  setTaskExecutionRoutePreference(session, { mode: "auto", source: "default" });
  session.current_goal = "整个开发流程你需要结合DAG流程来做，先安排设计节点，再交给实现节点。保存计划，等待确认后执行。";
  session.metadata.orchestration_decision = evaluateOrchestrationPolicy({ missionSpec: null, userText: "为什么没有可调用的？" });
  saveSession(session);
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: session.current_goal } });
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "是否所有注册用户共用看板，并接受默认技术栈？",
    completion_contract: { status: "satisfied", awaiting_user_reply: true } } });
  let round = 0;
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    const tools = (request.tools || []).map((tool: { function: { name: string } }) => tool.function.name);
    assert.ok(tools.includes("dag_propose"), JSON.stringify(tools));
    round += 1;
    assert.ok(round <= 2);
    const argumentsValue = { title: "Continue existing DAG request", objective: session.current_goal, idempotency_key: "clarified-plan", nodes: [
      { node_id: "design", name: "Design", kind: "agent_task", objective: "设计共享看板。", agent_id: "discovery-worker", role: "worker", depends_on: [], allowed_tools: [], evidence_mode: "simulated" },
      { node_id: "implementation", name: "Implementation", kind: "agent_task", objective: "实现共享看板。", agent_id: "discovery-worker", role: "worker", depends_on: ["design"], allowed_tools: [], evidence_mode: "simulated" },
    ] };
    const delta = round === 1 ? { tool_calls: [{ index: 0, id: "clarified-proposal", type: "function", function: { name: "dag_propose", arguments: JSON.stringify(argumentsValue) } }] }
      : { content: "已保存计划，等待确认。" };
    return new Response(`data: ${JSON.stringify({ model: "discovery-model", choices: [{ delta, finish_reason: round === 1 ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } } });
  const response = await app.locals.streamConversationTurn({ sessionId: session.session_id, content: "1.所有注册用户共用一个看板\n2.接受", onDelta: () => {} });
  assert.equal(round, 2, JSON.stringify(response.assistantMessage.content));
  const proposals = listSessionDagProposals(session.session_id);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].status, "review_ready");
  assert.equal(proposals[0].compiled_agent_dag_id, null);
  assert.equal(listAgentDags("default", session.session_id).length, 0);
});

test("a plain-language edit can discover the pending plan revision tool without enabling dispatch", async () => {
  const session = fixture();
  session.current_goal = "Create a workflow to transform supplied notes without browsing; wait for approval.";
  saveSession(session);
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: session.current_goal } });
  const args = { title: "Notes", objective: session.current_goal, idempotency_key: "plain-edit-before", nodes: [{
    node_id: "transform", name: "Transform", kind: "agent_task", objective: "Transform supplied notes without browsing.",
    agent_id: "discovery-worker", role: "worker", depends_on: [], allowed_tools: [], evidence_mode: "simulated",
  }] };
  const first = await executeConversationTool({ session, call: { id: "before", name: "dag_propose", arguments: args } });
  const firstId = String((first.content.proposal as Record<string, unknown>).proposal_id);
  setTaskExecutionRoutePreference(session, { mode: "auto", source: "user" });
  saveSession(session);
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "Plan ready for your review." } });
  let rounds = 0;
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    rounds += 1;
    const request = JSON.parse(String(init?.body));
    const tools = (request.tools || []).map((tool: { function: { name: string } }) => tool.function.name);
    assert.ok(!tools.includes("delegate_task") && !tools.includes("delegate_batch"));
    if (rounds === 1) assert.ok(!tools.includes("dag_propose"));
    if (rounds === 2) {
      assert.ok(tools.includes("dag_propose"), JSON.stringify(request.messages.filter((message: { role: string }) => message.role === "tool")));
      assert.ok(tools.length > 0);
    }
    if (rounds === 3) {
      const receipt = request.messages.find((message: { role: string; tool_call_id?: string }) => message.role === "tool" && message.tool_call_id === "plain-edit-2");
      assert.equal(JSON.parse(receipt?.content || "{}").revision_applied, true, receipt?.content);
    }
    assert.ok(rounds <= 3);
    const call = rounds === 1 ? { name: "tool_search", arguments: { query: "+dag_propose", limit: 1 } }
      : rounds === 2 ? { name: "dag_propose", arguments: { ...args, supersedes_proposal_id: firstId, idempotency_key: "plain-edit-after",
        nodes: [{ ...args.nodes[0], objective: "Extract dates from supplied notes without browsing." }] } } : null;
    const delta = call ? { tool_calls: [{ index: 0, id: `plain-edit-${rounds}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }
      : { content: "The revised plan is ready for your review." };
    return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: call ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } });
  } } });
  const result = await app.locals.streamConversationTurn({ sessionId: session.session_id, content: "Change the task to extract dates instead.", onDelta: () => {} });
  assert.equal(rounds, 3, String(result.assistantMessage.content.text));
  const proposals = listSessionDagProposals(session.session_id);
  assert.equal(proposals.length, 2, JSON.stringify(listConversationActions(session.session_id).map(action => ({ tool: action.tool_name, status: action.status, code: action.error_code, message: action.result?.message, created: action.result?.created, revision: action.result?.revision_applied }))));
  assert.equal(proposals.find(proposal => proposal.proposal_id === firstId)?.status, "superseded");
  assert.equal(proposals.find(proposal => proposal.status === "review_ready")?.supersedes_proposal_id, firstId);
  assert.equal(result.assistantMessage.content.completion_contract?.status, "satisfied");
  assert.equal(listAgentDags("default", session.session_id).length, 0);
});

test("exact and plus-prefixed tool names beat cross-references even at limit one", async () => {
  const session = fixture();
  for (const query of ["dag_propose", "+dag_propose", " +DAG_PROPOSE ", "+agent_list", "+delegate_task"]) {
    const found = await executeConversationTool({ session, allowedToolNames: ["tool_search"], toolSearchAllowedNames: discoverable,
      call: { id: query, name: "tool_search", arguments: { query, limit: 1 } } });
    assert.equal(found.is_error, false);
    assert.deepEqual((found.content.matches as Array<{ name: string }>).map(item => item.name), [query.trim().toLowerCase().replace(/^\+/u, "")]);
  }
});

test("a new question does not reactivate a DAG just because the previous reply asked for clarification", async () => {
  const session = fixture();
  setTaskExecutionRoutePreference(session, { mode: "auto", source: "default" });
  session.current_goal = "整个开发流程你需要结合DAG流程来做，安排设计和实现。";
  saveSession(session);
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: {
    text: "接受默认技术栈吗？", completion_contract: { status: "satisfied", awaiting_user_reply: true },
  } });
  let requests = 0;
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    requests += 1;
    assert.ok(!(request.tools || []).some((tool: { function: { name: string } }) => tool.function.name === "dag_propose"));
    return new Response(`data: ${JSON.stringify({ model: "discovery-model", choices: [{ delta: { content: "因为大气对蓝光的散射更强。" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } } });
  await app.locals.streamConversationTurn({ sessionId: session.session_id, content: "天空为什么是蓝色的？", onDelta: () => {} });
  assert.equal(requests, 1);
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
});

test("explicit tool names rank before description-only matches in mixed queries", async () => {
  const session = fixture();
  for (const query of [
    "dag workflow propose agent_list provider_model_search workspace development delegate_task",
    "dag create propose run workflow delegate_task agent_list provider_model_search",
  ]) {
    const found = await executeConversationTool({ session, allowedToolNames: ["tool_search"], toolSearchAllowedNames: discoverable,
      call: { id: query, name: "tool_search", arguments: { query, limit: 3 } } });
    assert.equal(found.is_error, false);
    assert.deepEqual(new Set((found.content.matches as Array<{ name: string }>).map(item => item.name)),
      new Set(["agent_list", "provider_model_search", "delegate_task"]));
  }
});

test("an unavailable explicit tool does not discover a descriptive cross-reference or bypass the ceiling", async () => {
  const session = fixture();
  for (const query of ["+dag_propose", "+tool_that_does_not_exist"]) {
    const found = await executeConversationTool({ session, allowedToolNames: ["tool_search"],
      toolSearchAllowedNames: ["tool_search", "provider_model_search"],
      call: { id: query, name: "tool_search", arguments: { query, limit: 1 } } });
    assert.equal(found.is_error, false);
    assert.deepEqual(found.content.matches, []);
  }
  const found = await executeConversationTool({ session, allowedToolNames: ["tool_search"], toolSearchAllowedNames: ["tool_search", "provider_model_search"],
    call: { id: "mixed-restricted", name: "tool_search", arguments: { query: "dag_propose provider_model_search", limit: 8 } } });
  assert.deepEqual((found.content.matches as Array<{ name: string }>).map(item => item.name), ["provider_model_search"]);
});

for (const stream of [false, true]) {
  test(`${stream ? "stream" : "non-stream"} discovery hydrates the real proposal schema and saves a plan without starting Agents`, async () => {
    const session = fixture();
    let round = 0;
    const reply = await (stream ? streamProviderConversationReply : generateProviderConversationReply)({
      session, messages: [], allowedToolNames: ["tool_search"], discoverableToolNames: discoverable, onDelta: () => {},
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(String(init?.body));
        const tools = (request.tools || []).map((tool: { function: { name: string } }) => tool.function.name);
        round += 1;
        assert.ok(round <= 3, "Discovery must not loop or retry planning");
        assert.equal(tools.includes("dag_propose"), round > 1);
        const call = round === 1 ? { name: "tool_search", arguments: { query: "+dag_propose", limit: 1 } }
          : round === 2 ? { name: "dag_propose", arguments: {
            title: "Discovery regression plan", objective: "Prepare two sequential design steps for confirmation.", idempotency_key: "discovery-plan",
            nodes: [
              { node_id: "design", name: "Design", kind: "agent_task", objective: "Describe the design.", agent_id: "discovery-worker", role: "worker", depends_on: [], allowed_tools: [], evidence_mode: "simulated" },
              { node_id: "implementation", name: "Implementation", kind: "agent_task", objective: "Describe implementation steps.", agent_id: "discovery-worker", role: "worker", depends_on: ["design"], allowed_tools: [], evidence_mode: "simulated" },
            ],
          } } : null;
        const content = call ? null : "Plan created and waiting for confirmation.";
        const calls = call ? [{ id: `discovery-${round}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] : [];
        const finishReason = call ? "tool_calls" : "stop";
        if (stream) return new Response(`data: ${JSON.stringify({ model: "discovery-model", choices: [{ delta: { content,
          ...(calls.length ? { tool_calls: calls.map((item, index) => ({ index, ...item })) } : {}) }, finish_reason: finishReason }],
          usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
        return Response.json({ model: "discovery-model", choices: [{ message: { role: "assistant", content,
          ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finishReason }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
      },
    });
    assert.equal(round, 3);
    assert.ok(listConversationActions(session.session_id).every(action => action.status === "succeeded"), JSON.stringify(listConversationActions(session.session_id)));
    assert.equal(reply.evidence.completion_contract.status, "satisfied");
    const proposals = listSessionDagProposals(session.session_id);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].status, "review_ready");
    assert.equal(proposals[0].dag_definition?.nodes.length, 2);
    assert.equal(proposals[0].compiled_agent_dag_id, null);
    assert.equal(listAgentDags("default", session.session_id).length, 0);
  });
}
