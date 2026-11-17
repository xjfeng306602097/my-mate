import assert from "node:assert/strict";
import test from "node:test";
import { completionContractForReply, delegationHandoffPrompt, generateProviderConversationReply } from "../src/conversation-provider.js";
import { configureAgentDagExecutionHandler, executeConversationTool } from "../src/conversation-tools.js";
import { getAgentDag, getAgentTask, listAgentDags, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { postJson, resetTestRoot, seedAgentProfile, startTestServer } from "./helpers.js";

// docs/146 U-28 (session vvz53j): after dispatching three Sub Agents the Main
// Agent was told "the tool budget is exhausted", so it wrote a report from
// partial evidence and asked the user to reply "continue"; later the finished
// Main Agent synthesis was rejected by a Web-evidence rule read from its own
// assembled prompt, and the written summary was stored only as an error.

function configureDelegation(connectionId: string) {
  const connection = upsertProviderConnection({
    connection_id: connectionId, name: "Handoff provider", agent_runtime: "codex",
    provider: "deepseek", protocol: "openai-compatible", base_url: "https://fixture.example",
    models: ["deepseek-flash"], default_model: "deepseek-flash", credential_source: "managed",
    api_key: "test-only", status: "active", metadata: { test_fixture: true },
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), model: "deepseek-flash", detail: "test", duration_ms: 0,
    capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
  });
  seedAgentProfile({ profile_id: "default-agent", name: "Main", description: "Main", provider_connection_id: connection.connection_id,
    agent_runtime: "codex", default_skills: [], allowed_tools: ["delegate_batch"], policy_tags: [], status: "active", metadata: {} });
  upsertAgentDefinition({ agentId: "specialist", name: "Specialist", createdBy: "test", version: {
    role: "specialist", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "deepseek-flash", allow_runtime_override: false },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 8 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  } });
  return connection;
}

const batchArgs = {
  idempotency_key: "u28-batch", name: "Height research", objective: "Research the height distribution of 4-year-old boys",
  tasks: ["National standard", "Survey data"].map((name) => ({ name, objective: `Research the ${name.toLowerCase()}`, role: "specialist", agent_id: "specialist" })),
  synthesis: { name: "Summary", objective: "Combine the findings", role: "specialist", agent_id: "specialist" },
};

test("the round after a dispatch is a handoff, not a tool-budget final answer", async () => {
  resetTestRoot();
  const connection = configureDelegation("u28-handoff-provider");
  const session = createSession({ title: "Height research", provider_connection_id: connection.connection_id, model: "deepseek-flash", agent_id: "default-agent" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Research the height distribution of 4-year-old boys." } });
  const requests: Array<Record<string, any>> = [];
  configureAgentDagExecutionHandler(async ({ dagId }) => ({ ok: true, dag_id: dagId, queued: true }));
  try {
    const reply = await generateProviderConversationReply({
      session, messages: listSessionMessages(session.session_id), memoryRecall: false, allowedToolNames: ["delegate_batch"],
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(String(init?.body || "{}")));
        const message = requests.length === 1
          ? { role: "assistant", content: "", tool_calls: [{ id: "dispatch", type: "function", function: { name: "delegate_batch", arguments: JSON.stringify(batchArgs) } }] }
          : { role: "assistant", content: "Two Sub Agents are researching this now; the combined result will follow here." };
        return Response.json({ model: "deepseek-flash", choices: [{ message, finish_reason: requests.length === 1 ? "tool_calls" : "stop" }] });
      },
    });
    assert.equal(requests.length, 2);
    const handoffRound = JSON.stringify(requests[1]);
    assert.ok(handoffRound.includes(JSON.stringify(delegationHandoffPrompt()).slice(1, -1)), "the handoff round carries the handoff prompt");
    assert.doesNotMatch(handoffRound, /tool budget is exhausted/iu);
    assert.match(handoffRound, /next_step/u, "the dispatch result says how the result comes back");
    assert.match(handoffRound, /posts the combined result in this conversation automatically/u);
    assert.equal(reply.evidence.completion_contract.status, "satisfied");
    assert.equal(listAgentDags("default", session.session_id).length, 1);
  } finally {
    configureAgentDagExecutionHandler(null);
  }
});

test("the Main Agent synthesis is not held to Web-evidence rules read from its own prompt", () => {
  resetTestRoot();
  const reducer = createSession({ title: "[Main Agent synthesis] Height research" });
  reducer.metadata = { ...reducer.metadata, orchestration_reduce: true, subagent: true, agent_dag_id: "agent_dag_u28" };
  const ordinary = createSession({ title: "Height research" });
  // vvz53j: the node results quoted "官方数据" and URLs, which read like a
  // request for an official source table.
  const assembledPrompt = "Act as the Main Agent completing a multi-Agent task.\n\nNode results: 找到官方数据（表 A.3），来源 URL https://www.nhc.gov.cn/...";
  const input = {
    text: "## 汇总\n\n4 岁男童身高：P3 97.6 cm、P50 104.9 cm、P97 112.2 cm（WS/T 423-2022 表 A.3）。",
    userRequest: assembledPrompt, finishReason: "stop" as const, continuationLimitReached: false, toolRoundLimitReached: false, toolResults: [],
  };
  const ordinaryReply = completionContractForReply({ ...input, session: ordinary });
  assert.equal(ordinaryReply.status, "satisfied", "ordinary Agent loops finish naturally without a hidden quality retry");
  assert.ok(ordinaryReply.evidence_warnings?.length, "unretrieved source evidence remains disclosed, not verified");
  assert.equal(completionContractForReply({ ...input, session: ordinary, requiresWebEvidence: true }).status, "incomplete",
    "an explicitly frozen evidence requirement remains enforceable");
  assert.equal(completionContractForReply({ ...input, session: reducer }).status, "satisfied");
  assert.equal(completionContractForReply({ ...input, session: reducer, requiresWebEvidence: true, userRequest: "今天的天气 URL" }).status, "satisfied");
});

test("a transport-truncated fallback summary is shown as a draft when no final result exists", async () => {
  resetTestRoot();
  const connection = configureDelegation("u28-draft-provider");
  const session = createSession({ title: "Height research", provider_connection_id: connection.connection_id, model: "deepseek-flash", agent_id: "default-agent" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: {
    text: "修订四岁男童身高研究提案，先等待界面批准，不要执行。",
  } });
  const draft = "Draft summary: both sources put the median near 105 cm. Let me check the remaining figures.";
  let synthesisRequests = 0;
  const synthesisUserInputs: string[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    if (/Act as the Main Agent completing a multi-Agent task/u.test(JSON.stringify(body.messages || []))) {
      synthesisRequests += 1;
      synthesisUserInputs.push(body.messages.filter((message: { role: string }) => message.role === "user")
        .map((message: { content: unknown }) => String(message.content || "")).join("\n\n"));
    }
    const frame = { model: "deepseek-flash", choices: [{ delta: { content: draft }, finish_reason: "length" }], usage: { prompt_tokens: 10, completion_tokens: 10 } };
    return body.stream === true
      ? new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      : Response.json({ model: "deepseek-flash", choices: [{ message: { role: "assistant", content: draft }, finish_reason: "length" }] });
  };
  const server = await startTestServer({ conversation: { fetchImpl } });
  // Keep the DAG from running; its nodes are completed by hand below.
  configureAgentDagExecutionHandler(async ({ dagId }) => ({ ok: true, dag_id: dagId, queued: true }));
  try {
    const dispatched = await executeConversationTool({ session, call: { id: "dispatch", name: "delegate_batch", arguments: batchArgs } });
    assert.equal(dispatched.is_error, false, JSON.stringify(dispatched.content));
    const dagId = String(dispatched.content.dag_id);
    const dag = getAgentDag("default", dagId)!;
    for (const node of dag.nodes) {
      delete node.metadata.final_aggregate;
      node.metadata.execution_purpose = "work";
    }
    dag.status = "running";
    for (const node of dag.nodes) {
      node.status = "running";
      const task = getAgentTask("default", node.task_id)!;
      task.status = "running";
      saveAgentTask(task);
    }
    saveAgentDag(dag);
    dag.status = "completed";
    for (const node of dag.nodes) {
      node.status = "completed";
      const task = getAgentTask("default", node.task_id)!;
      task.status = "completed";
      saveAgentTask(task);
      saveAgentResult({
        task_id: task.task_id, agent_run_id: `u28-${node.node_id}`, producer_node_id: node.node_id, producer_task_id: task.task_id,
        status: "completed", summary: "P50 104.9 cm from WS/T 423-2022 table A.3.", output: {}, artifact_refs: [],
        verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null,
      });
    }
    saveAgentDag(dag);

    const failed = await postJson(`${server.baseUrl}/api/agent-dags/${dagId}/aggregate`, {});
    assert.match(synthesisUserInputs[0]!, /DAG status: completed/u,
      "the current user turn must request delivery, rather than repeat the historical planning request");
    assert.equal(failed.status, 502, JSON.stringify(failed.body));
    assert.ok(synthesisRequests >= 1);
    const errorMessage = String(failed.body.aggregation.error_message || "");
    assert.ok(errorMessage && !errorMessage.includes("Draft summary"), `the error is the reason, not the draft: ${errorMessage}`);
    const messages = listSessionMessages(session.session_id);
    const shown = messages.filter((message) => message.role === "orchestrator" && message.content.orchestration_summary_draft === true);
    assert.equal(shown.length, 1);
    assert.ok(String(shown[0]!.content.text).startsWith(draft), "the written summary is shown");
    assert.equal(shown[0]!.content.agent_dag_id, dagId);
    const contract = shown[0]!.content.completion_contract as { status: string; reason: string };
    assert.equal(contract.status, "incomplete");
    assert.equal(contract.reason, errorMessage);
    assert.equal(messages.filter((message) => message.content.orchestration_summary === true).length, 0, "a draft is not the accepted summary");
  } finally {
    configureAgentDagExecutionHandler(null);
    await server.close();
  }
});
