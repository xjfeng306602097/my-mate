import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createApp } from "../src/app.js";
import { agentDagDeliveryAssessment, agentDagFinalDeliveryText, qualifiedAgentDagFinalResult } from "../src/agent-dag-aggregation.js";
import { AGENT_DAG_COORDINATION_TOOLS, acknowledgeAgentDagCoordination, agentDagCoordinationStable, coordinationIdentity, createAgentDagCoordinator, enqueueAgentDagCoordination, guardedCoordinationToolCall, needsAgentDagReconciliation, pendingAgentDagCoordinationEvents, recordAgentDagCoordinationEvent } from "../src/agent-dag-coordination.js";
import { AgentDagSupervisor } from "../src/agent-dag-supervisor.js";
import { agentDagAggregationProjection, agentDagCompletionBarrier, createAgentDagDelivery } from "../src/agent-dag-delivery.js";
import { reconcileAgentDagUsage, repairAgentDagTerminalEvent, supersededActiveAgentRuns } from "../src/agent-dag-runner.js";
import { acquireAgentDagLease, getAgentDagFencingToken, releaseAgentDagLease } from "../src/agent-dag-lease-store.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { historicalExecutionUsageSamples } from "../src/agent-execution-cost.js";
import { buildLongTaskRuntimeState } from "../src/conversation-usage-accounting.js";
import { addAgentDagTask, createAgentDag, createAgentDagGate, getAgentDag, getAgentTask, listAgentDagGates, listAgentMessages, listAgentResults, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, createAgentRun, listWorkflowAgentRuns, saveAgentRun, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { ensureConversationCodingTransaction, finalizeConversationCodingTransaction } from "../src/conversation-coding-workspace.js";
import { listConversationEvents } from "../src/conversation-event-store.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { compactToolResultContent } from "../src/conversation-provider.js";
import { createDagProposal, saveDagProposal } from "../src/dag-proposal-store.js";
import { readConversationToolResultPage } from "../src/conversation-tool-result-reader.js";
import { claimConversationInbox, getConversationInbox, listConversationInbox, settleConversationInbox } from "../src/conversation-inbox-store.js";
import { claimConversationRequestReceipt } from "../src/conversation-request-receipt-store.js";
import { acquireConversationTurnLease, getConversationTurnLease, releaseConversationTurnLease, requestConversationTurnCancellation } from "../src/conversation-turn-lease-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive, withWorkflowRuntimeRelationalPrimary } from "../src/relational/workflow/primary-store.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { getRequestAuthContext, resolveTrustedRequestContext, runWithRequestContext } from "../src/request-security.js";
import { createSessionMessage, listSessionMessages, saveSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, transitionTaskCheckpoint } from "../src/task-checkpoint-store.js";
import type { AgentDagRecord, AgentResultRecord } from "../src/types.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { upsertWorkspaceMember } from "../src/workspace-store.js";
import { freshCoordinationText } from "../src/agent-dag-coordination.js";
import { auditAllPersistedWorkflowLifecycles, auditPersistedWorkflowLifecycle } from "../src/workflow-lifecycle-audit.js";
import { getJson, resetTestRoot, startTestServer, streamingProviderFetch } from "./helpers.js";

test("a slow coordination response uses current step status without claiming final delivery", () => {
  const { dag } = fixture();
  const initial = structuredClone(dag);
  const stale = "The first branch still needs your decision.";
  assert.equal(freshCoordinationText(initial, dag, stale), stale);
  for (const node of dag.nodes) node.status = "completed";
  const text = freshCoordinationText(initial, dag, stale);
  assert.match(text, /2\/2 steps completed/u);
  assert.match(text, /being prepared/u);
  assert.ok(!text.includes(stale));
  dag.objective = "四城薪酬调研";
  dag.nodes[1]!.status = "blocked";
  assert.match(freshCoordinationText(initial, dag, stale), /需要处理/u);
});

async function waitUntil(predicate: () => boolean, description: string) {
  const deadline = Date.now() + 15_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, description);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("final file delivery presents the verified download instead of the structured coordination receipt", () => {
  const result = { summary: '{"cases":["中文用例"],"artifact":{"id":"report"}}', output: {}, artifact_refs: [{
    artifact_id: "report", kind: "generated_output", name: "report.md", uri: "/api/sessions/child/artifacts/report/download",
  }] } as AgentResultRecord;
  assert.equal(agentDagFinalDeliveryText(result), "任务已完成，文件已生成。\n\n[report.md](/api/sessions/child/artifacts/report/download)");
  assert.match(agentDagFinalDeliveryText({ ...result, artifact_refs: [] }), /- 中文用例/u);
  const narrative = "Actual narrative.\n\n[report.md](/api/sessions/child/artifacts/report/download)";
  assert.equal(agentDagFinalDeliveryText({ ...result, summary: "Actual narrative." }), narrative);
  assert.equal(agentDagFinalDeliveryText({ ...result, summary: narrative }), narrative);
  assert.doesNotMatch(agentDagFinalDeliveryText({ ...result, artifact_refs: [{ ...result.artifact_refs[0]!, uri: "javascript:alert(1)" }] }), /javascript:/u);
});

test("structured final reports become readable tables and complete conclusions without exposing routing fields", () => {
  const comparison = { comparison_table: [
    { 指标: "常住人口", 广州: "1882.70万人", 深圳: "1779.01万人", 口径说明: "2023年末" },
    { 指标: "性别比", 广州: "111.98", 北京: "105.5", 口径说明: "七普\n男性|女性" },
  ], conclusions: Array.from({ length: 40 }, (_, index) => `结论 ${index + 1}`),
  data_caveats: ["统计年份不同，不作同年排名。", "缺失值不能当作零。"], evidence_labeling: "全部来自上游调研，未另行补充。" };
  const summary = JSON.stringify({ session_id: "internal-session", comparison });
  const saved = { summary, output: { comparison }, artifact_refs: [] } as unknown as AgentResultRecord;
  const text = agentDagFinalDeliveryText(saved);
  assert.match(text, /## 对比结果\n\n### 对比表/u);
  assert.match(text, /\| 指标 \| 广州 \| 深圳 \| 口径说明 \| 北京 \|/u);
  assert.match(text, /七普<br>男性&#124;女性/u);
  assert.match(text, /- 结论 40/u);
  assert.match(text, /### 数据口径与限制/u);
  assert.match(text, /缺失值不能当作零/u);
  assert.match(text, /全部来自上游调研/u);
  assert.doesNotMatch(text, /internal-session|session_id|"comparison"/u);
  assert.equal(saved.summary, summary);
  assert.equal(saved.output.comparison, comparison);
  assert.equal(agentDagFinalDeliveryText({ ...saved, summary: `\`\`\`json\n${summary}\n\`\`\`` }), text);
});

test("delivery preserves narrative and code, handles nested values, and escapes table controls", () => {
  const saved = { summary: "", output: {}, artifact_refs: [] } as unknown as AgentResultRecord;
  for (const summary of ["Actual report with {braces}.", '{"broken":', '```js\nconst value = { done: true };\n```']) {
    assert.equal(agentDagFinalDeliveryText({ ...saved, summary }), summary);
  }
  const text = agentDagFinalDeliveryText({ ...saved, summary: JSON.stringify({
    markdown: "# Verified report\n\n[source](https://example.com)",
    checks: [{ passing: true, total: 0, missing: null, text: '<img src=x onerror=alert(1)>|line\nnext' }],
    nested: { facts: ["First", { detail: "Second", session_id: "wire-only" }] },
  }) });
  assert.match(text, /^# Verified report/u);
  assert.match(text, /\[source\]\(https:\/\/example.com\)/u);
  assert.match(text, /\| true \| 0 \|  \| &lt;img src=x onerror=alert\(1\)&gt;&#124;line<br>next \|/u);
  assert.match(text, /Second/u);
  assert.doesNotMatch(text, /wire-only|<img/u);
  assert.equal(agentDagFinalDeliveryText({ ...saved, summary: '{"session_id":"hidden"}' }), "Task completed.");
});

test("final delivery unwraps a single JSON report surrounded by execution prose and restores Markdown breaks", () => {
  const report = {
    cities: [{ city: "广州", sources: ["https://example.com/weather"] }],
    weather_comparison_table: "天气对比\\n\\n| 日期 | 广州 |\\n| --- | --- |\\n| 10-12 | 晴 33/22℃ |",
    travel_advice: "广州\\n\\n- 午后避开高温",
    data_quality_notes: "降水量未核实",
    itineraries: "第1天\\n\\n- 上午：博物馆\\n- 下午：公园",
    path: "C:\\new\\notes", session_id: "internal-session",
  };
  const summary = `已读取 typed_output，现输出 JSON。\n\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`\n\n执行说明：agent_result_internal。`;
  const saved = { summary, output: { text: summary }, artifact_refs: [] } as unknown as AgentResultRecord;
  const text = agentDagFinalDeliveryText(saved);
  assert.match(text, /## 四城天气对比\n\n天气对比\n\n\| 日期 \| 广州 \|\n\| --- \| --- \|\n\| 10-12 \| 晴 33\/22℃ \|/u);
  assert.match(text, /## 各城三天行程\n\n第1天\n\n- 上午：博物馆\n- 下午：公园/u);
  assert.match(text, /数据口径与未核实事项\n\n降水量未核实/u);
  assert.match(text, /C:\\new\\notes/u);
  assert.ok(text.indexOf("四城天气对比") < text.indexOf("城市与来源"));
  assert.doesNotMatch(text, /```json|typed_output|agent_result_internal|internal-session|\\n\\n|\\n[|#*-]/u);
  assert.equal(saved.summary, summary);
  const withNotes = agentDagFinalDeliveryText({ ...saved,
    summary: `仅供行程规划参考。\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`\n实际出发前须核实天气。` });
  assert.match(withNotes, /仅供行程规划参考/u);
  assert.match(withNotes, /实际出发前须核实天气/u);
  for (const ambiguous of [
    "说明\n```json\n{broken\n```",
    '示例\n```json\n{"first":1}\n```\n```json\n{"second":2}\n```',
    '说明\n```js\nconst answer = { done: true };\n```',
  ]) assert.equal(agentDagFinalDeliveryText({ ...saved, summary: ambiguous }), ambiguous);
});

function persistFixtureDag(dag: AgentDagRecord) {
  for (const node of dag.nodes) {
    const task = getAgentTask(dag.workspace_id, node.task_id)!;
    task.status = node.status;
    saveAgentTask(task);
  }
  dag.state_revision = saveAgentDag(dag).state_revision;
}

function fixture(conversation?: Parameters<typeof createApp>[0], relational = false) {
  resetTestRoot();
  if (relational) {
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_SQLITE_PATH = path.join(process.env.MY_MATE_DATA_DIR!, "_storage", "control-plane.sqlite3");
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  }
  const auth = resolveTrustedRequestContext({ header: () => undefined }, { allowDevelopmentIdentity: true });
  assert.ok(auth.ok);
  const connection = upsertProviderConnection({ connection_id: "main-closure-provider", name: "Test Provider", agent_runtime: "glm", provider: "glm",
    protocol: "openai-compatible", base_url: "https://provider.example", models: ["closure-model"], default_model: "closure-model",
    api_key: "fixture-only-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "closure-model" });
  upsertAgentDefinition({ agentId: "closure-main", name: "Main", createdBy: "test", version: { role: "orchestrator",
    model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "closure-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: [...AGENT_DAG_COORDINATION_TOOLS], denied_tools: [], max_tool_rounds: 4 },
    workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
  const binding = createAgentBindingSnapshot({ agentId: "closure-main" });
  const app = createApp({ conversation: { fetchImpl: async () => { throw new Error("No extra model summary is allowed."); } }, ...conversation });
  const session = createSession({ title: "Main closure", created_by: auth.context.principal.principal_id,
    provider_connection_id: connection.connection_id, model: "closure-model", agent_id: binding.agent_id,
    agent_version: binding.agent_version, agent_binding_mode: "pinned", defer_conversation_reply: true });
  const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Deliver accepted evidence and repair only the affected task." } });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "delegate:main-closure",
    title: "Main closure", objective: "Deliver accepted evidence and repair only the affected task.", orchestratorBinding: binding,
    createdBy: session.created_by, policy: { require_reviewer: false } });
  dag.source_message_id = source.message_id;
  const work = addAgentDagTask({ dag, name: "Work", objective: "Collect evidence", binding, idempotencyKey: "work" });
  const final = addAgentDagTask({ dag, name: "Final", objective: "Combine evidence", binding, dependsOn: [work.node.node_id], idempotencyKey: "final" });
  final.node.metadata = { ...final.node.metadata, execution_purpose: "synthesis", final_aggregate: true };
  persistFixtureDag(dag);
  session.metadata = { ...session.metadata, latest_agent_dag_id: dag.dag_id, agent_dag_coordination_context: auth.context };
  session.status = "running";
  saveSession(session);
  dag.status = "ready";
  dag.nodes.forEach((node) => { node.status = "accepted"; });
  persistFixtureDag(dag);
  dag.status = "running";
  dag.nodes.forEach((node) => { node.status = "running"; });
  persistFixtureDag(dag);
  return { app, session, dag, work, final, context: auth.context };
}

function result(dag: AgentDagRecord, nodeIndex: number, status: AgentResultRecord["status"] = "completed", verified = status === "completed",
  options: { summary?: string; evidence?: Record<string, unknown> } = {}) {
  const node = dag.nodes[nodeIndex]!;
  return saveAgentResult({ task_id: node.task_id, agent_run_id: `fixture-run-${node.node_id}`, status,
    summary: options.summary || (nodeIndex === 1 ? "The final accepted report." : "The evidence branch."), output: {}, artifact_refs: [],
    verification: { status: verified ? "verified" : "unverified", reviewer_agent_run_id: null, evidence: options.evidence || {} }, error_code: null });
}

function finish(dag: AgentDagRecord, status: AgentDagRecord["status"] = "completed") {
  dag.status = status;
  dag.nodes.forEach((node) => { node.status = status === "completed" ? "completed" : "failed"; });
  persistFixtureDag(dag);
}

function resultsFor(dag: AgentDagRecord) {
  return new Map(dag.nodes.flatMap((node) => {
    const saved = listAgentResults(node.task_id).at(-1);
    return saved ? [[node.task_id, saved] as const] : [];
  }));
}

for (const blocker of [null, "unfinished", "gate", "new_user", "wrong_run", "failed_contract"] as const) {
test(`startup settles a completed child loop-limit checkpoint only with matching durable evidence (${blocker || "completed"})`, async () => {
  const { app, session: parent, dag, work } = fixture(undefined, true);
  const child = createSession({ title: "Child conversation", created_by: parent.created_by,
    provider_connection_id: dag.orchestrator_binding.provider_connection_id, model: dag.orchestrator_binding.model,
    defer_conversation_reply: true });
  const run = createAgentRun({ workspaceId: dag.workspace_id, kind: "workflow_node", bindingSnapshot: dag.orchestrator_binding,
    sessionId: child.session_id, workflowRunId: dag.dag_id, nodeRunId: work.node.node_id });
  run.status = "completed";
  run.finished_at = new Date().toISOString();
  saveAgentRun(run);
  work.task.assigned_agent_run_id = run.agent_run_id;
  work.node.status = blocker === "unfinished" ? "running" : "completed";
  persistFixtureDag(dag);
  child.status = "completed";
  child.hidden = true;
  child.metadata = { ...child.metadata, subagent: true, agent_task_id: work.task.task_id, agent_dag_id: dag.dag_id,
    parent_session_id: parent.session_id, parent_agent_run_id: blocker === "wrong_run" ? "foreign-run" : run.agent_run_id };
  saveSession(child);
  const user = createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: "Collect evidence" } });
  const contract = { status: blocker === "failed_contract" ? "incomplete" : "satisfied", reason: "Evidence collected.",
    successful_action_ids: [], failed_action_ids: blocker === "failed_contract" ? ["failed-action"] : [] };
  const assistant = createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
    content: { text: "Evidence collected.", completion_contract: contract, finish_reason: "stop" } });
  saveAgentResult({ task_id: work.task.task_id, agent_run_id: run.agent_run_id, status: "completed", summary: "Evidence collected.",
    output: { facts: ["Done"] }, artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null });
  const checkpoint = transitionTaskCheckpoint(beginTaskCheckpoint({ session: child, sourceUserMessageId: user.message_id }), {
    status: "resumable", reason: "tool_round_limit", sourceAssistantMessageId: assistant.message_id,
    providerEvidence: { finish_reason: "stop", tool_round_limit_reached: true, action_ids: [], completion_contract: contract } as never,
    nextAction: "Continue unfinished operations." });
  if (blocker === "gate") createAgentDagGate({ dag, node: work.node, task: work.task,
    config: { gate_type: "approval", category: "workspace_authorization", prompt: "Authorize", input_schema: {}, auto_resume: false } });
  if (blocker === "new_user") createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: "Do more work" } });
  const server = await startTestServer({ conversation: { fetchImpl: async () => {
    throw new Error("Opening a completed child must not call the Provider.");
  } } });
  try {
    await getJson(`${server.baseUrl}/api/sessions/${child.session_id}`);
  } finally {
    await server.close();
  }
  const recovered = getLatestTaskCheckpoint(child.session_id)!;
  assert.equal(recovered.status, blocker ? "resumable" : "completed");
  assert.equal(recovered.checkpoint_id, checkpoint.checkpoint_id);
  assert.equal(recovered.provider_state?.tool_round_limit_reached, true);
  assert.equal(listSessionMessages(child.session_id).length, blocker === "new_user" ? 3 : 2);
  if (!blocker) {
    assert.equal(recovered.next_action, null);
    assert.equal(recovered.auto_resume_eligible, false);
    await app.locals.recoverConversationCheckpoints();
    assert.equal(getLatestTaskCheckpoint(child.session_id)?.version, recovered.version);
  }
});
}

test("qualified final publishes once without another Provider call and recovers the parent projection", async () => {
  const { app, session, dag } = fixture();
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  transitionTaskCheckpoint(beginTaskCheckpoint({ session, sourceUserMessageId: dag.source_message_id! }), { status: "waiting_human", reason: "waiting_input" });
  const published = await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id);
  assert.equal(published.content.text, "The final accepted report.");
  assert.equal(published.content.aggregation_mode, "final_result");
  const reducer = listWorkflowAgentRuns("default", dag.dag_id).find((run) => run.metadata.orchestration_phase === "reduce");
  assert.equal(reducer?.metadata.provider_invocation, false);
  assert.equal(reducer?.metadata.budgeted, false);
  assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.agent_runs, 0);
  assert.equal(getSession(session.session_id)?.status, "completed");
  assert.equal(getSession(session.session_id)?.mission_spec_contract?.status, "completed");
  assert.equal((getSession(session.session_id)?.metadata.workspace_state as Record<string, unknown>)?.stage, "deliver");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.provider_state?.completion_contract.status, "satisfied");
  const restored = getSession(session.session_id)!;
  delete restored.metadata.latest_aggregated_agent_dag_id;
  delete restored.metadata.latest_agent_dag_aggregation_state_revision;
  delete restored.metadata.agent_dag_delivery;
  saveSession(restored);
  const restarted = createApp({ conversation: { fetchImpl: async () => { throw new Error("Recovery must use the stored result."); } } });
  restarted.locals.superviseAgentDags();
  await restarted.locals.waitForAgentDagSupervisorIdle();
  assert.equal(getSession(session.session_id)?.metadata.latest_aggregated_agent_dag_id, dag.dag_id);
  assert.equal((await restarted.locals.synthesizeAgentDagOutcome("default", dag.dag_id)).message_id, published.message_id);
  assert.equal(listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary).length, 1);
  assert.equal(pendingAgentDagCoordinationEvents(session.session_id, dag.dag_id).length, 0);
  assert.equal(listConversationEvents({ workspaceId: "default", sessionId: session.session_id }).filter((event) =>
    event.type === "conversation.workspace_updated" && event.payload.message_id === published.message_id).length, 1);
});

for (const wrapped of [false, true]) {
test(`structured final delivery publishes readable Markdown once while retaining the verified machine result: wrapped=${wrapped}`, async () => {
  const { app, session, dag } = fixture();
  result(dag, 0);
  const structured = { comparison: { comparison_table: [{ 指标: "常住人口", 广州: "1882.70万人" }],
    conclusions: ["年份不同"], data_caveats: ["不能作为同年数据比较"] } };
  const original = saveAgentResult({ task_id: dag.nodes[1]!.task_id, agent_run_id: "structured-final-run",
    status: "completed", summary: wrapped
      ? `已读取全部上游报告。\n\n\`\`\`json\n${JSON.stringify(structured)}\n\`\`\`\n\n供主 Agent 复核：agent_result_internal。`
      : JSON.stringify(structured), output: structured, typed_output: structured,
    artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null });
  finish(dag);
  const published = await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id);
  assert.equal(published.content.text, agentDagFinalDeliveryText(original));
  assert.match(published.content.text, /\| 指标 \| 广州 \|/u);
  assert.match(published.content.text, /不能作为同年数据比较/u);
  assert.doesNotMatch(published.content.text, /```json|agent_result_internal/u);
  assert.equal(published.content.final_result_id, original.result_id);
  assert.equal(published.content.completion_contract.status, "satisfied");
  const restored = listAgentResults(dag.nodes[1]!.task_id).at(-1)!;
  assert.equal(restored.summary, original.summary);
  assert.deepEqual(restored.typed_output, structured);
  assert.equal((await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id)).message_id, published.message_id);
  assert.equal(listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary).length, 1);
  const reducer = listWorkflowAgentRuns("default", dag.dag_id).find((run) => run.metadata.orchestration_phase === "reduce");
  assert.equal(reducer?.metadata.provider_invocation, false);
  assert.equal(reducer?.metadata.budgeted, false);
});
}

test("final delivery waits for a task-owned DAG in another child Session and resumes without another summary", async () => {
  const { app, session, dag } = fixture();
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  const childSession = createSession({ title: "Owned child", created_by: session.created_by,
    provider_connection_id: dag.orchestrator_binding.provider_connection_id, model: dag.orchestrator_binding.model,
    defer_conversation_reply: true });
  const child = createAgentDag({ workspaceId: dag.workspace_id, sessionId: childSession.session_id,
    parentDagId: dag.dag_id, idempotencyKey: "owned-child", title: "Owned child", objective: "Finish owned work",
    orchestratorBinding: dag.orchestrator_binding, createdBy: session.created_by, policy: { require_reviewer: false } });
  addAgentDagTask({ dag: child, name: "Child work", objective: "Finish child evidence",
    binding: dag.orchestrator_binding, idempotencyKey: "child-work" });
  persistFixtureDag(child);
  assert.ok(agentDagCompletionBarrier(dag).some((issue) => issue.source_id === child.dag_id));
  assert.ok(auditAllPersistedWorkflowLifecycles().find((audit) => audit.workflow_run_id === dag.dag_id)
    ?.issues.some((issue) => issue.source_id === child.dag_id));
  assert.ok(auditPersistedWorkflowLifecycle(dag, { allChangeSets: [{
    schema_version: 1, change_set_id: "child-apply", session_id: childSession.session_id,
    run_id: "child-run", node_run_id: child.nodes[0]!.node_id, job_id: "child-job",
    source_root: "C:/fixture-source", sandbox_root: "C:/fixture-sandbox", status: "pending", changes: [],
    blocked_reason: null, created_at: new Date().toISOString(), resolved_at: null, resolved_by: null, resolution_comment: null,
    apply_idempotency: { idempotency_key: "child-apply", request_digest: "fixture", status: "in_progress",
      terminal_response: null, updated_at: new Date().toISOString() },
  }] }).issues.some((issue) => issue.code === "terminal_workspace_apply_in_progress"));
  assert.equal(agentDagAggregationProjection(dag.workspace_id, dag).error_code, "agent_dag_completion_pending");
  assert.equal(await app.locals.synthesizeAgentDagOutcome(dag.workspace_id, dag.dag_id), null);
  assert.equal(listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary).length, 0);
  finish(child, "cancelled");
  assert.equal(agentDagCompletionBarrier(dag).length, 0);
  const delivered = await app.locals.synthesizeAgentDagOutcome(dag.workspace_id, dag.dag_id);
  assert.equal(delivered.content.aggregation_mode, "final_result");
  assert.equal(getSession(session.session_id)?.status, "completed");
});

test("completed node results cannot publish while an owned execution attempt is still active", async () => {
  const { app, session, dag, work } = fixture();
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  const run = createAgentRun({ workspaceId: dag.workspace_id, kind: "workflow_node", bindingSnapshot: dag.orchestrator_binding,
    sessionId: session.session_id, workflowRunId: dag.dag_id, nodeRunId: work.node.node_id });
  assert.equal(await app.locals.synthesizeAgentDagOutcome(dag.workspace_id, dag.dag_id), null);
  assert.equal(agentDagAggregationProjection(dag.workspace_id, dag).status, "running");
  run.status = "completed";
  run.finished_at = new Date().toISOString();
  saveAgentRun(run);
  assert.ok(await app.locals.synthesizeAgentDagOutcome(dag.workspace_id, dag.dag_id));
});

test("terminal recovery cancels only an older fenced attempt with a completed replacement", async () => {
  for (const olderGeneration of [1, 2]) {
    const { app, dag, work } = fixture();
    const stale = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: dag.orchestrator_binding,
      workflowRunId: dag.dag_id, nodeRunId: work.node.node_id, metadata: { execution_generation: olderGeneration } });
    stale.status = "running";
    saveAgentRun(stale);
    const winner = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: dag.orchestrator_binding,
      workflowRunId: dag.dag_id, nodeRunId: work.node.node_id, metadata: { execution_generation: 2 } });
    winner.status = "completed";
    winner.finished_at = new Date().toISOString();
    saveAgentRun(winner);
    const completed = saveAgentResult({ task_id: work.task.task_id, agent_run_id: winner.agent_run_id, status: "completed",
      summary: "Completed replacement", output: {}, artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null });
    work.node.metadata = { ...work.node.metadata, execution_generation: 2, completed_result_id: completed.result_id };
    result(dag, 1);
    finish(dag);
    // Production DAGs have already persisted a nonzero execution fence.
    const previousLease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id })!;
    saveAgentDag(dag, { fence: previousLease });
    releaseAgentDagLease(previousLease);
    assert.equal(agentDagCompletionBarrier(dag).length, 1);
    assert.equal(supersededActiveAgentRuns(dag).length, olderGeneration === 1 ? 1 : 0);
    repairAgentDagTerminalEvent({ workspaceId: "default", dagId: dag.dag_id });
    const repaired = listWorkflowAgentRuns("default", dag.dag_id).find(run => run.agent_run_id === stale.agent_run_id)!;
    assert.equal(repaired.status, olderGeneration === 1 ? "cancelled" : "running");
    if (olderGeneration === 1) {
      assert.equal(repaired.error_code, "agent_attempt_superseded");
      assert.equal(agentDagCompletionBarrier(dag).length, 0);
      assert.equal(getAgentDag("default", dag.dag_id)!.lease_fencing_token, getAgentDagFencingToken("default", dag.dag_id));
      assert.ok(await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id));
    } else assert.equal(await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id), null);
  }
});

test("a legacy paused attempt does not block delivery after its node has completed", async () => {
  const { app, dag, work } = fixture();
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  const paused = createAgentRun({ workspaceId: dag.workspace_id, kind: "workflow_node", bindingSnapshot: dag.orchestrator_binding,
    sessionId: dag.session_id, workflowRunId: dag.dag_id, nodeRunId: work.node.node_id,
    metadata: { interruption: { kind: "manual_pause" } } });
  paused.status = "waiting_human";
  paused.error_code = "agent_dag_paused";
  paused.finished_at = null;
  saveAgentRun(paused);
  assert.equal(agentDagCompletionBarrier(dag).length, 0);
  assert.ok(await app.locals.synthesizeAgentDagOutcome(dag.workspace_id, dag.dag_id));
});

test("delivery observers see the completed checkpoint and consumed coordination events", async () => {
  const { session, dag, work } = fixture();
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  transitionTaskCheckpoint(beginTaskCheckpoint({ session, sourceUserMessageId: dag.source_message_id! }), {
    status: "waiting_human", reason: "waiting_input" });
  recordAgentDagCoordinationEvent({ workspaceId: dag.workspace_id, sessionId: session.session_id, dagId: dag.dag_id,
    nodeId: work.node.node_id, taskId: work.task.task_id, agentRunId: null, status: "completed", summary: "Done" });
  const message = saveSessionMessage({ message_id: "barrier-delivery", session_id: session.session_id, role: "orchestrator",
    kind: "text", created_at: new Date().toISOString(), linked_run_id: null, linked_node_run_id: null,
    content: { text: "Done", completion_contract: { status: "satisfied" } } });
  let published = false;
  createAgentDagDelivery({ publishDurableSessionMessage: () => {
    assert.equal(getSession(session.session_id)?.status, "completed");
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
    assert.equal(pendingAgentDagCoordinationEvents(session.session_id, dag.dag_id).length, 0);
    published = true;
  }, invalidateSessionWorkspace: () => {}, syncSessionWorkingState: () => {},
  reconcileAgentDagCoordination: async () => {}, publishAgentDagOutcome: async () => null,
  }).projectAgentDagDelivery(dag, message, "");
  assert.equal(published, true);
});

for (const ownsProposal of [true, false]) test(`a resumed planning checkpoint closes only for its own confirmed proposal (owns=${ownsProposal})`, () => {
  const { session, dag } = fixture();
  const original = transitionTaskCheckpoint(beginTaskCheckpoint({ session, sourceUserMessageId: dag.source_message_id! }), {
    status: "resumable", reason: "waiting_input" });
  const guidance = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text",
    content: { text: "Revise the existing plan and wait for approval." } });
  const resumed = beginTaskCheckpoint({ session, sourceUserMessageId: guidance.message_id, resumeFrom: original });
  assert.equal(resumed.source_user_message_id, original.source_user_message_id);
  dag.source_message_id = guidance.message_id;
  const proposal = createDagProposal({ missionId: session.session_id, sessionId: session.session_id,
    orchestratorAgentId: "closure-main", sourceMessageId: guidance.message_id, sourceRevision: null, sourceOption: null,
    title: dag.title, summary: dag.objective, missionSpecContract: null,
    plannerContext: { provider_id: null, model: null, orchestrator_agent_id: "closure-main",
      system_prompt_summary: null, fallback_used: false, fallback_reason: null }, dagDraft: {}, routeCompare: null });
  saveDagProposal({ ...proposal, status: "confirmed", compiled_agent_dag_id: dag.dag_id });
  session.confirmed_proposal_id = proposal.proposal_id;
  saveSession(session);
  const receipt = completeConversationAction({ action: createConversationAction({ workspaceId: dag.workspace_id,
    sessionId: session.session_id, toolCallId: "revised-plan", toolName: "dag_propose", arguments: {}, riskLevel: "T0" }),
    result: { ok: true, proposal: { proposal_id: ownsProposal ? proposal.proposal_id : "different-proposal" } } });
  transitionTaskCheckpoint(resumed, { status: "waiting_human", reason: "waiting_approval", providerEvidence: {
    finish_reason: "stop", action_ids: [receipt.action_id], completion_contract: { status: "satisfied", reason: "Plan saved",
      successful_action_ids: [receipt.action_id], failed_action_ids: [] },
  } as never });
  result(dag, 0); result(dag, 1); finish(dag);
  const message = saveSessionMessage({ message_id: "resumed-plan-delivery", session_id: session.session_id, role: "orchestrator",
    kind: "text", created_at: new Date().toISOString(), linked_run_id: null, linked_node_run_id: null,
    content: { text: "Done", completion_contract: { status: "satisfied" } } });
  let published = false;
  createAgentDagDelivery({ publishDurableSessionMessage: () => { published = true; },
    invalidateSessionWorkspace: () => {}, syncSessionWorkingState: () => {},
    reconcileAgentDagCoordination: async () => {}, publishAgentDagOutcome: async () => null,
  }).projectAgentDagDelivery(dag, message, "");
  assert.equal(getSession(session.session_id)?.status, ownsProposal ? "completed" : "running");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, ownsProposal ? "completed" : "waiting_human");
  assert.equal(published, ownsProposal);
});

test("Desktop compact lists settle a delivered legacy contract without hiding a real pending Gate", async () => {
  const { app, session, dag, work } = fixture();
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id);
  const delivered = getSession(session.session_id)!;
  assert.ok(delivered.mission_spec_contract);
  delivered.mission_spec_contract = { ...delivered.mission_spec_contract, status: "waiting_human" };
  saveSession(delivered);
  const previousDesktopRuntime = process.env.MY_MATE_DESKTOP_RUNTIME;
  process.env.MY_MATE_DESKTOP_RUNTIME = "1";
  const server = await startTestServer({ conversation: { fetchImpl: async () => {
    throw new Error("Listing completed work must not call the Provider.");
  } } });
  try {
    const compact = await getJson(`${server.baseUrl}/api/sessions?projection=compact`);
    const compactSession = compact.body.items.find((item: { session_id: string }) => item.session_id === session.session_id);
    assert.equal(compactSession.status, "completed");
    assert.equal(compactSession.mission_spec_contract.status, "completed");
    const missions = await getJson(`${server.baseUrl}/api/missions`);
    const mission = missions.body.items.find((item: { session_id: string }) => item.session_id === session.session_id);
    assert.equal(mission.status, "completed");
    assert.equal(mission.mission_view.statusLabel, "Completed");
    assert.equal(listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary).length, 1);

    createAgentDagGate({ dag, node: work.node, task: work.task,
      config: { gate_type: "approval", category: "workspace_authorization", prompt: "Authorize", input_schema: {}, auto_resume: false } });
    const gated = await getJson(`${server.baseUrl}/api/missions`);
    assert.equal(gated.body.items.find((item: { session_id: string }) => item.session_id === session.session_id).status, "waiting_human");
  } finally {
    await server.close();
    if (previousDesktopRuntime === undefined) delete process.env.MY_MATE_DESKTOP_RUNTIME;
    else process.env.MY_MATE_DESKTOP_RUNTIME = previousDesktopRuntime;
  }
});

test("DAG budgets count checkpoint tool rounds, not parallel actions or recovered runs", () => {
  const { dag, work } = fixture();
  const child = createSession({ title: "Parallel tools", defer_conversation_reply: true });
  const checkpoint = beginTaskCheckpoint({ session: child, sourceUserMessageId: "tools-user" });
  transitionTaskCheckpoint(checkpoint, { status: "completed", reason: "turn_completed", longTaskRuntime:
    buildLongTaskRuntimeState(child, checkpoint, { messageId: "tools-receipt", evidence: {
      usage: { input_tokens: 100, input_tokens_reported: 100, output_tokens: 20 }, tool_rounds: 1 } as never }) });
  for (let index = 0; index < 4; index += 1) {
    completeConversationAction({ action: createConversationAction({ workspaceId: dag.workspace_id,
      sessionId: child.session_id, toolCallId: `parallel-${index}`, toolName: "workspace_list", arguments: {}, riskLevel: "T0" }),
      result: { ok: true } });
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const run = createAgentRun({ workspaceId: dag.workspace_id, kind: "workflow_node", bindingSnapshot: dag.orchestrator_binding,
      sessionId: child.session_id, workflowRunId: dag.dag_id, nodeRunId: work.node.node_id });
    run.status = "completed";
    run.finished_at = new Date().toISOString();
    saveAgentRun(run);
  }
  reconcileAgentDagUsage(dag);
  assert.equal(dag.budget_usage.agent_runs, 2);
  assert.equal(dag.budget_usage.tool_rounds, 1);
  assert.equal(dag.budget_usage.tokens, 120);
  reconcileAgentDagUsage(dag);
  assert.equal(dag.budget_usage.tool_rounds, 1);
  assert.equal(dag.budget_usage.tokens, 120);
});

test("provider fallback preserves reported zero rounds and uses actions only when the count is absent", () => {
  const { dag, work } = fixture();
  for (const rounds of [0, 1, undefined]) {
    const child = createSession({ title: "Fallback tool receipt", defer_conversation_reply: true });
    for (let index = 0; index < 3; index += 1) {
      completeConversationAction({ action: createConversationAction({ workspaceId: dag.workspace_id,
        sessionId: child.session_id, toolCallId: `fallback-${index}`, toolName: "workspace_list", arguments: {}, riskLevel: "T0" }),
        result: { ok: true } });
    }
    const run = createAgentRun({ workspaceId: dag.workspace_id, kind: "workflow_node", bindingSnapshot: dag.orchestrator_binding,
      sessionId: child.session_id, workflowRunId: dag.dag_id, nodeRunId: work.node.node_id });
    run.status = "completed";
    run.finished_at = new Date().toISOString();
    run.metadata.usage_summary = { total_tokens: 10, ...(rounds === undefined ? {} : { tool_rounds: rounds }) };
    saveAgentRun(run);
  }
  reconcileAgentDagUsage(dag);
  assert.equal(dag.budget_usage.tool_rounds, 4);
  assert.equal(dag.budget_usage.tokens, 30);
});

test("mixed usage and cache receipts survive a checkpoint without charging replay twice", () => {
  const { session } = fixture();
  const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: "usage-user" });
  const providerTurn = { messageId: "receipt", evidence: { usage: { input_tokens: 100, input_tokens_reported: 100,
    input_tokens_estimated: 30, output_tokens: 20, cache_read_tokens: 40, cache_write_tokens: 0, reasoning_tokens: 5 } } as never };
  const usage = buildLongTaskRuntimeState(session, checkpoint, providerTurn);
  assert.equal(usage.cumulative_total_tokens, 150);
  assert.equal(usage.input_token_accounting, "mixed");
  assert.equal(usage.cumulative_cache_read_tokens, 40);
  checkpoint.long_task_runtime = usage;
  assert.equal(buildLongTaskRuntimeState(session, checkpoint, providerTurn).cumulative_total_tokens, 150);
  const unknown = buildLongTaskRuntimeState(session, checkpoint, { messageId: "unknown-cache", evidence: {
    usage: { input_tokens: 10, input_tokens_reported: 10, output_tokens: 5 } } as never });
  assert.equal(unknown.cumulative_cache_read_tokens, null);
});

test("final synthesis records reported usage without a relational reservation and feeds cost history once", async () => {
  let calls = 0;
  const { app, session, dag, final } = fixture({ conversation: { fetchImpl: streamingProviderFetch(async () => {
    calls += 1;
    return Response.json({ model: "closure-model", usage: { prompt_tokens: 321, completion_tokens: 45,
      prompt_tokens_details: { cached_tokens: 120 }, completion_tokens_details: { reasoning_tokens: 12 } },
      choices: [{ message: { role: "assistant", content: "Both evidence branches are complete. The combined conclusion is ready." }, finish_reason: "stop" }] });
  }) } });
  const parentCheckpoint = beginTaskCheckpoint({ session, sourceUserMessageId: "parent-planning-usage" });
  transitionTaskCheckpoint(parentCheckpoint, { status: "completed", reason: "turn_completed", longTaskRuntime:
    buildLongTaskRuntimeState(session, parentCheckpoint, { messageId: "parent-planning-receipt", evidence: {
      usage: { input_tokens: 8_000, input_tokens_reported: 8_000, output_tokens: 2_000 }, tool_rounds: 5 } as never }) });
  final.node.metadata = {};
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  const published = await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id);
  assert.ok(published);
  const saved = getAgentDag("default", dag.dag_id)!;
  assert.equal(saved.budget_usage.aggregation_tokens, 366);
  assert.equal(saved.budget_usage.tokens, 366);
  const runs = listWorkflowAgentRuns("default", dag.dag_id);
  const reducer = runs.find((run) => run.metadata.orchestration_phase === "reduce")!;
  assert.equal(getSession(session.session_id)!.metadata.latest_agent_dag_aggregation_run_id, reducer.agent_run_id);
  assert.notEqual(getSession(session.session_id)!.metadata.orchestration_reduce, true);
  const receipt = runs.find((run) => run.metadata.provider_invocation === true)!.metadata.usage_summary as Record<string, unknown>;
  assert.equal(receipt.source, "dag_aggregation");
  assert.equal(receipt.total_tokens, 366);
  assert.equal(receipt.reported_input_tokens, 321);
  assert.equal(receipt.estimated_input_tokens, 0);
  assert.equal(receipt.cache_read_tokens, 120);
  assert.equal(receipt.reasoning_tokens, 12);
  assert.equal(receipt.cache_write_tokens, null);
  const samples = historicalExecutionUsageSamples(runs, dag);
  assert.equal(samples.length, 1);
  assert.equal(samples[0]?.phase, "reduce");
  assert.equal(samples[0]?.input_tokens, 321);
  reconcileAgentDagUsage(saved);
  assert.equal(saved.budget_usage.tokens, 366);
  assert.equal((await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id)).message_id, published.message_id);
  assert.equal(calls, 1);
});

test("DAG revision drift after synthesis closes the attempt and preserves reported usage for retry", async () => {
  let calls = 0;
  let fixtureDag: AgentDagRecord;
  const { app, session, dag, final } = fixture({ conversation: { fetchImpl: streamingProviderFetch(async () => {
    calls += 1;
    if (calls === 1) {
      const changed = getAgentDag("default", fixtureDag.dag_id)!;
      changed.state_revision += 1;
      saveAgentDag(changed);
    }
    return Response.json({ model: "closure-model", usage: { prompt_tokens: 321, completion_tokens: 45 },
      choices: [{ message: { role: "assistant", content: "Both evidence branches are complete. The combined conclusion is ready." }, finish_reason: "stop" }] });
  }) } });
  fixtureDag = dag;
  final.node.metadata = {};
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  assert.equal(await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id), null);
  const failed = listWorkflowAgentRuns("default", dag.dag_id).find((run) => run.metadata.orchestration_phase === "reduce")!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.error_code, "agent_dag_aggregation_stale");
  assert.ok(failed.finished_at);
  assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.aggregation_tokens, 366);
  assert.equal(listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary).length, 0);
  assert.ok(await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id));
  assert.equal(calls, 2);
  assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.aggregation_tokens, 732);
  assert.ok(listWorkflowAgentRuns("default", dag.dag_id).filter((run) => run.metadata.orchestration_phase === "reduce")
    .every((run) => !!run.finished_at));
});

for (const failure of ["incomplete", "factual_conflict"] as const) test(`failed synthesis settles reported usage and retries without duplicate receipts (${failure})`, async () => {
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  let calls = 0;
  let fixtureDag: AgentDagRecord;
  try {
    const { app, session, dag, final } = fixture({ conversation: { fetchImpl: streamingProviderFetch(async () => {
      calls += 1;
      const reservations = withWorkflowRuntimeRelationalPrimary((database) => database.prepare(
        "SELECT status,actual_tokens FROM relational_agent_dag_budget_reservations WHERE dag_id=? ORDER BY created_at"
      ).all(fixtureDag.dag_id)) as Array<{ status: string; actual_tokens: number | null }>;
      assert.equal(reservations.length, calls);
      assert.equal(reservations.at(-1)?.status, "reserved");
      assert.equal(reservations.at(-1)?.actual_tokens, null);
      if (calls > 1) assert.equal(reservations[0]?.status, "committed");
      return Response.json({ model: "closure-model", usage: {
        prompt_tokens: calls === 1 ? 321 : 100, completion_tokens: calls === 1 ? 45 : 20,
        prompt_tokens_details: { cached_tokens: 120 }, completion_tokens_details: { reasoning_tokens: 12 },
      }, choices: [{ message: { role: "assistant", content: calls === 1 && failure === "factual_conflict"
        ? "The evidence is complete, but no independent reviewer was recorded."
        : "Both evidence branches are complete and the Reviewer accepted the result." },
      finish_reason: calls === 1 && failure === "incomplete" ? "content_filter" : "stop" }] });
    }) } }, true);
    fixtureDag = dag;
    final.node.metadata = { review_verdict: "accepted" };
    final.node.role = "reviewer";
    result(dag, 0);
    result(dag, 1);
    finish(dag);
    const cutover = runRelationalCutover({
      databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir: process.env.MY_MATE_DATA_DIR!,
      domains: ["workflow-runtime"], targetPhase: "relational_primary", updatedBy: "failed-synthesis-test",
      runtimeCapabilities: { "workflow-runtime": { reader: true, writer: true,
        isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }),
        evidence: "Failed synthesis receipts commit once before retry.",
      } },
    });
    assert.equal(cutover.domains[0]?.phase, "relational_primary");
    assert.equal(await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id), null);
    assert.equal(calls, 1);
    const failed = listWorkflowAgentRuns("default", dag.dag_id).find((run) => run.metadata.orchestration_phase === "reduce")!;
    assert.equal(failed.status, "failed");
    assert.equal(failed.error_code, `agent_dag_aggregation_${failure}`);
    assert.ok(failed.finished_at);
    assert.equal(failed.metadata.budget_reservation_pending_reconciliation, undefined);
    const receipt = failed.metadata.usage_summary as Record<string, unknown>;
    assert.equal(receipt.input_tokens, 321);
    assert.equal(receipt.output_tokens, 45);
    assert.equal(receipt.total_tokens, 366);
    assert.equal(receipt.cache_read_tokens, 120);
    assert.equal(receipt.reasoning_tokens, 12);
    const reservation = withWorkflowRuntimeRelationalPrimary((database) => database.prepare(
      "SELECT status,actual_tokens,committed_at FROM relational_agent_dag_budget_reservations WHERE reservation_id=?"
    ).get(String(failed.metadata.budget_reservation_id))) as { status: string; actual_tokens: number; committed_at: string | null };
    assert.equal(reservation.status, "committed");
    assert.equal(reservation.actual_tokens, 366);
    assert.ok(reservation.committed_at);
    assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.aggregation_tokens, 366);
    assert.equal(listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary).length, 0);
    assert.equal(agentDagAggregationProjection("default", getAgentDag("default", dag.dag_id)!).can_retry, true);
    const published = await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id);
    assert.ok(published);
    assert.equal(calls, 2);
    assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.aggregation_tokens, 486);
    const runs = listWorkflowAgentRuns("default", dag.dag_id).filter((run) => run.metadata.orchestration_phase === "reduce");
    assert.equal(runs.length, 2);
    assert.ok(runs.every((run) => !!run.finished_at));
    assert.equal(runs.filter((run) => run.status === "failed").length, 1);
    assert.equal(runs.filter((run) => run.status === "completed").length, 1);
    const settled = withWorkflowRuntimeRelationalPrimary((database) => database.prepare(
      "SELECT status,actual_tokens FROM relational_agent_dag_budget_reservations WHERE dag_id=? ORDER BY created_at"
    ).all(dag.dag_id)) as Array<{ status: string; actual_tokens: number }>;
    assert.deepEqual(settled.map((row) => ({ ...row })), [
      { status: "committed", actual_tokens: 366 }, { status: "committed", actual_tokens: 120 },
    ]);
    assert.equal((await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id)).message_id, published.message_id);
    assert.equal(calls, 2);
    assert.equal(listWorkflowAgentRuns("default", dag.dag_id).filter((run) => run.metadata.orchestration_phase === "reduce").length, 2);
    assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.aggregation_tokens, 486);
    assert.equal(listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary).length, 1);
  } finally {
    setJsonStorageBackend(createJsonStorageBackend("file-json"));
    process.env.MY_MATE_STORAGE_BACKEND = "file-json";
    if (previousSqlitePath === undefined) delete process.env.MY_MATE_SQLITE_PATH;
    else process.env.MY_MATE_SQLITE_PATH = previousSqlitePath;
  }
});

test("a final result must cover every work branch and requires verified completed results", () => {
  const { dag, work, final } = fixture();
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  assert.ok(qualifiedAgentDagFinalResult(dag, resultsFor(dag)));
  final.node.depends_on = [];
  assert.equal(qualifiedAgentDagFinalResult(dag, resultsFor(dag)), null);
  final.node.depends_on = [work.node.node_id];
  const latest = resultsFor(dag);
  latest.get(final.task.task_id)!.verification.status = "unverified";
  assert.equal(qualifiedAgentDagFinalResult(dag, latest), null);
});

test("a terminal synthesis delivers its existing reply without a final marker or another planning turn", async () => {
  const { app, session, dag, final } = fixture();
  final.node.metadata = { execution_purpose: "synthesis", requires_upstream_evidence: true };
  const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text",
    content: { text: "先提交提案等我确认，本轮不执行。" } });
  dag.source_message_id = source.message_id;
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  const delivered = await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id);
  assert.equal(delivered.content.aggregation_mode, "final_result");
  assert.equal(delivered.content.final_node_id, final.node.node_id);
  assert.equal(delivered.content.final_result_id, listAgentResults(final.task.task_id).at(-1)!.result_id);
  assert.doesNotMatch(delivered.content.text, /待审批|确认执行/u);
  assert.equal(listWorkflowAgentRuns("default", dag.dag_id).find(run => run.metadata.orchestration_phase === "reduce")?.metadata.provider_invocation, false);
  assert.equal(getSession(session.session_id)?.status, "completed");
  final.node.metadata.final_aggregate = false;
  assert.equal(qualifiedAgentDagFinalResult(dag, resultsFor(dag)), null);
  final.node.metadata = { execution_purpose: "synthesis" };
  final.node.depends_on = [];
  assert.equal(qualifiedAgentDagFinalResult(dag, resultsFor(dag)), null);
});

test("explicit partial delivery closes readonly work but cannot pass Apply or hide another failure", async () => {
  const { app, session, dag, work } = fixture();
  result(dag, 0, "partial", true, { evidence: { partial_acceptance: {
    reason: "approved_optional_workspace_inputs", missing_workspace_inputs: [{ path: "incoming/extra.csv", action_id: "missing-read" }],
  } } });
  const final = "The recorded branch contains 17 items. The combined total is unavailable.";
  result(dag, 1, "completed", true, { summary: final });
  work.node.metadata.completion_partial_accepted = true;
  finish(dag);
  const assessment = agentDagDeliveryAssessment(dag, resultsFor(dag));
  assert.equal(assessment.status, "partial");
  assert.equal(assessment.apply_allowed, false);
  const published = await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id);
  assert.equal(published.content.aggregation_mode, "partial_delivery");
  assert.match(published.content.text, /Known gaps/);
  assert.ok(published.content.text.startsWith(final));
  assert.match(published.content.text, /Partial delivery[^\n]+incoming\/extra\.csv/u);
  assert.doesNotMatch(published.content.text, /(?:combined total is|combined total:)\s*17/iu);
  assert.equal(published.content.final_result_id, listAgentResults(dag.nodes[1]!.task_id).at(-1)!.result_id);
  assert.doesNotMatch(published.content.text, /Work \(partial\):/u);
  assert.equal(getSession(session.session_id)?.status, "completed");
  assert.equal(getSession(session.session_id)?.metadata.latest_agent_dag_acceptance_status, "partial");
  const latest = resultsFor(dag);
  latest.get(dag.nodes[1]!.task_id)!.status = "failed";
  assert.equal(agentDagDeliveryAssessment(dag, latest).status, "incomplete");
});

for (const partial of [false, true]) test(`Main consumes child tool results in its original conversation and streams one natural answer: partial=${partial}`, async () => {
  let calls = 0;
  let providerMessages: Array<Record<string, unknown>> = [];
  const { app, session, dag, work, final } = fixture({ conversation: { fetchImpl: streamingProviderFetch(async (_url, init) => {
    calls += 1;
    providerMessages = JSON.parse(String(init?.body)).messages;
    return Response.json({ model: "closure-model", usage: { prompt_tokens: 160, completion_tokens: 30 },
      choices: [{ message: { role: "assistant", content: "# Combined findings\nUseful conclusions. The first source has known limitations." }, finish_reason: "stop" }] });
  }) } });
  final.node.metadata = {};
  const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Compare the findings and remember USER_FORMAT_PREFERENCE." } });
  dag.source_message_id = source.message_id;
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "UNRELATED_LATER_QUESTION" } });
  const workerReply = saveAgentResult({ task_id: work.task.task_id, agent_run_id: "worker-raw-result", status: partial ? "partial" : "completed",
    summary: 'Internal worker preamble.\n{"findings":"WORKER_JSON_REFERENCE","caveats":"SOURCE_GAP"}', output: {}, artifact_refs: [],
    verification: { status: partial ? "unverified" : "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null });
  if (partial) work.node.metadata.completion_partial_accepted = true;
  result(dag, 1);
  finish(dag);
  const userMessagesBefore = listSessionMessages(session.session_id).filter(message => message.role === "user");
  const published = await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id);
  assert.ok(published);
  assert.equal(calls, 1);
  assert.equal(published.content.aggregation_mode, "main_agent");
  assert.match(published.content.text, /^# Combined findings/u);
  assert.doesNotMatch(published.content.text, /Internal worker|WORKER_JSON_REFERENCE|\{"findings"/u);
  assert.ok(providerMessages.some(message => message.role === "user" && String(message.content).includes("USER_FORMAT_PREFERENCE")));
  assert.ok(!JSON.stringify(providerMessages).includes("UNRELATED_LATER_QUESTION"));
  assert.ok(providerMessages.some(message => (message.role === "tool" || String(message.content).startsWith("Persisted checkpoint evidence from completed Control Plane actions:")) &&
    String(message.content).includes("WORKER_JSON_REFERENCE")));
  assert.deepEqual(listSessionMessages(session.session_id).filter(message => message.role === "user"), userMessagesBefore);
  const events = listConversationEvents({ workspaceId: "default", sessionId: session.session_id });
  const stream = events.filter(event => event.payload.request_id === events.find(candidate => candidate.type === "conversation.active")?.payload.request_id);
  assert.ok(stream.some(event => event.type === "conversation.delta"));
  assert.equal(stream.filter(event => event.type === "conversation.completed").length, 1);
  assert.equal(listWorkflowAgentRuns("default", dag.dag_id).filter(run => run.metadata.orchestration_phase === "reduce")
    .every(run => run.session_id === session.session_id), true);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.length, 2);
  assert.equal(listAgentResults(work.task.task_id).at(-1)!.result_id, workerReply.result_id);
  assert.equal((published.content.agent_dag_delivery as Record<string, unknown>).apply_allowed, !partial);
  assert.equal(getSession(session.session_id)?.status, "completed");
  assert.equal((await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id)).message_id, published.message_id);
  assert.equal(calls, 1);
});

test("Stop aborts a background Main handoff without waiting for its long lease renewal", async () => {
  const { dag, work } = fixture();
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  const savedResults = listAgentResults(work.task.task_id);
  const delivery = createAgentDagDelivery({ publishDurableSessionMessage: () => {}, invalidateSessionWorkspace: () => {},
    syncSessionWorkingState: () => {}, reconcileAgentDagCoordination: async () => {},
    publishAgentDagOutcome: async (_workspaceId, _dagId, lease, signal) => {
      assert.ok(requestConversationTurnCancellation({ workspaceId: dag.workspace_id, sessionId: dag.session_id,
        requestId: lease.request_id!, reason: "Stop the Main handoff" }));
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Main handoff did not stop promptly")), 2_000);
        signal.addEventListener("abort", () => { clearTimeout(timeout); resolve(); }, { once: true });
      });
      assert.equal(signal.aborted, true);
      return null;
    } });
  assert.equal(await delivery.synthesizeAgentDagOutcome("default", dag.dag_id), null);
  assert.deepEqual(listAgentResults(work.task.task_id), savedResults);
});

test("an interrupted Main Provider call closes the UI stream while preserving completed children", async () => {
  let parentSessionId = "";
  const { app, session, dag, work, final } = fixture({ conversation: { fetchImpl: async (_url, init) => {
    const lease = getConversationTurnLease("default", parentSessionId)!;
    assert.ok(requestConversationTurnCancellation({ workspaceId: "default", sessionId: parentSessionId,
      requestId: lease.request_id!, reason: "Stop Main integration" }));
    const signal = init?.signal;
    assert.ok(signal);
    return await new Promise<Response>((_resolve, reject) => {
      const abort = () => reject(signal.reason || new Error("Aborted"));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  } } });
  parentSessionId = session.session_id;
  final.node.metadata = {};
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  const savedResults = listAgentResults(work.task.task_id);
  assert.equal(await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id), null);
  const events = listConversationEvents({ workspaceId: "default", sessionId: session.session_id });
  assert.equal(events.filter(event => event.type === "conversation.interrupted").length, 1);
  assert.equal(events.filter(event => event.type === "conversation.error" || event.type === "conversation.completed").length, 0);
  assert.deepEqual(listAgentResults(work.task.task_id), savedResults);
  assert.equal(getSession(session.session_id)?.metadata.latest_agent_dag_aggregation_status, "failed");
});

test("a durable Main reply survives publication failure without paying for another synthesis", async () => {
  let calls = 0;
  const { app, session, dag, final } = fixture({ conversation: { fetchImpl: streamingProviderFetch(async () => {
    calls += 1;
    return Response.json({ model: "closure-model", usage: { prompt_tokens: 100, completion_tokens: 20 },
      choices: [{ message: { role: "assistant", content: "Saved Main answer." }, finish_reason: "stop" }] });
  }) } });
  final.node.metadata = {};
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  const backend = getJsonStorageBackend();
  const originalWrite = backend.writeJson.bind(backend);
  let injected = false;
  backend.writeJson = (filePath, data) => {
    if (!injected && filePath.includes("dag-delivery-")) {
      injected = true;
      throw new Error("Injected publication failure");
    }
    originalWrite(filePath, data);
  };
  try {
    assert.equal(await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id), null);
  } finally {
    backend.writeJson = originalWrite;
  }
  assert.equal(injected, true);
  assert.equal(calls, 1);
  const restarted = createApp({ conversation: { fetchImpl: async () => { throw new Error("Recovery must reuse Main's durable reply."); } } });
  const published = await restarted.locals.synthesizeAgentDagOutcome("default", dag.dag_id);
  assert.equal(published.content.text, "Saved Main answer.");
  assert.equal(listSessionMessages(session.session_id).filter(message => message.content.orchestration_summary).length, 1);
  assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.aggregation_tokens, 120);
});

test("completed outcomes wake Main once while the remaining sibling keeps running", async () => {
  let calls = 0;
  const { app, session, dag, work } = fixture({ conversation: { fetchImpl: streamingProviderFetch(async () => {
    calls++;
    return Response.json({ model: "closure-model", usage: { prompt_tokens: 100, completion_tokens: 20 },
      choices: [{ message: { role: "assistant", content: "One branch is ready; the other is still running." }, finish_reason: "stop" }] });
  }) } });
  result(dag, 0);
  dag.nodes[0]!.status = "completed";
  persistFixtureDag(dag);
  await app.locals.reconcileAgentDagCoordination("default", dag.dag_id);
  await app.locals.reconcileAgentDagCoordination("default", dag.dag_id);
  assert.equal(calls, 1);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes[1]?.status, "running");
  assert.equal(pendingAgentDagCoordinationEvents(session.session_id, dag.dag_id).length, 0);
  assert.equal(listSessionMessages(session.session_id).filter(message => message.content.event === "coordinated").length, 1);
});

test("concurrent terminal delivery requests share one model attempt and publication", async () => {
  let calls = 0;
  const { app, dag, final, session } = fixture({ conversation: { fetchImpl: streamingProviderFetch(async () => {
    calls++;
    return Response.json({ model: "closure-model", choices: [{ message: { role: "assistant", content: "The evidence branches are complete." }, finish_reason: "stop" }] });
  }) } });
  final.node.metadata = { final_aggregate: false };
  session.metadata.agent_dag_coordination_recovery = { dag_id: dag.dag_id, reason: "Previous coordination was interrupted" };
  saveSession(session);
  result(dag, 0); result(dag, 1); finish(dag);
  const [first, second] = await Promise.all([app.locals.synthesizeAgentDagOutcome("default", dag.dag_id), app.locals.synthesizeAgentDagOutcome("default", dag.dag_id)]);
  assert.equal(calls, 1);
  assert.ok(first);
  assert.equal(first.message_id, second.message_id);
  assert.equal(getSession(session.session_id)?.metadata.agent_dag_coordination_recovery, undefined);
});

test("authorized turns without a request id capture coordination authority for a legacy session owner", async () => {
  const { app, context, dag } = fixture({ conversation: { fetchImpl: streamingProviderFetch(async () =>
    Response.json({ model: "closure-model", choices: [{ message: { role: "assistant", content: "The task is still being processed." }, finish_reason: "stop" }] })) } });
  const session = createSession({ title: "Legacy owner", created_by: "legacy-user", provider_connection_id: dag.orchestrator_binding.provider_connection_id,
    model: "closure-model", defer_conversation_reply: true });
  await runWithRequestContext(context, () => app.locals.streamConversationTurn({ sessionId: session.session_id,
    content: "Explain asynchronous tasks briefly.", onDelta: () => {} }));
  const saved = getSession(session.session_id)!;
  assert.equal((saved.metadata.agent_dag_coordination_context as typeof context).principal.principal_id, context.principal.principal_id);
});

test("missing coordination authority is visible and pending outcomes survive for a later authorized turn", async () => {
  const { app, session, dag } = fixture();
  delete session.metadata.agent_dag_coordination_context;
  saveSession(session);
  result(dag, 0, "failed");
  dag.nodes[0]!.status = "failed";
  persistFixtureDag(dag);
  await app.locals.reconcileAgentDagCoordination("default", dag.dag_id);
  await app.locals.reconcileAgentDagCoordination("default", dag.dag_id);
  assert.equal((getSession(session.session_id)?.metadata.agent_dag_coordination_recovery as { code: string }).code, "coordination_context_missing");
  assert.equal(pendingAgentDagCoordinationEvents(session.session_id, dag.dag_id).length, 1);
  assert.equal(listConversationEvents({ workspaceId: "default", sessionId: session.session_id }).filter(event => event.type === "agent_dag.coordination.blocked").length, 1);
});

test("outcomes are durable and Main consumes at a node boundary while a sibling is running", async () => {
  let decisions = 0;
  let coordinationPrompt = "";
  const { app, session, dag, work } = fixture({ conversation: { fetchImpl: streamingProviderFetch(async (_url, init) => {
    decisions += 1;
    const request = JSON.parse(String(init?.body || "{}"));
    coordinationPrompt = (request.messages || []).map((message: { content?: unknown }) => String(message.content || "")).join("\n");
    return Response.json({ model: "closure-model", usage: { prompt_tokens: 100, completion_tokens: 20 },
      choices: [{ message: { role: "assistant", content: "Evidence failed; keep the running sibling and report the missing input." }, finish_reason: "stop" }] });
  }) } });
  const failedResult = saveAgentResult({ task_id: work.task.task_id, agent_run_id: `fixture-run-${work.node.node_id}`,
    status: "failed", summary: "界".repeat(100_000), output: { report: "FULL_RESULT_BODY_OMITTED".repeat(20_000) },
    artifact_refs: [], verification: { status: "unverified", reviewer_agent_run_id: null, evidence: { log: "FULL_VERIFICATION_LOG".repeat(20_000) } }, error_code: "fixture_failure" });
  dag.nodes[0]!.status = "failed";
  persistFixtureDag(dag);
  const input = { workspaceId: "default", sessionId: session.session_id, dagId: dag.dag_id, nodeId: work.node.node_id,
    taskId: work.task.task_id, agentRunId: failedResult.agent_run_id, status: "failed", summary: "Evidence needs repair" };
  const first = recordAgentDagCoordinationEvent(input)!;
  assert.equal(recordAgentDagCoordinationEvent(input)?.message_id, first.message_id);
  assert.equal(agentDagCoordinationStable(dag), true);
  await app.locals.reconcileAgentDagCoordination("default", dag.dag_id);
  assert.equal(listConversationInbox("default", session.session_id).length, 0);
  assert.equal(decisions, 1);
  assert.ok(Buffer.byteLength(coordinationPrompt) < 20_000);
  assert.equal(coordinationPrompt.includes("FULL_RESULT_BODY_OMITTED"), false);
  assert.equal(coordinationPrompt.includes("FULL_VERIFICATION_LOG"), false);
  const envelope = listWorkflowAgentRuns("default", dag.dag_id).find((run) => run.metadata.orchestration_phase === "coordinate")!;
  const hiddenPrompt = listSessionMessages(envelope.session_id!)[0]!.content.text as string;
  const projection = JSON.parse(hiddenPrompt.split("\n\n").at(-1)!).facts.nodes[0].result;
  assert.ok(Buffer.byteLength(projection.summary) <= 2048);
  assert.equal(projection.summary_truncated, true);
  assert.match(projection.result_digest, /^[a-f0-9]{64}$/);
  assert.equal(projection.output_omitted, true);
  assert.equal(projection.output, undefined);
  const usage = envelope.metadata.usage_summary as Record<string, unknown>;
  assert.equal(usage.total_tokens, 120);
  assert.equal(envelope.metadata.dag_node_budget_accounting, "separate_coordination_receipt");
  assert.equal(listConversationEvents({ workspaceId: "default", sessionId: session.session_id })
    .filter((event) => event.type === "agent_dag.coordination.usage").length, 1);
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "running");
  const replayed = pendingAgentDagCoordinationEvents(session.session_id, dag.dag_id);
  acknowledgeAgentDagCoordination(replayed, "default", "accepted-decision");
  assert.equal(pendingAgentDagCoordinationEvents(session.session_id, dag.dag_id).length, 0);
  assert.equal(listConversationEvents({ workspaceId: "default", sessionId: session.session_id }).filter((event) =>
    event.type === "agent_dag.coordination.acked").length, 1);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes[1]?.status, "running");
});

test("a coordination decision can read scoped receipts with realistic usage and still finish", async () => {
  let calls = 0;
  let activeDag: AgentDagRecord;
  const { app, session, dag } = fixture({ conversation: { fetchImpl: streamingProviderFetch(async () => {
    calls++;
    const toolCalls = activeDag.nodes.flatMap((node, index) => ["summary", "typed_output"].map(field => ({
      id: `read-${index}-${field}`, type: "function", function: { name: "dag_status", arguments: JSON.stringify({ dag_id: activeDag.dag_id, node_id: node.node_id, result_field: field }) },
    })));
    return Response.json({ model: "closure-model", usage: { prompt_tokens: calls === 1 ? 12_000 : 8_000, completion_tokens: 20 }, choices: [{ message: calls === 1
      ? { role: "assistant", content: null, tool_calls: toolCalls }
      : { role: "assistant", content: "The failed branch needs input; the remaining sibling should keep running." }, finish_reason: calls === 1 ? "tool_calls" : "stop" }] });
  }) } });
  activeDag = dag;
  result(dag, 0, "failed"); dag.nodes[0]!.status = "failed"; persistFixtureDag(dag);
  await app.locals.reconcileAgentDagCoordination("default", dag.dag_id);
  assert.equal(calls, 2);
  assert.equal(pendingAgentDagCoordinationEvents(session.session_id, dag.dag_id).length, 0);
  assert.equal(listWorkflowAgentRuns("default", dag.dag_id).find(run => run.metadata.orchestration_phase === "coordinate")?.status, "completed");
});

test("Main consumes the actual Inbox under the original authority, performs a scoped control and ACKs once", async () => {
  let rounds = 0;
  let workerRounds = 0;
  let controlledTask: string | null = null;
  let controlArguments: Record<string, unknown> | null = null;
  const fixtureValue = fixture({ conversation: {
    fetchImpl: streamingProviderFetch(async (_url, init) => {
      const request = JSON.parse(String(init?.body || "{}"));
      const coordination = (request.messages || []).some((message: { content?: string }) =>
        String(message.content || "").includes("Act as the Main Agent coordinating the existing DAG"));
      if (!coordination) {
        workerRounds += 1;
        return Response.json({ model: "closure-model", choices: [{ message: { role: "assistant", content: "The evidence read is repaired and verified." }, finish_reason: "stop" }] });
      }
      rounds += 1;
      assert.deepEqual((request.tools || []).map((tool: { function: { name: string } }) => tool.function.name)
        .filter((name: string) => !AGENT_DAG_COORDINATION_TOOLS.includes(name)), []);
      assert.ok(request.tools.some((tool: { function: { name: string } }) => tool.function.name === "subagent_followup"));
      return Response.json(rounds === 1 ? { model: "closure-model", choices: [{ message: { role: "assistant", content: null,
        tool_calls: [{ id: "repair-one", type: "function", function: { name: "subagent_followup",
          arguments: JSON.stringify({ dag_id: fixtureValue.dag.dag_id, task_id: fixtureValue.work.task.task_id, instruction: "Retry the failed evidence read." }) } }] }, finish_reason: "tool_calls" }] }
        : { model: "closure-model", choices: [{ message: { role: "assistant", content: "The affected task has a bounded recovery instruction; completed evidence stays intact." }, finish_reason: "stop" }] });
    }),
    toolExecutor: async (input) => {
      const { call, session: toolSession } = input;
      assert.equal(getRequestAuthContext()?.principal.principal_id, fixtureValue.context.principal.principal_id);
      assert.equal(toolSession.metadata.parent_session_id, fixtureValue.session.session_id);
      controlledTask = String(call.arguments.task_id);
      controlArguments = call.arguments;
      const executed = await executeConversationTool(input);
      assert.equal(executed.is_error, false, JSON.stringify(executed.content));
      return executed;
    },
  } });
  result(fixtureValue.dag, 0, "failed");
  const siblingResult = result(fixtureValue.dag, 1);
  fixtureValue.dag.nodes[1]!.depends_on = [];
  fixtureValue.dag.edges = [];
  fixtureValue.dag.nodes[0]!.status = "failed";
  fixtureValue.dag.nodes[1]!.status = "completed";
  fixtureValue.dag.status = "failed";
  persistFixtureDag(fixtureValue.dag);
  await fixtureValue.app.locals.reconcileAgentDagCoordination("default", fixtureValue.dag.dag_id);
  await fixtureValue.app.locals.runAgentDag("default", fixtureValue.dag.dag_id);
  await waitUntil(() => getAgentTask("default", fixtureValue.work.task.task_id)?.status === "completed", "the actual scoped recovery must complete");
  await waitUntil(() => !["ready", "running"].includes(getAgentDag("default", fixtureValue.dag.dag_id)!.status), "the recovered DAG must settle before final delivery");
  await fixtureValue.app.locals.waitForAgentDagCoordinationIdle();
  assert.deepEqual(listConversationInbox("default", fixtureValue.session.session_id).map((entry) => entry.last_error), []);
  assert.equal(controlledTask, fixtureValue.work.task.task_id);
  assert.ok(String((controlArguments as Record<string, unknown> | null)?.idempotency_key).startsWith("dag-coordination:"));
  assert.equal(getAgentDag("default", fixtureValue.dag.dag_id)?.nodes[1]?.status, "completed");
  assert.equal(listAgentResults(fixtureValue.final.task.task_id).at(-1)?.result_id, siblingResult.result_id);
  assert.equal(getAgentTask("default", fixtureValue.work.task.task_id)?.status, "completed");
  assert.equal(listAgentMessages("default", fixtureValue.dag.dag_id).filter((message) => message.message_type === "task.steer").length, 1);
  // The instruction is tagged from the coordination session itself, so a
  // repair of unfinished work is delivered while late steering can be retired.
  const steering = getAgentTask("default", fixtureValue.work.task.task_id)!.context.pending_followups as Array<Record<string, unknown>>;
  assert.equal(steering[0]?.origin, "coordination");
  assert.equal(steering[0]?.superseded_reason, undefined);
  assert.ok(workerRounds > 0);
  assert.equal(listConversationInbox("default", fixtureValue.session.session_id).length, 0);
  assert.equal(pendingAgentDagCoordinationEvents(fixtureValue.session.session_id, fixtureValue.dag.dag_id).length, 0,
    JSON.stringify({ dag: getAgentDag("default", fixtureValue.dag.dag_id), events: pendingAgentDagCoordinationEvents(fixtureValue.session.session_id, fixtureValue.dag.dag_id), gates: listAgentDagGates("default", fixtureValue.dag.dag_id) }));
  await fixtureValue.app.locals.reconcileAgentDagCoordination("default", fixtureValue.dag.dag_id);
  assert.equal(rounds, 2);
  assert.equal(listSessionMessages(fixtureValue.session.session_id).filter((message) => message.content.event === "coordinated").length, 1);
});

test("coordination guards reject other DAGs, completed siblings and real Gates and fix followup identity", () => {
  const { dag, work, final } = fixture();
  final.node.status = "completed";
  const guard = (name: string, args: Record<string, unknown>, gatedTaskIds: string[] = []) => guardedCoordinationToolCall({ name, arguments: args, dag, requestId: "event-set", gatedTaskIds });
  assert.throws(() => guard("dag_resume", { dag_id: dag.dag_id }), /ceiling/);
  assert.throws(() => guard("subagent_interrupt", { dag_id: "other", task_id: work.task.task_id }), /event DAG/);
  assert.throws(() => guard("dag_status", { dag_id: dag.dag_id, node_id: "other-node", result_field: "typed_output" }), /node in the event DAG/);
  assert.throws(() => guard("subagent_followup", { dag_id: dag.dag_id, task_id: final.task.task_id }), /completed/);
  assert.throws(() => guard("subagent_followup", { dag_id: dag.dag_id, task_id: work.task.task_id }, [work.task.task_id]), /Gate/);
  const call = guard("subagent_followup", { dag_id: dag.dag_id, task_id: work.task.task_id, idempotency_key: "model-choice" });
  assert.equal(call.idempotency_key, `event-set:${work.task.task_id}:followup`);
  assert.throws(() => guard("tool_result_read", { action_id: "unrelated-action" }), /this continuation/);
  assert.deepEqual(guardedCoordinationToolCall({ name: "tool_result_read", arguments: { action_id: "own-action" }, dag,
    requestId: "event-set", gatedTaskIds: [], readableActionIds: new Set(["own-action"]) }), { action_id: "own-action" });
});

test("coordination status reads one full node result without paging unrelated sibling output", async () => {
  const { session, dag, work, final } = fixture();
  const proposal = createDagProposal({ missionId: session.session_id, sessionId: session.session_id,
    orchestratorAgentId: "closure-main", sourceMessageId: null, sourceRevision: null, sourceOption: null,
    title: dag.title, summary: dag.objective, missionSpecContract: null,
    plannerContext: { provider_id: null, model: null, orchestrator_agent_id: "closure-main",
      system_prompt_summary: null, fallback_used: false, fallback_reason: null },
    dagDraft: {}, routeCompare: null });
  saveDagProposal({ ...proposal, status: "confirmed", compiled_agent_dag_id: dag.dag_id });
  const target = "FULL_TARGET_DETAIL;".repeat(2500) + "TARGET_TAIL";
  saveAgentResult({ task_id: work.task.task_id, agent_run_id: "failed-target", status: "failed", summary: "Needs repair",
    output: { detail: target }, artifact_refs: [], verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} }, error_code: "repair_needed" });
  saveAgentResult({ task_id: final.task.task_id, agent_run_id: "sibling", status: "completed", summary: "Sibling is complete",
    output: { detail: "UNRELATED_SIBLING_SECRET;".repeat(9000) }, artifact_refs: [],
    verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null });
  session.metadata = { ...session.metadata, coordination_request_id: "scoped-context-regression" };
  saveSession(session);
  const read = (args: Record<string, unknown>) => executeConversationTool({ session,
    call: { id: "coordination-status", name: "dag_status", arguments: { dag_id: dag.dag_id, ...args } } });
  const compact = await read({});
  assert.equal(compact.is_error, false, JSON.stringify(compact.content));
  assert.ok(Buffer.byteLength(JSON.stringify(compact.content)) < 5000);
  assert.ok(!JSON.stringify(compact.content).includes("UNRELATED_SIBLING_SECRET"));
  assert.ok(!JSON.stringify(compact.content).includes("FULL_TARGET_DETAIL"));
  const detail = await read({ node_id: work.node.node_id, result_field: "typed_output" });
  assert.equal(detail.is_error, false);
  assert.ok(JSON.stringify(detail.content).includes(target));
  assert.ok(!JSON.stringify(detail.content).includes("UNRELATED_SIBLING_SECRET"));
  const projection = compactToolResultContent(detail.content, "dag_status", { sessionId: session.session_id, actionId: detail.action_id });
  const locator = projection.result_locator as { action_id: string; digest: string };
  let complete = "";
  for (let page = 1; ; page += 1) {
    const part = readConversationToolResultPage({ session, actionId: locator.action_id, digest: locator.digest, page });
    complete += part.content;
    if (part.next_offset_bytes === null) break;
  }
  assert.deepEqual(JSON.parse(complete), detail.content);
  const outside = await read({ node_id: "node-from-other-dag", result_field: "typed_output" });
  assert.equal(outside.content.code, "agent_dag_node_not_found");
  const ambiguous = await read({ result_field: "typed_output" });
  assert.equal(ambiguous.content.code, "invalid_arguments");
  const hidden = createSession({ title: "Main coordination", agent_id: "closure-main", agent_version: dag.orchestrator_binding.agent_version,
    agent_binding_mode: "pinned", defer_conversation_reply: true });
  hidden.metadata = { ...hidden.metadata, parent_session_id: session.session_id, agent_dag_id: dag.dag_id,
    coordination_request_id: "hidden-coordination" };
  saveSession(hidden);
  const hiddenRead = await executeConversationTool({ session: hidden,
    call: { id: "hidden-status", name: "dag_status", arguments: { dag_id: dag.dag_id, node_id: work.node.node_id, result_field: "typed_output" } } });
  assert.equal(hiddenRead.is_error, false, JSON.stringify(hiddenRead.content));
  assert.ok(JSON.stringify(hiddenRead.content).includes(target));
  assert.ok(!JSON.stringify(hiddenRead.content).includes("UNRELATED_SIBLING_SECRET"));
  const unrelated = createSession({ title: "Unrelated Main", defer_conversation_reply: true });
  const denied = await executeConversationTool({ session: unrelated,
    call: { id: "other-status", name: "dag_status", arguments: { dag_id: dag.dag_id } } });
  assert.equal(denied.content.code, "agent_dag_session_mismatch");
});

test("revoked original authority cannot fall back to the supervisor identity", async () => {
  const { app, session, dag, context } = fixture();
  result(dag, 0, "failed");
  result(dag, 1, "failed");
  finish(dag, "failed");
  upsertWorkspaceMember({ workspaceId: "default", principal: context.principal, role: "viewer", status: "active" });
  await app.locals.reconcileAgentDagCoordination("default", dag.dag_id);
  await app.locals.reconcileAgentDagCoordination("default", dag.dag_id);
  assert.equal((getSession(session.session_id)?.metadata.agent_dag_coordination_recovery as { code: string }).code, "coordination_context_missing");
  assert.equal(listConversationInbox("default", session.session_id).length, 0);
  assert.equal(pendingAgentDagCoordinationEvents(session.session_id, dag.dag_id).length, 2);
});

test("a saved Main response recovers ACK after dispatch interruption without replaying the model or control", async () => {
  const { app, session, dag, context, work } = fixture();
  result(dag, 0, "failed");
  result(dag, 1, "failed");
  finish(dag, "failed");
  const event = recordAgentDagCoordinationEvent({ workspaceId: "default", sessionId: session.session_id, dagId: dag.dag_id,
    nodeId: work.node.node_id, taskId: work.task.task_id, agentRunId: `fixture-run-${work.node.node_id}`, status: "failed", summary: "Failed" })!;
  const entry = enqueueAgentDagCoordination({ dag, sessionId: session.session_id, context, events: [event], facts: {} })!;
  const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: session.session_id, ownerId: "interrupted", requestId: entry.request_id })!;
  assert.ok(claimConversationInbox(entry, lease.lease_id));
  claimConversationRequestReceipt({ workspaceId: "default", sessionId: session.session_id, requestId: entry.request_id, requestDigest: entry.request_digest, leaseId: lease.lease_id });
  const responseId = `dag-coordination-response-${coordinationIdentity([entry.request_id])}`;
  saveSessionMessage({ message_id: responseId, session_id: session.session_id, role: "orchestrator", kind: "agent_activity", created_at: new Date().toISOString(),
    linked_run_id: null, linked_node_run_id: null, content: { event: "coordinated", agent_dag_id: dag.dag_id, coordination_event_ids: [event.content.coordination_event_id], text: "Recovery recorded" } });
  releaseConversationTurnLease(lease);
  acknowledgeAgentDagCoordination([recordAgentDagCoordinationEvent({ workspaceId: "default", sessionId: session.session_id, dagId: dag.dag_id,
    nodeId: dag.nodes[1]!.node_id, taskId: dag.nodes[1]!.task_id, agentRunId: `fixture-run-${dag.nodes[1]!.node_id}`, status: "failed", summary: "Failed" })!], "default", responseId);
  await app.locals.reconcileAgentDagCoordination("default", dag.dag_id);
  assert.equal(getConversationInbox("default", session.session_id, entry.request_id)?.status, "completed");
  assert.equal(pendingAgentDagCoordinationEvents(session.session_id, dag.dag_id).length, 0);
});

test("coordination requests with nothing left to decide do not hold the ordered Inbox", () => {
  const { session, dag, context, work, final } = fixture();
  dag.nodes[0]!.status = "blocked";
  const record = (node: typeof work.node, taskId: string) => recordAgentDagCoordinationEvent({ workspaceId: "default",
    sessionId: session.session_id, dagId: dag.dag_id, nodeId: node.node_id, taskId, agentRunId: `run-${node.node_id}`,
    status: "waiting_human", summary: "Needs input" })!;
  const first = record(work.node, work.task.task_id);
  const second = record(final.node, final.task.task_id);
  const enqueue = (events: typeof first[]) => enqueueAgentDagCoordination({ dag, sessionId: session.session_id, context, events, facts: {} })!;
  const consumed = enqueue([first]);
  const subset = enqueue([second]);
  const latest = enqueue([first, second]);
  // An earlier decision consumed `first`; the duplicate request for it then
  // failed and was parked, which used to stall every request queued behind it.
  acknowledgeAgentDagCoordination([first], "default", "earlier-decision");
  settleConversationInbox(consumed, "recovery_required", "DAG coordination outcomes have already been consumed.");
  let invalidated = 0;
  const coordinator = createAgentDagCoordinator({
    streamSessionConversationTurn: async () => { throw new Error("Unexpected dispatch"); },
    publishDurableSessionMessage: () => {},
    invalidateSessionWorkspace: () => { invalidated += 1; },
  });
  coordinator.settleRedundantCoordinationRequests("default", session.session_id, dag.dag_id);
  assert.equal(getConversationInbox("default", session.session_id, consumed.request_id)?.status, "completed");
  assert.equal(getConversationInbox("default", session.session_id, subset.request_id)?.status, "completed");
  assert.deepEqual(listConversationInbox("default", session.session_id).map((entry) => [entry.request_id, entry.status]),
    [[latest.request_id, "queued"]]);
  assert.equal(invalidated, 1);
  // The surviving request still has an open outcome, so a second pass keeps it.
  coordinator.settleRedundantCoordinationRequests("default", session.session_id, dag.dag_id);
  assert.equal(getConversationInbox("default", session.session_id, latest.request_id)?.status, "queued");
  assert.equal(invalidated, 1);
});

test("a failed publication observer cannot undo a committed Main decision or replay its usage", async () => {
  const { session, dag, work } = fixture();
  result(dag, 0, "failed");
  dag.nodes[0]!.status = "failed";
  persistFixtureDag(dag);
  const event = recordAgentDagCoordinationEvent({ workspaceId: "default", sessionId: session.session_id,
    dagId: dag.dag_id, nodeId: work.node.node_id, taskId: work.task.task_id,
    agentRunId: "observer-failure", status: "failed", summary: "Evidence needs user input" })!;
  let calls = 0;
  const coordinator = createAgentDagCoordinator({
    fetchImpl: streamingProviderFetch(async () => {
      calls += 1;
      return Response.json({ model: "closure-model", usage: { prompt_tokens: 100, completion_tokens: 20 },
        choices: [{ message: { role: "assistant", content: "Keep the sibling running; the failed evidence needs user input." }, finish_reason: "stop" }] });
    }),
    streamSessionConversationTurn: async () => { throw new Error("Unexpected dispatch"); },
    publishDurableSessionMessage: () => {
      assert.equal(pendingAgentDagCoordinationEvents(session.session_id, dag.dag_id).length, 0);
      assert.equal(listWorkflowAgentRuns("default", dag.dag_id).find((run) => run.metadata.orchestration_phase === "coordinate")?.status, "completed");
      throw new Error("Observer disconnected");
    },
    invalidateSessionWorkspace: () => {},
  });
  const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: session.session_id,
    ownerId: "observer-test", requestId: "observer-test" })!;
  const input = { sessionId: session.session_id, turnRequestId: "observer-test", turnLease: lease, onDelta: () => {} };
  const envelope = JSON.stringify({ dag_id: dag.dag_id, event_ids: [event.content.coordination_event_id] });
  try {
    const first = await coordinator.consumeAgentDagCoordination(input, envelope);
    const replayed = await coordinator.consumeAgentDagCoordination(input, envelope);
    assert.equal(first.assistantMessage.message_id, replayed.assistantMessage.message_id);
    assert.equal(calls, 1);
    // Overlapping outcome sets enqueue a second request for outcomes an earlier
    // decision already consumed. It resolves to that decision; throwing here
    // parked the Inbox entry as recovery_required and stalled every later one.
    const duplicate = await coordinator.consumeAgentDagCoordination({ ...input, turnRequestId: "observer-test-duplicate" }, envelope);
    assert.equal(duplicate.assistantMessage.message_id, first.assistantMessage.message_id);
    assert.equal(calls, 1);
    assert.equal(listConversationEvents({ workspaceId: "default", sessionId: session.session_id })
      .filter((entry) => entry.type === "agent_dag.coordination.usage").length, 1);
    assert.equal(listWorkflowAgentRuns("default", dag.dag_id)
      .filter((run) => run.metadata.orchestration_phase === "coordinate").length, 1);
    assert.equal(listWorkflowAgentRuns("default", dag.dag_id)
      .find((run) => run.metadata.orchestration_phase === "coordinate")?.metadata.execution_generation, 1);
  } finally {
    releaseConversationTurnLease(lease);
  }
});

test("readonly sandbox closes automatically while real Gate and changed sandbox keep review pending", async () => {
  for (const boundary of ["readonly", "gate", "write"] as const) {
    const { app, session, dag, work } = fixture();
    result(dag, 0);
    result(dag, 1);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "main-closure-"));
    registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "test-desktop", capabilityId: "test-capability", rootPath: root, access: "sandbox-write", scope: "session" });
    const transaction = ensureConversationCodingTransaction(session);
    if (boundary === "write") fs.writeFileSync(path.join(transaction.sandbox_root, "result.txt"), "A real staged change");
    if (boundary === "gate") createAgentDagGate({ dag, node: work.node, task: work.task, config: { gate_type: "approval", category: "workspace_authorization", prompt: "Authorize", input_schema: {}, auto_resume: false } });
    finish(dag);
    await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id);
    assert.equal(getSession(session.session_id)?.status, boundary === "readonly" ? "completed" : "waiting_human");
    if (boundary === "gate") assert.equal(listAgentDagGates("default", dag.dag_id)[0]?.status, "pending");
    if (boundary === "write") assert.ok(finalizeConversationCodingTransaction(getSession(session.session_id)!) === null);
  }
});

test("supervisor reconciles terminal delivery once without redispatching completed work", async () => {
  let dispatches = 0;
  let deliveries = 0;
  let resolveDelivery!: () => void;
  const pending = new Promise<void>((resolve) => { resolveDelivery = resolve; });
  const supervisor = new AgentDagSupervisor({ listDags: () => [{ dag_id: "terminal", workspace_id: "default", status: "completed" } as AgentDagRecord],
    recoverInterrupted: () => [], run: async () => { dispatches += 1; }, needsReconciliation: () => deliveries === 0,
    reconcile: async () => { await pending; deliveries += 1; } });
  assert.deepEqual(supervisor.superviseOnce().started, ["terminal"]);
  assert.deepEqual(supervisor.superviseOnce().already_in_flight, ["terminal"]);
  resolveDelivery();
  await supervisor.waitForIdle();
  assert.equal(dispatches, 0);
  assert.equal(deliveries, 1);
  assert.deepEqual(supervisor.superviseOnce().started, []);
});

test("terminal DAGs with blocked aggregation do not retry synthesis on every supervisor tick", () => {
  const dag = { dag_id: "terminal-blocked", workspace_id: "default", status: "failed", nodes: [] } as unknown as AgentDagRecord;
  let aggregationReads = 0;
  assert.equal(needsAgentDagReconciliation(dag, {
    historical: false,
    aggregation: () => {
      aggregationReads += 1;
      return { status: "running", latest_run_id: "reduce-1", attempt_count: 1 };
    },
    pendingDecision: () => null,
  }), false);
  assert.equal(aggregationReads, 1);
});

test("terminal delivery deferred by a busy Main turn remains eligible without retrying failed summaries", () => {
  const { dag } = fixture();
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  const hooks = { historical: false, pendingDecision: () => null,
    aggregation: () => ({ status: "not_started", latest_run_id: null, attempt_count: 0 }) };
  assert.equal(needsAgentDagReconciliation(dag, hooks), true);
  assert.equal(needsAgentDagReconciliation(dag, { ...hooks, historical: true }), false);
  assert.equal(needsAgentDagReconciliation(dag, { ...hooks,
    aggregation: () => ({ status: "failed", latest_run_id: "failed-summary", attempt_count: 1 }) }), false);
  assert.equal(needsAgentDagReconciliation(dag, { ...hooks,
    aggregation: () => ({ status: "running", latest_run_id: "active-summary", attempt_count: 1 }) }), false);
});

test("a completed historical delivery repairs only its stale coordination warning", () => {
  const { session, dag } = fixture();
  result(dag, 0); result(dag, 1); finish(dag);
  session.status = "completed";
  session.metadata = { ...session.metadata, latest_agent_dag_aggregation_state_revision: dag.state_revision,
    agent_dag_delivery: { status: "full" }, agent_dag_coordination_recovery: { dag_id: dag.dag_id } };
  saveSession(session);
  const hooks = { historical: true, pendingDecision: () => null,
    aggregation: () => ({ status: "completed", latest_run_id: "saved-summary", attempt_count: 1 }) };
  assert.equal(needsAgentDagReconciliation(dag, hooks), true);
  delete session.metadata.agent_dag_coordination_recovery; saveSession(session);
  assert.equal(needsAgentDagReconciliation(dag, hooks), false);
});

test("terminal delivery reports a busy conversation and publishes its verified PDF once after release", async () => {
  const { session, dag } = fixture();
  result(dag, 0);
  const outputUri = `/api/sessions/${session.session_id}/artifacts/report/download`;
  saveAgentResult({ task_id: dag.nodes[1]!.task_id, agent_run_id: "verified-report", status: "completed",
    summary: "Report ready.", output: {}, artifact_refs: [{
      artifact_id: "report", kind: "generated_output", name: "report.pdf", uri: outputUri, mime_type: "application/pdf",
      sha256: null, size_bytes: null, producer_agent_run_id: null, metadata: {},
    }], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null });
  finish(dag);
  const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: session.session_id, requestId: "active-user-turn" });
  assert.ok(lease);
  let modelCalls = 0;
  const server = await startTestServer({ conversation: { fetchImpl: async () => {
    modelCalls += 1;
    throw new Error("Verified delivery does not need a model request");
  } } });
  const retry = () => fetch(`${server.baseUrl}/api/agent-dags/${dag.dag_id}/aggregate`, { method: "POST" });
  try {
    const busy = await retry();
    assert.equal(busy.status, 409);
    const blocked = await busy.json();
    assert.equal(blocked.code, "agent_dag_delivery_waiting_for_turn");
    assert.equal(blocked.retryable, true);
    assert.equal(getConversationTurnLease("default", session.session_id)?.lease_id, lease.lease_id);

    assert.equal(releaseConversationTurnLease(lease), true);
    const response = await retry();
    assert.equal(response.status, 200);
    const published = await response.json();
    assert.equal(published.aggregation.status, "completed");
    assert.ok(published.message.content.text.includes(outputUri));
    const repeated = await retry();
    assert.equal(repeated.status, 200);
    assert.equal((await repeated.json()).already_completed, true);
    assert.equal(listSessionMessages(session.session_id).filter(message => message.content.orchestration_summary).length, 1);
    assert.equal(modelCalls, 0);
  } finally {
    releaseConversationTurnLease(lease);
    await server.close();
  }
});

test("the supervisor republishes a retried historical workflow past its prior failed summary", async () => {
  const { app, session, dag } = fixture();
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  const previous = createAgentRun({ workspaceId: "default", kind: "continuation", bindingSnapshot: dag.orchestrator_binding,
    sessionId: session.session_id, workflowRunId: dag.dag_id,
    metadata: { agent_dag_id: dag.dag_id, orchestration_phase: "reduce", delivery_state_revision: dag.state_revision,
      delivery_dag_status: "failed" } });
  Object.assign(previous, { status: "completed", finished_at: new Date().toISOString() });
  saveAgentRun(previous);
  saveSessionMessage({ message_id: "previous-failed-delivery", session_id: session.session_id, role: "orchestrator", kind: "text",
    created_at: previous.finished_at!, linked_run_id: null, linked_node_run_id: null, content: {
      text: "Previous execution failed.", orchestration_summary: true, agent_dag_id: dag.dag_id, agent_dag_status: "failed",
      agent_dag_state_revision: dag.state_revision, completion_contract: { status: "satisfied" },
    } });
  const child = createSession({ title: "Synthesis child" });
  const nodeRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: dag.orchestrator_binding,
    sessionId: child.session_id, workflowRunId: dag.dag_id, nodeRunId: dag.nodes[1]!.node_id,
    metadata: { agent_dag_id: dag.dag_id, orchestration_phase: "reduce" } });
  Object.assign(nodeRun, { status: "completed", finished_at: new Date().toISOString() });
  saveAgentRun(nodeRun);
  const oldProjection = agentDagAggregationProjection("default", dag);
  assert.equal(oldProjection.status, "not_started");
  assert.equal(oldProjection.attempt_count, 1);
  assert.equal(needsAgentDagReconciliation(dag, { historical: true, aggregation: agentDagAggregationProjection, pendingDecision: () => null }), true);

  app.locals.superviseAgentDags();
  await app.locals.waitForAgentDagSupervisorIdle();
  const delivered = agentDagAggregationProjection("default", getAgentDag("default", dag.dag_id)!);
  assert.equal(delivered.status, "completed");
  assert.equal(delivered.attempt_count, 2);
  assert.equal(delivered.summary, "The final accepted report.");
  assert.equal(getSession(session.session_id)?.metadata.latest_agent_dag_aggregation_dag_status, "completed");
  assert.equal(listSessionMessages(session.session_id).filter(message => message.content.orchestration_summary).length, 2);
});

test("releasing a Main turn immediately publishes an already completed DAG once", async () => {
  const { app, session, dag } = fixture({ conversation: {
    fetchImpl: streamingProviderFetch(async () => Response.json({ model: "closure-model", choices: [{
      message: { role: "assistant", content: "The existing task results are ready." }, finish_reason: "stop" }] })),
  } });
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: session.session_id, ownerId: "main-handoff", requestId: "main-handoff" })!;
  assert.equal(await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id), null);
  await app.locals.streamConversationTurn({ sessionId: session.session_id, content: "Explain the existing task status without starting anything.",
    turnLease: lease, onDelta: () => {} });
  assert.notEqual(getSession(session.session_id)?.status, "completed");
  releaseConversationTurnLease(lease);
  await waitUntil(() => agentDagAggregationProjection("default", getAgentDag("default", dag.dag_id)!).status === "completed",
    "post-turn delivery must not depend on a supervisor sweep");
  assert.equal(getSession(session.session_id)?.status, "completed");
  assert.equal(listSessionMessages(session.session_id).filter(message => message.content.orchestration_summary === true).length, 1);
});

test("delivered historical DAGs do not repeatedly project over a newer workflow", () => {
  resetTestRoot();
  const parent = createSession({ title: "New workflow" });
  parent.metadata = { ...parent.metadata, latest_agent_dag_id: "current-workflow" };
  saveSession(parent);
  const historical = { dag_id: "old-delivered", session_id: parent.session_id, workspace_id: "default", status: "completed", nodes: [], state_revision: 1 } as unknown as AgentDagRecord;
  let decisions = 0;
  let aggregationReads = 0;
  const hooks = { historical: true, aggregation: () => { aggregationReads += 1; return { status: "completed", latest_run_id: "old-summary", attempt_count: 1 }; }, pendingDecision: () => { decisions += 1; return null; } };
  for (let tick = 0; tick < 3; tick += 1) assert.equal(needsAgentDagReconciliation(historical, hooks), false);
  assert.equal(decisions, 0);
  assert.equal(aggregationReads, 0);
  assert.equal(getSession(parent.session_id)?.metadata.latest_agent_dag_id, "current-workflow");
});


for (const newStatus of ["running", "waiting_human"] as const) test(`an old delivered DAG cannot complete a newer parent task: ${newStatus}`, async () => {
  const { app, session, dag } = fixture({ conversation: { fetchImpl: streamingProviderFetch(async () => Response.json({ model: "closure-model", choices: [{
    message: { role: "assistant", content: "状态字段表示任务当前的执行阶段。" }, finish_reason: "stop" }] })) } });
  result(dag, 0);
  result(dag, 1);
  finish(dag);
  await app.locals.synthesizeAgentDagOutcome("default", dag.dag_id);
  assert.equal(getSession(session.session_id)!.status, "completed");
  const current = getSession(session.session_id)!;
  const next = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "new-food-task", title: "New task", objective: "Review supplied notes", orchestratorBinding: dag.orchestrator_binding, createdBy: session.created_by });
  addAgentDagTask({ dag: next, name: "Pending work", objective: "Review supplied notes", binding: dag.orchestrator_binding, idempotencyKey: "pending" });
  next.status = "running";
  saveAgentDag(next);
  if (newStatus !== "running") { next.status = newStatus; saveAgentDag(next); }
  current.status = "draft";
  current.metadata = { ...current.metadata, latest_agent_dag_id: next.dag_id, latest_delegated_agent_dag_id: next.dag_id, active_agent_dag_ids: [next.dag_id] };
  saveSession(current, { recovery: true });
  const turn = await app.locals.streamConversationTurn({ sessionId: session.session_id, content: "解释一下会话状态字段的含义。", onDelta: () => {} });
  assert.equal(turn.providerEvidence.completion_contract.status, "satisfied", JSON.stringify(turn.providerEvidence.completion_contract));
  assert.notEqual(getSession(session.session_id)!.status, "completed");
  assert.equal(getSession(session.session_id)!.metadata.latest_agent_dag_id, next.dag_id);
  assert.equal(getSession(session.session_id)!.metadata.latest_aggregated_agent_dag_id, dag.dag_id, "historical delivery is retained, but cannot settle current work");
});
