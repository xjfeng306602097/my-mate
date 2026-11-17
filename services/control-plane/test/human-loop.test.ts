import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { getConversationAction, listConversationActions, saveConversationAction } from "../src/conversation-action-store.js";
import { publicConversationAction } from "../src/conversation-action-presentation.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { streamProviderConversationReply } from "../src/conversation-provider.js";
import { humanInputContinuation, publicHumanQuestion, recordHumanReply } from "../src/human-input.js";
import { humanReviewScope, processHumanReview } from "../src/human-review-service.js";
import { getAgentDag, getAgentTask, listAgentDagGates, listAgentResults, planSkippedHumanApprovalEndRepair, repairSkippedHumanApprovalEnd, resolveAgentDagGate, saveAgentDag } from "../src/agent-orchestration-store.js";
import { AGENT_DAGS_DIR, AGENT_TASKS_DIR } from "../src/config.js";
import { getRequestAuthContext } from "../src/request-security.js";
import { upsertWorkspaceMember } from "../src/workspace-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { getSession } from "../src/session-store.js";
import { getLatestTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isConversationRelationalPrimaryAdapterActive } from "../src/relational/conversation/primary-store.js";
import { seedHumanLoopFixture, type HumanLoopProviderRequest } from "./human-loop-fixture.js";
import { pendingHumanLoopSessions, scheduleHumanLoop, settleHumanLoop } from "../src/human-loop-outbox.js";
import { getJson, postJson, resetTestRoot, startTestServer, streamingProviderFetch } from "./helpers.js";

test("acknowledging an old Human Loop batch preserves newer and reinserted wakeups", () => {
  resetTestRoot();
  scheduleHumanLoop("default", "wake-session");
  const first = pendingHumanLoopSessions()[0]!;
  scheduleHumanLoop("default", "wake-session");
  const second = pendingHumanLoopSessions()[0]!;
  assert.notEqual(first.revision, second.revision);
  settleHumanLoop(first.workspace_id, first.session_id, first.revision);
  assert.equal(pendingHumanLoopSessions()[0]?.revision, second.revision);
  settleHumanLoop(second.workspace_id, second.session_id, second.revision);
  assert.equal(pendingHumanLoopSessions().length, 0);
  scheduleHumanLoop("default", "wake-session");
  const third = pendingHumanLoopSessions()[0]!;
  assert.notEqual(first.revision, third.revision);
  settleHumanLoop(first.workspace_id, first.session_id, first.revision);
  assert.equal(pendingHumanLoopSessions()[0]?.revision, third.revision);
  settleHumanLoop(third.workspace_id, third.session_id, third.revision);
  assert.equal(pendingHumanLoopSessions().length, 0);
});

for (const resume of [false, true]) {
test(`explicit approval closes a manual Human Gate without rerunning completed Agents (resume=${resume})`, async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture({ autoResume: false });
  fixture.dag.idempotency_key = `delegate:${fixture.session.session_id}`;
  fixture.human.node.definition_node_id = "human_acceptance";
  fixture.dag.nodes.find(node => node.kind === "end")!.condition = { path: "nodes.human_acceptance.output.decision", operator: "equals", value: "approved" };
  saveAgentDag(fixture.dag);
  let server = await startTestServer({ conversation: { fetchImpl: fixture.fetchImpl } });
  try {
    await server.app.locals.runAgentDag("default", fixture.dag.dag_id);
    const gate = listAgentDagGates("default", fixture.dag.dag_id).find(item => item.status === "pending")!;
    assert.ok(gate);
    assert.equal(gate.auto_resume, false);
    const tasks = [fixture.frontend.task, fixture.backend.task, fixture.review.task];
    const beforeResults = tasks.map(task => listAgentResults(task.task_id).map(result => result.result_id));
    const beforeRequests = fixture.requests.length;
    const runUrl = `${server.baseUrl}/api/agent-dags/${fixture.dag.dag_id}/run`;
    assert.equal((await postJson(runUrl, {})).status, 409);
    const resolved = await postJson(`${server.baseUrl}/api/agent-dags/${fixture.dag.dag_id}/gates/${gate.gate_id}/resolve`, {
      approved: true, response: { decision: "approved", feedback: "明确验收通过" }, resume,
    });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
    assert.equal(resolved.body.auto_resume_started, resume);
    if (!resume) {
      assert.equal(getAgentDag("default", fixture.dag.dag_id)?.status, "waiting_human");
      await server.close();
      server = await startTestServer({ conversation: { fetchImpl: fixture.fetchImpl } });
      assert.equal((await postJson(`${server.baseUrl}/api/agent-dags/${fixture.dag.dag_id}/run`, {})).status, 202);
    }
    for (let attempt = 0; attempt < 200 && getAgentDag("default", fixture.dag.dag_id)?.status !== "completed"; attempt++) await new Promise(resolve => setTimeout(resolve, 25));
    const completed = getAgentDag("default", fixture.dag.dag_id)!;
    assert.equal(completed.status, "completed", JSON.stringify(completed.nodes));
    assert.ok(completed.nodes.every(node => node.status === "completed"));
    assert.deepEqual(tasks.map(task => listAgentResults(task.task_id).map(result => result.result_id)), beforeResults);
    for (let attempt = 0; attempt < 200 && fixture.requests.length === beforeRequests; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(fixture.requests.length, beforeRequests + 1);
    assert.equal((await postJson(`${server.baseUrl}/api/agent-dags/${fixture.dag.dag_id}/gates/${gate.gate_id}/resolve`, { approved: true, resume: true })).status, 409);
    assert.equal(fixture.requests.length, beforeRequests + 1);
  } finally { await server.close(); }
});
}

test("historical human End repair is fenced, preserves completed work and requires explicit resume", async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture({ autoResume: false });
  fixture.dag.idempotency_key = `delegate:${fixture.session.session_id}`;
  fixture.human.node.definition_node_id = "human_acceptance";
  fixture.dag.nodes.find(node => node.kind === "end")!.condition = { path: "nodes.human_acceptance.output.decision", operator: "equals", value: "approved" };
  saveAgentDag(fixture.dag);
  const server = await startTestServer({ conversation: { fetchImpl: fixture.fetchImpl } });
  try {
    await server.app.locals.runAgentDag("default", fixture.dag.dag_id);
    assert.equal(planSkippedHumanApprovalEndRepair(getAgentDag("default", fixture.dag.dag_id)!), null);
    const gate = listAgentDagGates("default", fixture.dag.dag_id).find(item => item.status === "pending")!;
    resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "approved" }, resolvedBy: "test-human" });
    await server.app.locals.runAgentDag("default", fixture.dag.dag_id);
    const historical = getAgentDag("default", fixture.dag.dag_id)!;
    const end = historical.nodes.find(node => node.kind === "end")!;
    const task = getAgentTask("default", end.task_id)!;
    end.status = "skipped";
    end.metadata.skipped_reason = "condition_false";
    end.metadata.completed_result_id = null;
    task.status = "skipped";
    getJsonStorageBackend().writeJson(path.join(AGENT_DAGS_DIR, "default", `${historical.dag_id}.json`), historical);
    getJsonStorageBackend().writeJson(path.join(AGENT_TASKS_DIR, "default", `${task.task_id}.json`), task);
    assert.ok(planSkippedHumanApprovalEndRepair(historical));
    const unrelated = structuredClone(historical);
    unrelated.nodes.find(node => node.kind === "end")!.condition!.path = `nodes.${fixture.human.node.node_id}.output.decision`;
    assert.equal(planSkippedHumanApprovalEndRepair(unrelated), null);
    const unfenced = structuredClone(historical);
    unfenced.status = "paused";
    unfenced.nodes.find(node => node.kind === "end")!.status = "queued";
    assert.throws(() => saveAgentDag(unfenced, { recovery: true, historicalConditionRepair: true }), /Invalid AgentDag transition/u);
    const beforeRequests = fixture.requests.length;
    const results = [fixture.frontend.task, fixture.backend.task, fixture.review.task].map(item => listAgentResults(item.task_id).map(result => result.result_id));
    const repaired = repairSkippedHumanApprovalEnd({ workspaceId: "default", dagId: historical.dag_id, actor: "test-repair" });
    assert.equal(repaired.status, "paused");
    assert.equal(repaired.nodes.find(node => node.kind === "end")?.status, "queued");
    assert.deepEqual(repaired.nodes.filter(node => node.kind !== "end"), historical.nodes.filter(node => node.kind !== "end"));
    assert.equal(fixture.requests.length, beforeRequests);
    assert.throws(() => repairSkippedHumanApprovalEnd({ workspaceId: "default", dagId: historical.dag_id, actor: "test-repair" }), /No uniquely proven/u);
    await server.app.locals.runAgentDag("default", historical.dag_id);
    assert.equal(getAgentDag("default", historical.dag_id)?.status, "paused");
    const resumed = await postJson(`${server.baseUrl}/api/agent-dags/${historical.dag_id}/resume`, {});
    assert.equal(resumed.status, 202, JSON.stringify(resumed.body));
    for (let attempt = 0; attempt < 200 && getAgentDag("default", historical.dag_id)?.status !== "completed"; attempt++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(getAgentDag("default", historical.dag_id)?.nodes.every(node => node.status === "completed"));
    assert.deepEqual([fixture.frontend.task, fixture.backend.task, fixture.review.task].map(item => listAgentResults(item.task_id).map(result => result.result_id)), results);
  } finally { await server.close(); }
});

for (const backend of ["file-json", "relational_primary"]) {
test(`human question suspends and resumes exact matched results without replaying side effects (${backend})`, async () => {
  resetTestRoot();
  const previousPath = process.env.MY_MATE_SQLITE_PATH;
  if (backend === "relational_primary") {
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_SQLITE_PATH = path.join(process.env.MY_MATE_DATA_DIR!, "_storage/control-plane.sqlite3");
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  }
  try {
  const fixture = seedHumanLoopFixture();
  if (backend === "relational_primary") runRelationalCutover({ databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir: process.env.MY_MATE_DATA_DIR!,
    domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "human-loop-test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: ({ database }) => isConversationRelationalPrimaryAdapterActive({ database }) },
    } });
  const message = createSessionMessage({ session_id: fixture.session.session_id, role: "user", kind: "text", content: { text: "Ask about the desired layout." } });
  let calls = 0;
  const provider = streamingProviderFetch(async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as HumanLoopProviderRequest;
    calls += 1;
    if (calls === 1) return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: null, tool_calls: [
      { id: "write", type: "function", function: { name: "workspace_apply_operations", arguments: '{"idempotency_key":"never","operations":[]}' } },
      { id: "ask", type: "function", function: { name: "request_human_input", arguments: '{"question":"你希望采用什么布局？"}' } },
    ] }, finish_reason: "tool_calls" }] });
    const assistant = request.messages.find((item) => item.tool_calls?.some((call) => call.id === "ask"));
    assert.ok(assistant?.tool_calls);
    assert.equal(assistant.tool_calls.length, 2);
    const receipts = request.messages.filter((item) => item.role === "tool");
    assert.deepEqual(receipts.map((item) => item.tool_call_id).sort(), ["ask", "write"]);
    assert.match(String(receipts.find((item) => item.tool_call_id === "ask")?.content), /紧凑列表/);
    assert.match(String(receipts.find((item) => item.tool_call_id === "write")?.content), /not_executed/);
    return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: "已理解，采用紧凑列表。" }, finish_reason: "stop" }] });
  });
  const input = { session: fixture.session, messages: [message], allowedToolNames: ["request_human_input", "workspace_apply_operations"], fetchImpl: provider, onDelta: () => {} };
  const first = await streamProviderConversationReply(input);
  assert.equal(calls, 1);
  assert.equal(first.evidence.human_input_action_ids?.length, 1);
  const actionId = first.evidence.human_input_action_ids![0]!;
  const action = getConversationAction(fixture.session.session_id, actionId)!;
  assert.equal(action.status, "waiting_input");
  assert.equal(publicConversationAction(action).human_continuation, undefined);
  assert.equal(listConversationActions(fixture.session.session_id).some(item => item.tool_name === "workspace_apply_operations"), false);
  const reply = { intent: "continue" as const, text: "紧凑列表", expected_revision: 1, idempotency_key: "answer-1" };
  recordHumanReply(fixture.session.session_id, actionId, reply);
  assert.equal(recordHumanReply(fixture.session.session_id, actionId, reply).human_input!.revision, 2);
  assert.throws(() => recordHumanReply(fixture.session.session_id, actionId, { ...reply, text: "different" }), /different answer/);
  assert.ok(humanInputContinuation(getSession(fixture.session.session_id)!));
  assert.throws(() => humanInputContinuation({ ...fixture.session, metadata: { ...fixture.session.metadata, conversation_model: "different-model" } }), /original Provider\/model/);
  const independent = await streamProviderConversationReply({ ...input, resumeHumanInput: false, allowedToolNames: [],
    fetchImpl: streamingProviderFetch(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as HumanLoopProviderRequest;
      assert.equal(body.messages.some((item) => item.role === "tool"), false);
      return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: "Independent business discussion." }, finish_reason: "stop" }] });
    }) });
  assert.equal(independent.evidence.resumed_human_input_action_ids, undefined);
  assert.equal(getConversationAction(fixture.session.session_id, actionId)!.human_input!.state, "queued", "A separate workflow review must not consume an unrelated question.");
  const final = await streamProviderConversationReply({ ...input, deferHumanInputCommit: true });
  assert.equal(calls, 2);
  assert.equal(final.evidence.completion_contract.status, "satisfied");
  assert.equal(getConversationAction(fixture.session.session_id, actionId)!.human_input!.state, "queued");
  assert.deepEqual(humanInputContinuation(fixture.session)?.completedReply, final);
  assert.equal(publicConversationAction(getConversationAction(fixture.session.session_id, actionId)!).human_continuation, undefined);
  assert.deepEqual(await streamProviderConversationReply(input), final);
  assert.equal(calls, 2, "A saved Provider reply is reused after interrupted application persistence.");
  assert.equal(getConversationAction(fixture.session.session_id, actionId)!.human_input!.state, "consumed");
  } finally { if (previousPath === undefined) delete process.env.MY_MATE_SQLITE_PATH; else process.env.MY_MATE_SQLITE_PATH = previousPath; }
});
}

test("multiple questions wait for each answer and preserve matched tool results across discussion rounds", async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture();
  const message = createSessionMessage({ session_id: fixture.session.session_id, role: "user", kind: "text", content: { text: "Discuss the layout and color." } });
  let round = 0;
  const fetchImpl = streamingProviderFetch(async (_url, init) => {
    round += 1;
    const body = JSON.parse(String(init?.body)) as HumanLoopProviderRequest;
    if (round === 3) {
      assert.equal(body.messages.filter((item) => item.role === "tool").length, 3);
      return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: "采用绿色紧凑列表。" }, finish_reason: "stop" }] });
    }
    const questions = round === 1 ? ["采用什么布局？", "采用什么配色？"] : ["建议绿色紧凑列表，是否继续？"];
    return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: null, tool_calls: questions.map((question, index) => ({
      id: `ask-${round}-${index}`, type: "function", function: { name: "request_human_input", arguments: JSON.stringify({ question }) },
    })) }, finish_reason: "tool_calls" }] });
  });
  const input = { session: fixture.session, messages: [message], allowedToolNames: ["request_human_input"], fetchImpl, onDelta: () => {} };
  const first = await streamProviderConversationReply(input);
  const ids = first.evidence.human_input_action_ids!;
  recordHumanReply(fixture.session.session_id, ids[0]!, { intent: "discuss", text: "紧凑列表，先讨论。", expected_revision: 1, idempotency_key: "layout" });
  assert.equal(humanInputContinuation(fixture.session), null);
  recordHumanReply(fixture.session.session_id, ids[1]!, { intent: "continue", text: "绿色", expected_revision: 1, idempotency_key: "color" });
  const discussion = await streamProviderConversationReply(input);
  const nextId = discussion.evidence.human_input_action_ids![0]!;
  assert.ok(JSON.stringify(publicHumanQuestion(getConversationAction(fixture.session.session_id, nextId)!)).includes("绿色"));
  assert.equal(humanInputContinuation(fixture.session), null);
  assert.equal(getConversationAction(fixture.session.session_id, nextId)!.human_input!.issue_id, getConversationAction(fixture.session.session_id, ids[1]!)!.human_input!.issue_id);
  recordHumanReply(fixture.session.session_id, nextId, { intent: "continue", text: "按此继续", expected_revision: 1, idempotency_key: "final" });
  assert.equal((await streamProviderConversationReply(input)).evidence.completion_contract.status, "satisfied");
  assert.equal(round, 3);
});

test("discussion restriction is enforced at the executor even if a write is in the visible tool list", async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture();
  const result = await executeConversationTool({ session: fixture.session, humanDiscussion: true,
    call: { id: "forbidden-write", name: "workspace_apply_operations", arguments: { idempotency_key: "no-write", operations: [{ kind: "write", path: "never.txt", content: "never" }] } } });
  assert.equal(result.is_error, true);
  assert.equal(result.content.code, "human_discussion_read_only");
});

test("business discussion cannot target unapproved nodes or stand in for technical authorization", async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture();
  const result = await executeConversationTool({ session: fixture.session, humanDiscussion: true,
    humanReviewContext: { allowed_target_node_ids: [fixture.frontend.node.node_id] },
    call: { id: "invalid-target", name: "human_review_decide", arguments: {
      decision: "revise", target_node_ids: [fixture.backend.node.node_id], feedback: "not authorized", summary: "not dispatched",
    } } });
  assert.equal(result.is_error, true);
  assert.equal(result.content.code, "human_review_target_invalid");
  const server = await startTestServer({ conversation: { fetchImpl: fixture.fetchImpl } });
  try {
    await server.app.locals.runAgentDag("default", fixture.dag.dag_id);
    const gate = listAgentDagGates("default", fixture.dag.dag_id).find(item => item.status === "pending")!;
    assert.throws(() => humanReviewScope(getAgentDag("default", fixture.dag.dag_id)!, { ...gate, category: "tool_authorization" }), /Technical authorization/);
    const calls = fixture.requests.length;
    const response = await postJson(`${server.baseUrl}/api/sessions/${fixture.session.session_id}/human-interactions/${gate.gate_id}/respond`,
      { intent: "defer", text: "稍后再看", expected_revision: 0, idempotency_key: "defer-review" });
    assert.equal(response.status, 200);
    await server.app.locals.recoverHumanLoop();
    assert.equal(fixture.requests.length, calls, "Deferring a review never calls a model.");
    assert.equal(listAgentDagGates("default", fixture.dag.dag_id).find(item => item.gate_id === gate.gate_id)?.status, "pending");
    assert.equal(listAgentResults(fixture.frontend.task.task_id).length, 1);
  } finally { await server.close(); }
});

test("main Agent human input survives a new app instance and resumes once through the production response API", { timeout: 60000 }, async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture();
  let calls = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    calls += 1;
    const body = JSON.parse(String(init?.body));
    if (calls > 1) {
      assert.ok((body as HumanLoopProviderRequest).messages.some((message) => message.role === "tool" && String(message.content).includes("紧凑列表")));
      return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: "已收到，采用紧凑列表。" }, finish_reason: "stop" }] });
    }
    return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: null, tool_calls: [
      { id: "ask-app", type: "function", function: { name: "request_human_input", arguments: '{"question":"请选择布局方式？"}' } },
    ] }, finish_reason: "tool_calls" }] });
  };
  let server = await startTestServer({ conversation: { fetchImpl } });
  try {
    const first = await server.app.locals.streamConversationTurn({ sessionId: fixture.session.session_id,
      content: "询问我需要什么布局，不要创建流程。", allowedToolNames: ["request_human_input"], onDelta: () => {} });
    assert.equal(getLatestTaskCheckpoint(fixture.session.session_id)?.status, "waiting_human");
    assert.equal(calls, 1);
    const requestId = first.providerEvidence.human_input_action_ids[0];
    await server.close();
    server = await startTestServer({ conversation: { fetchImpl } });
    const payload = { intent: "continue", text: "紧凑列表", expected_revision: 1, idempotency_key: "resume-after-restart" };
    const url = `${server.baseUrl}/api/sessions/${fixture.session.session_id}/human-interactions/${requestId}/respond`;
    const response = await postJson(url, payload);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    for (let attempt = 0; attempt < 200 && getLatestTaskCheckpoint(fixture.session.session_id)?.status !== "completed"; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(getLatestTaskCheckpoint(fixture.session.session_id)?.status, "completed");
    assert.equal(getLatestTaskCheckpoint(fixture.session.session_id)?.resume_attempts, 0);
    assert.equal(calls, 2);
    assert.equal((await postJson(url, payload)).status, 200);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(calls, 2);
    const completed = getLatestTaskCheckpoint(fixture.session.session_id)!;
    await server.app.locals.recoverConversationCheckpoints(undefined, fixture.session.session_id);
    assert.equal(getLatestTaskCheckpoint(fixture.session.session_id)?.checkpoint_id, completed.checkpoint_id);
    assert.equal(getLatestTaskCheckpoint(fixture.session.session_id)?.status, "completed");
    const stale = getConversationAction(fixture.session.session_id, requestId)!;
    stale.human_input!.state = "queued";
    saveConversationAction(stale);
    scheduleHumanLoop("default", fixture.session.session_id);
    await server.app.locals.recoverHumanLoop();
    assert.equal(getConversationAction(fixture.session.session_id, requestId)?.human_input?.state, "superseded");
    assert.equal(pendingHumanLoopSessions().some(item => item.session_id === fixture.session.session_id), false);
    assert.equal(calls, 2, "A stale outbox item never resurrects a completed Agent turn.");
  } finally { await server.close(); }
});

// Session n74gl9: the user answered an Agent question in the chat box, the Agent
// asked a second question, and the panel kept offering the first one. Answering
// it there was rejected with "no longer the active Agent turn".
test("a question the conversation has moved past is no longer offered in the panel", { timeout: 60000 }, async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture();
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: null, tool_calls: [
      { id: `ask-${calls}`, type: "function", function: { name: "request_human_input", arguments: JSON.stringify({ question: calls === 1 ? "你想查哪里的余额？" : "是哪个模型平台？" }) } },
    ] }, finish_reason: "tool_calls" }] });
  };
  const server = await startTestServer({ conversation: { fetchImpl } });
  try {
    const sessionId = fixture.session.session_id;
    const listed = async () => ((await getJson(`${server.baseUrl}/api/sessions/${sessionId}/human-interactions`)).body.requests as Array<{ request_id: string }>)
      .map(item => item.request_id);
    const first = await server.app.locals.streamConversationTurn({ sessionId, content: "帮我查下余额。", allowedToolNames: ["request_human_input"], onDelta: () => {} });
    const firstId = first.providerEvidence.human_input_action_ids[0];
    assert.deepEqual(await listed(), [firstId]);
    const second = await server.app.locals.streamConversationTurn({ sessionId, content: "查当前连接的模型的余额。", allowedToolNames: ["request_human_input"], onDelta: () => {} });
    const secondId = second.providerEvidence.human_input_action_ids[0];
    assert.notEqual(secondId, firstId);
    assert.deepEqual(await listed(), [secondId], "only the question the Agent is actually waiting on is offered");
    const stale = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/human-interactions/${firstId}/respond`,
      { intent: "continue", text: "DeepSeek", expected_revision: 1, idempotency_key: "late-answer" });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "human_input_stale");
    assert.match(String(stale.body.message), /Reply in the chat/u);
  } finally { await server.close(); }
});

test("two independent Workers keep their own questions and resume only after their own answers", { timeout: 60000 }, async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture();
  const asked = new Set<string>();
  const fetchImpl: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    const text = JSON.stringify(body.messages);
    const branch = ["HUMAN_FRONTEND", "HUMAN_BACKEND"].find(marker => text.includes(marker));
    if (branch && !asked.has(branch)) {
      asked.add(branch);
      return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: null, tool_calls: [
        { id: `ask-${branch}`, type: "function", function: { name: "request_human_input", arguments: JSON.stringify({ question: `${branch} 需要什么调整？` }) } },
      ] }, finish_reason: "tool_calls" }] });
    }
    return fixture.fetchImpl(url, init);
  };
  const server = await startTestServer({ conversation: { fetchImpl } });
  try {
    await server.app.locals.runAgentDag("default", fixture.dag.dag_id);
    const dag = getAgentDag("default", fixture.dag.dag_id)!;
    const frontend = dag.nodes.find(node => node.node_id === fixture.frontend.node.node_id)!;
    const backend = dag.nodes.find(node => node.node_id === fixture.backend.node.node_id)!;
    assert.equal(frontend.status, "blocked");
    assert.equal(backend.status, "blocked");
    const frontendSessionId = String(frontend.metadata.human_input_session_id);
    const backendSessionId = String(backend.metadata.human_input_session_id);
    assert.notEqual(frontendSessionId, backendSessionId);
    const respond = async (sessionId: string, text: string) => {
      const question = listConversationActions(sessionId).find(action => action.human_input)!;
      const response = await postJson(`${server.baseUrl}/api/sessions/${fixture.session.session_id}/human-interactions/${question.action_id}/respond`,
        { intent: "continue", text, expected_revision: 1, idempotency_key: `answer:${question.action_id}` });
      assert.equal(response.status, 200, JSON.stringify(response.body));
    };
    await respond(frontendSessionId, "前端采用紧凑列表");
    for (let attempt = 0; attempt < 300 && !listAgentResults(fixture.frontend.task.task_id).length; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(listAgentResults(fixture.frontend.task.task_id).length, 1);
    assert.equal(listAgentResults(fixture.backend.task.task_id).length, 0);
    assert.equal(getAgentDag("default", fixture.dag.dag_id)?.nodes.find(node => node.node_id === backend.node_id)?.status, "blocked");
    await respond(backendSessionId, "后端保留原有接口");
    for (let attempt = 0; attempt < 300 && !listAgentDagGates("default", fixture.dag.dag_id).some(gate => gate.status === "pending"); attempt++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(listAgentResults(fixture.backend.task.task_id).length, 1);
    assert.equal(listAgentResults(fixture.frontend.task.task_id).length, 1);
    assert.ok(listAgentDagGates("default", fixture.dag.dag_id).some(gate => gate.status === "pending"));
  } finally { await server.close(); }
});

test("a completed human continuation is reused after application restart before checkpoint persistence", { timeout: 60000 }, async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture();
  let calls = 0;
  const fetchImpl = streamingProviderFetch(async () => {
    calls += 1;
    return Response.json({ model: "fixture", choices: [{ message: calls === 1
      ? { role: "assistant", content: null, tool_calls: [{ id: "crash-ask", type: "function", function: { name: "request_human_input", arguments: '{"question":"需要哪种布局？"}' } }] }
      : { role: "assistant", content: "已经确认采用紧凑列表。" }, finish_reason: calls === 1 ? "tool_calls" : "stop" }] });
  });
  let server = await startTestServer({ conversation: { fetchImpl } });
  try {
    const first = await server.app.locals.streamConversationTurn({ sessionId: fixture.session.session_id,
      content: "询问布局，不要创建工作流。", allowedToolNames: ["request_human_input"], onDelta: () => {} });
    const requestId = first.providerEvidence.human_input_action_ids[0];
    await server.close();
    recordHumanReply(fixture.session.session_id, requestId, { intent: "continue", text: "紧凑列表", expected_revision: 1, idempotency_key: "crash-answer" });
    await streamProviderConversationReply({ session: getSession(fixture.session.session_id)!, messages: listSessionMessages(fixture.session.session_id),
      allowedToolNames: ["request_human_input"], fetchImpl, onDelta: () => {}, deferHumanInputCommit: true });
    assert.equal(getLatestTaskCheckpoint(fixture.session.session_id)?.status, "waiting_human");
    assert.equal(getConversationAction(fixture.session.session_id, requestId)?.human_input?.state, "queued");
    server = await startTestServer({ conversation: { fetchImpl } });
    await server.app.locals.recoverHumanLoop();
    assert.equal(getLatestTaskCheckpoint(fixture.session.session_id)?.status, "completed");
    assert.equal(getConversationAction(fixture.session.session_id, requestId)?.human_input?.state, "consumed");
    assert.equal(calls, 2, "Persisted response recovery does not bill another model request.");
    assert.ok(listSessionMessages(fixture.session.session_id).some(message => message.content.text === "已经确认采用紧凑列表。"));
  } finally { await server.close(); }
});

test("a Worker question pauses only its branch and continues the same child conversation after the answer", { timeout: 60000 }, async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture();
  let asked = false;
  const fetchImpl: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    const text = JSON.stringify(body.messages);
    if (text.includes("HUMAN_FRONTEND") && !asked) {
      asked = true;
      return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: null, tool_calls: [
        { id: "worker-ask", type: "function", function: { name: "request_human_input", arguments: '{"question":"前端使用哪种布局？"}' } },
      ] }, finish_reason: "tool_calls" }] });
    }
    return fixture.fetchImpl(url, init);
  };
  const server = await startTestServer({ conversation: { fetchImpl } });
  try {
    await server.app.locals.runAgentDag("default", fixture.dag.dag_id);
    const dag = getAgentDag("default", fixture.dag.dag_id)!;
    assert.equal(dag.nodes.find(node => node.node_id === fixture.backend.node.node_id)?.status, "completed");
    const frontend = dag.nodes.find(node => node.node_id === fixture.frontend.node.node_id)!;
    assert.equal(frontend.status, "blocked", JSON.stringify(frontend.metadata));
    const childId = String(frontend.metadata.human_input_session_id);
    const requestId = listConversationActions(childId).find(action => action.human_input)!.action_id;
    const response = await postJson(`${server.baseUrl}/api/sessions/${fixture.session.session_id}/human-interactions/${requestId}/respond`,
      { intent: "continue", text: "紧凑列表", expected_revision: 1, idempotency_key: "worker-answer" });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    for (let attempt = 0; attempt < 300 && !listAgentResults(fixture.frontend.task.task_id).length; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(listAgentResults(fixture.frontend.task.task_id).length, 1, JSON.stringify(getAgentDag("default", fixture.dag.dag_id)?.nodes));
    assert.equal(listAgentResults(fixture.backend.task.task_id).length, 1);
    assert.equal(getConversationAction(childId, requestId)!.human_input!.state, "consumed");
  } finally { await server.close(); }
});

test("an applied human review restores its authorized context for background DAG dispatch after restart", async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture();
  const server = await startTestServer({ conversation: { fetchImpl: fixture.fetchImpl } });
  try {
    await server.app.locals.runAgentDag("default", fixture.dag.dag_id);
    const gate = listAgentDagGates("default", fixture.dag.dag_id).find(item => item.status === "pending")!;
    const response = await postJson(`${server.baseUrl}/api/sessions/${fixture.session.session_id}/human-interactions/${gate.gate_id}/respond`,
      { intent: "defer", text: "稍后调整前端", expected_revision: 0, idempotency_key: "restart-dispatch" });
    assert.equal(response.status, 200);
    const action = listConversationActions(fixture.session.session_id).find(item => item.human_review_job)!;
    action.human_review_job!.intent = "continue";
    action.human_review_job!.state = "applied";
    action.human_review_job!.decision = { decision: "revise", target_node_ids: [fixture.frontend.node.node_id], feedback: "只改前端", summary: "只改前端" };
    saveConversationAction(action);
    resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: false, resolvedBy: "test",
      response: { decision: "rejected", human_review_action_id: action.action_id, target_node_ids: [fixture.frontend.node.node_id] } });
    assert.equal(getRequestAuthContext(), null);
    let dispatches = 0;
    const modelCalls = fixture.requests.length;
    await processHumanReview(action, { runDag: async input => {
      dispatches += 1;
      assert.equal(getRequestAuthContext()?.principal.principal_id, action.human_review_job!.context.principal.principal_id);
      assert.equal(getRequestAuthContext()?.selected_workspace.workspace_id, input.workspaceId);
      assert.equal(input.dagId, fixture.dag.dag_id);
    } });
    assert.equal(dispatches, 1);
    assert.equal(getConversationAction(fixture.session.session_id, action.action_id)?.human_review_job?.resume_dispatched, true);
    assert.equal(fixture.requests.length, modelCalls, "Restoring dispatch must not repeat the paid discussion");
    assert.equal(getRequestAuthContext(), null);
    action.human_review_job!.resume_dispatched = false;
    saveConversationAction(action);
    upsertWorkspaceMember({ workspaceId: "default", principal: action.human_review_job!.context.principal, role: "owner", status: "revoked" });
    await processHumanReview(action, { runDag: async () => { dispatches += 1; } });
    assert.equal(dispatches, 1, "Persisted approval cannot bypass a revoked membership");
    assert.equal(getConversationAction(fixture.session.session_id, action.action_id)?.human_review_job?.state, "failed");
  } finally { await server.close(); }
});

for (const feedback of ["", "审核通过，但本次人工明确拒绝，仍需调整前端"]) {
test(`Reject cannot approve or dispatch unspecified revisions: ${feedback || "no feedback"}`, { timeout: 60000 }, async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture();
  const server = await startTestServer({ conversation: { fetchImpl: fixture.fetchImpl } });
  try {
    await server.app.locals.runAgentDag("default", fixture.dag.dag_id);
    const gate = listAgentDagGates("default", fixture.dag.dag_id).find(item => item.status === "pending")!;
    const before = fixture.requests.length;
    const rejected = await postJson(`${server.baseUrl}/api/agent-dags/${fixture.dag.dag_id}/gates/${gate.gate_id}/resolve`, {
      approved: false, response: { decision: "rejected", feedback }, resume: true,
    });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    for (let iteration = 0; iteration < 200 && ["queued", "running"].includes(listConversationActions(fixture.session.session_id).find(item => item.human_review_job)?.human_review_job?.state || "queued"); iteration++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(listAgentDagGates("default", fixture.dag.dag_id).find(item => item.gate_id === gate.gate_id)?.status, "pending");
    assert.ok(fixture.requests.slice(before).every(item => item.mode === "consultation"));
    assert.equal(listAgentResults(fixture.frontend.task.task_id).length, 1);
    if (feedback) assert.equal(listConversationActions(fixture.session.session_id).find(item => item.human_review_job)?.human_review_job?.state, "failed");
  } finally { await server.close(); }
});
}

for (const autoResume of [true, false]) {
test(`Reject button uses main Agent selective dispatch instead of rerunning Review first (auto_resume=${autoResume})`, { timeout: 90000 }, async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture({ autoResume });
  const server = await startTestServer({ conversation: { fetchImpl: fixture.fetchImpl } });
  try {
    await server.app.locals.runAgentDag("default", fixture.dag.dag_id);
    const gate = listAgentDagGates("default", fixture.dag.dag_id).find(item => item.status === "pending")!;
    const backendResult = listAgentResults(fixture.backend.task.task_id).at(-1)!.result_id;
    const before = fixture.requests.length;
    const url = `${server.baseUrl}/api/agent-dags/${fixture.dag.dag_id}/gates/${gate.gate_id}/resolve`;
    const body = { approved: false, response: { decision: "rejected", feedback: "只修改前端布局，后端保持不变。" }, resume: true };
    const rejected = await postJson(url, body);
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.human_review_queued, true);
    assert.equal((await postJson(url, body)).status, 200);
    for (let iteration = 0; iteration < 500 && !listAgentDagGates("default", fixture.dag.dag_id).some(item => item.status === "pending" && item.gate_id !== gate.gate_id); iteration++) await new Promise(resolve => setTimeout(resolve, 50));
    const latest = getAgentDag("default", fixture.dag.dag_id)!;
    assert.deepEqual(fixture.requests.slice(before).map(item => item.mode).filter(mode => ["frontend", "backend", "review"].includes(mode)), ["frontend", "review"]);
    assert.equal(listAgentResults(fixture.backend.task.task_id).at(-1)!.result_id, backendResult);
    assert.equal(listAgentResults(fixture.frontend.task.task_id).length, 2);
    assert.equal(listAgentResults(fixture.review.task.task_id).length, 2);
    assert.ok(listAgentDagGates("default", fixture.dag.dag_id).some(item => item.status === "pending" && item.gate_id !== gate.gate_id));
    const jobs = listConversationActions(fixture.session.session_id).filter(item => item.human_review_job);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].arguments.explicit_rejection, true);
    assert.equal(jobs[0].human_review_job?.decision?.decision, "revise");
    assert.notEqual((latest.blocking_reason?.details as Record<string, unknown>)?.pending_gate_id, gate.gate_id);
  } finally { await server.close(); }
});

test(`production Human Loop directly revises frontend before Review and renewed acceptance (auto_resume=${autoResume})`, { timeout: 90000 }, async () => {
  resetTestRoot();
  const fixture = seedHumanLoopFixture({ autoResume });
  const server = await startTestServer({ conversation: { fetchImpl: fixture.fetchImpl } });
  try {
    await server.app.locals.runAgentDag("default", fixture.dag.dag_id);
    const gate = listAgentDagGates("default", fixture.dag.dag_id).find(item => item.status === "pending")!;
    assert.ok(gate, JSON.stringify(getAgentDag("default", fixture.dag.dag_id)?.nodes));
    const initialBackend = listAgentResults(fixture.backend.task.task_id).length;
    assert.equal(initialBackend, 1);
    const url = `/api/sessions/${fixture.session.session_id}/human-interactions/${gate.gate_id}/respond`;
    const submit = await postJson(`${server.baseUrl}${url}`, { intent: "discuss", text: "先讨论前端布局，不要修改，后端保持不变。", expected_revision: 0, idempotency_key: "discuss-1" });
    assert.equal(submit.status, 200, JSON.stringify(submit.body));
    for (let iteration = 0; iteration < 200 && listConversationActions(fixture.session.session_id).find(item => item.human_review_job)?.human_review_job?.state !== "waiting"; iteration++) await new Promise(resolve => setTimeout(resolve, 50));
    const discussed = listConversationActions(fixture.session.session_id).find(item => item.human_review_job)!;
    assert.equal(discussed.human_review_job?.state, "waiting", discussed.human_review_job?.error);
    assert.equal((await postJson(`${server.baseUrl}${url}`, { intent: "discuss", text: "先讨论前端布局，不要修改，后端保持不变。", expected_revision: 0, idempotency_key: "discuss-1" })).status, 200);
    assert.equal((await postJson(`${server.baseUrl}${url}`, { intent: "continue", text: "旧页面的指令", expected_revision: 0, idempotency_key: "stale-reply" })).status, 409);
    assert.equal(listAgentResults(fixture.frontend.task.task_id).length, 1);
    assert.equal(listAgentResults(fixture.backend.task.task_id).length, initialBackend);
    assert.equal(listAgentDagGates("default", fixture.dag.dag_id).find(item => item.gate_id === gate.gate_id)?.status, "pending");
    const beforeContinue = fixture.requests.length;
    const continued = await postJson(`${server.baseUrl}${url}`, { intent: "continue", text: "按刚才讨论的，只改前端布局，后端接口不变。", expected_revision: 1, idempotency_key: "continue-1" });
    assert.equal(continued.status, 200, JSON.stringify(continued.body));
    for (let iteration = 0; iteration < 500 && listAgentDagGates("default", fixture.dag.dag_id).filter(item => item.status === "pending").every(item => item.gate_id === gate.gate_id); iteration++) await new Promise(resolve => setTimeout(resolve, 50));
    const latest = getAgentDag("default", fixture.dag.dag_id)!;
    assert.equal(listAgentResults(fixture.frontend.task.task_id).length, 2, JSON.stringify(latest.nodes));
    assert.equal(listAgentResults(fixture.backend.task.task_id).length, 1);
    assert.equal(listAgentResults(fixture.review.task.task_id).length, 2);
    assert.deepEqual(fixture.requests.slice(beforeContinue).map(item => item.mode).filter(mode => ["frontend", "backend", "review"].includes(mode)), ["frontend", "review"]);
    assert.ok(Number(latest.budget_usage.coordination_tokens) > 0);
    assert.ok(listAgentDagGates("default", fixture.dag.dag_id).some(item => item.status === "pending" && item.gate_id !== gate.gate_id));
    assert.ok(listSessionMessages(fixture.session.session_id).some(item => item.role === "orchestrator" && !String(item.content.text).startsWith("{")));
    for (let iteration = 0; iteration < 200 && !listConversationActions(fixture.session.session_id).some(item => item.human_review_job?.resume_dispatched); iteration++) await new Promise(resolve => setTimeout(resolve, 20));
    const applied = listConversationActions(fixture.session.session_id).find(item => item.human_review_job?.state === "applied")!;
    applied.human_review_job!.resume_dispatched = false;
    saveConversationAction(applied);
    const callsBeforeRecovery = fixture.requests.length;
    await processHumanReview(applied, { runDag: async () => { assert.fail("A newer pending Human Gate already acknowledges the previous dispatch"); } });
    assert.equal(getConversationAction(fixture.session.session_id, applied.action_id)?.human_review_job?.resume_dispatched, true);
    assert.equal(fixture.requests.length, callsBeforeRecovery);
    assert.ok(listAgentDagGates("default", fixture.dag.dag_id).some(item => item.status === "pending" && item.gate_id !== gate.gate_id));
  } finally { await server.close(); }
});
}
