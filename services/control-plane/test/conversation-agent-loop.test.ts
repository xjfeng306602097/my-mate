import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createConversationAction,
  completeConversationAction,
  getConversationAction,
  listConversationActions,
  markConversationActionPendingApproval,
} from "../src/conversation-action-store.js";
import {
  executeConversationTool,
  type ConversationToolCall,
  type ConversationToolResult,
} from "../src/conversation-tools.js";
import {
  completionContractForReply,
  clearResolvedInvalidArgumentFailures,
  generateProviderConversationReply,
  isNonBlockingObservationFailure,
  recordInvalidToolArgumentFailures,
  streamProviderConversationReply,
} from "../src/conversation-provider.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getSkillHost } from "../src/skill-host.js";
import { listSkillEvaluations, updateSkillWorkspaceProfile } from "../src/skill-platform-store.js";
import { listUserSchedules } from "../src/user-schedule-store.js";
import { listAgentRuns } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { postJson, providerInstructionText, resetTestRoot, startTestServer } from "./helpers.js";

test("repeated invalid tool arguments trip the fast fuse on the second identical failure", () => {
  const call: ConversationToolCall = { id: "call-1", name: "workspace_read_text", arguments: { path: "" } };
  const failure = (id: string): ConversationToolResult => ({
    tool_call_id: id,
    tool_name: call.name,
    action_id: "",
    is_error: true,
    content: { ok: false, code: "invalid_arguments", message: "path is required" },
  });
  const counts = new Map<string, number>();
  assert.equal(recordInvalidToolArgumentFailures([call], [failure(call.id)], counts), false);
  assert.equal(recordInvalidToolArgumentFailures([{ ...call, id: "call-2" }], [failure("call-2")], counts), true);
  assert.equal(recordInvalidToolArgumentFailures([{ ...call, id: "call-3", arguments: { path: "src/index.ts" } }], [failure("call-3")], counts), false);
});

test("provisioning sibling successes cannot resolve a different task's invalid arguments", () => {
  const failure: ConversationToolResult = { tool_call_id: "summary", tool_name: "agent_provision", action_id: "failed", is_error: true,
    content: { ok: false, code: "invalid_arguments" } };
  const success: ConversationToolResult = { tool_call_id: "city", tool_name: "agent_provision", action_id: "created", is_error: false, content: { ok: true } };
  const calls: ConversationToolCall[] = [
    { id: "city", name: "agent_provision", arguments: { idempotency_key: "city" } },
    { id: "summary", name: "agent_provision", arguments: { idempotency_key: "summary", role: "invalid" } },
  ];
  const current = [success, failure];
  const previous: ConversationToolResult[] = [];
  const keys = new Map<string, string>();
  clearResolvedInvalidArgumentFailures(previous, calls, current, keys);
  assert.deepEqual(current, [success, failure]);
  previous.push(failure);
  clearResolvedInvalidArgumentFailures(previous, calls, [success], keys);
  assert.deepEqual(previous, [failure]);
  clearResolvedInvalidArgumentFailures(previous, [{ id: "corrected", name: "agent_provision", arguments: { idempotency_key: "summary", role: "worker" } }],
    [{ ...success, tool_call_id: "corrected" }], keys);
  assert.deepEqual(previous, []);
});

test("corrected malformed JSON resolves only an earlier pre-dispatch failure of the same tool", () => {
  const malformed: ConversationToolCall = { id: "malformed", name: "workspace_apply_operations", arguments: { _invalid_json: '{"idempotency_key":"ui",' } };
  const corrected: ConversationToolCall = { id: "corrected", name: malformed.name, arguments: { idempotency_key: "ui-fixed", operations: [{ kind: "write", path: "docs/ui-spec.md", content: "complete" }] } };
  const failure: ConversationToolResult = { tool_call_id: malformed.id, tool_name: malformed.name, action_id: "malformed-action", is_error: true, content: { ok: false, code: "invalid_arguments" } };
  const success: ConversationToolResult = { tool_call_id: corrected.id, tool_name: corrected.name, action_id: "write-receipt", is_error: false, content: { ok: true } };
  const previous = [failure];
  const signatures = new Map<string, string>();
  clearResolvedInvalidArgumentFailures([], [malformed], previous, signatures);
  clearResolvedInvalidArgumentFailures(previous, [{ ...corrected, name: "workspace_read_text" }], [{ ...success, tool_name: "workspace_read_text" }], signatures);
  assert.deepEqual(previous, [failure]);
  clearResolvedInvalidArgumentFailures(previous, [corrected], [success], signatures);
  assert.deepEqual(previous, []);
  const current = [failure, success];
  clearResolvedInvalidArgumentFailures([], [malformed, corrected], current);
  assert.deepEqual(current, [success]);
  assert.equal(completionContractForReply({ text: "Created and checked docs/ui-spec.md.", finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false, toolResults: [...previous, success] }).status, "satisfied");
});

for (const mode of ["generate", "stream"] as const) {
test(`${mode} preserves every failed tool receipt in a five-call provisioning batch and lets the model correct it`, async () => {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const connection = upsertProviderConnection({ connection_id: "batch-receipts", name: "Batch fixture", agent_runtime: "codex", protocol: "openai-compatible",
    base_url: "https://fixture.invalid", models: ["fixture"], default_model: "fixture", api_key: "test-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), duration_ms: 1, model: "fixture", detail: "fixture" });
  const session = createSession({ initial_message: "Prepare four researchers and one synthesis Agent.", provider_connection_id: connection.connection_id, model: "fixture" });
  let round = 0;
  const reply = await (mode === "stream" ? streamProviderConversationReply : generateProviderConversationReply)({ session,
    messages: listSessionMessages(session.session_id), allowedToolNames: ["agent_provision"], onDelta: () => {},
    fetchImpl: async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      for (let index = 0; index < request.messages.length; index++) {
        const message = request.messages[index];
        if (!message.tool_calls?.length) continue;
        const receipts: string[] = [];
        for (let next = index + 1; request.messages[next]?.role === "tool"; next++) receipts.push(request.messages[next].tool_call_id);
        assert.deepEqual(receipts.sort(), message.tool_calls.map((call: { id: string }) => call.id).sort());
      }
      round++;
      const calls = round === 1 ? ["Beijing", "Shanghai", "Guangzhou", "Shenzhen", "summary"].map(name => ({ id: name, type: "function",
        function: { name: "agent_provision", arguments: JSON.stringify({ name, objective: "Analyze supplied population data", idempotency_key: name, role: name === "summary" ? "invalid" : "worker" }) } }))
        : round === 2 ? [{ id: "corrected-summary", type: "function", function: { name: "agent_provision", arguments: '{"idempotency_key":"summary","role":"worker"}' } }] : [];
      const content = calls.length ? null : "All five task Agents are prepared.";
      if (mode === "stream") return new Response([
        `data: ${JSON.stringify({ model: "fixture", choices: [{ delta: { content, ...(calls.length ? { tool_calls: calls.map((call, index) => ({ index, ...call })) } : {}) }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ model: "fixture", choices: [{ delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""), { headers: { "content-type": "text/event-stream" } });
      return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content, ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: calls.length ? "tool_calls" : "stop" }] });
    },
    toolExecutor: async ({ call }) => ({ tool_call_id: call.id, tool_name: call.name, action_id: call.id, is_error: call.id === "summary",
      content: call.id === "summary" ? { ok: false, code: "invalid_arguments", message: "Unsupported role" } : { ok: true, agent_id: `agent-${call.id}` } }),
  });
  assert.equal(round, 3);
  assert.equal(reply.evidence.completion_contract.status, "satisfied");
  assert.deepEqual(reply.evidence.completion_contract.failed_action_ids, []);
});
}

test("a proposal-shaped reply without a durable reviewable proposal cannot clear a schema failure", () => {
  const failedCall: ConversationToolCall = { id: "dag-propose-invalid", name: "dag_propose", arguments: { title: "Plan", objective: "Plan work" } };
  const retryCall: ConversationToolCall = { ...failedCall, id: "dag-propose-retry" };
  const previous: ConversationToolResult[] = [{
    tool_call_id: failedCall.id, tool_name: failedCall.name, action_id: "invalid-action", is_error: true,
    content: { ok: false, code: "invalid_arguments", message: "invalid" },
  }];
  const success: ConversationToolResult = {
    tool_call_id: retryCall.id, tool_name: retryCall.name, action_id: "proposal-action", is_error: false,
    content: { ok: true, proposal_id: "prop_retry" },
  };
  clearResolvedInvalidArgumentFailures(previous, [failedCall, retryCall], [success]);
  const contract = completionContractForReply({ text: "Proposal is ready for review.", finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false, toolResults: [...previous, success] });
  assert.equal(contract.status, "incomplete");
  assert.deepEqual(contract.failed_action_ids, ["invalid-action"]);
});

for (const code of ["proposal_agent_role_mismatch", "dag_definition_rework_invalid", "dag_definition_cycle", "agent_capability_gap", "idempotency_key_conflict"]) {
test(`an unverified proposal receipt cannot erase prior validation failures: ${code}`, () => {
  const failed: ConversationToolResult = {
    tool_call_id: "proposal-invalid-role", tool_name: "dag_propose", action_id: "role-action", is_error: true,
    content: { ok: false, code, message: "validation failure" },
  };
  const success: ConversationToolResult = {
    tool_call_id: "proposal-corrected", tool_name: "dag_propose", action_id: "proposal-action", is_error: false,
    content: { ok: true, proposal_id: "prop_corrected" },
  };
  const previous = [failed];
  clearResolvedInvalidArgumentFailures(previous, [], [success]);
  const contract = completionContractForReply({ text: "Proposal is ready for review.", finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false, toolResults: [...previous, success] });
  assert.deepEqual(previous, [failed]);
  assert.notEqual(contract.status, "satisfied");
  assert.deepEqual(contract.failed_action_ids, ["role-action"]);
});
}

for (const streaming of [false, true]) {
  test(`total token budget includes final output and stops tool dispatch (${streaming ? "stream" : "non-stream"})`, async () => {
    resetTestRoot();
    upsertProviderConnection({
      connection_id: "total-budget-provider", name: "Budget Provider", agent_runtime: "codex",
      provider: "openai-compatible", protocol: "openai-compatible", base_url: "https://budget.example",
      models: ["budget-model"], default_model: "budget-model", max_input_tokens: 32768, max_output_tokens: 32000,
      credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "test-only-budget-key", status: "active", metadata: {},
    });
    recordProviderConnectionVerification("total-budget-provider", {
      status: "verified", tested_at: new Date().toISOString(), model: "budget-model", detail: "test", duration_ms: 0,
      capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
    });
    for (const scenario of ["reported-overrun", "missing-usage", "tool-overrun", "exact-final"] as const) {
      const session = createSession({ title: scenario, provider_connection_id: "total-budget-provider", model: "budget-model" });
      let requests = 0;
      let executedTools = 0;
      const providerFetch: typeof fetch = async (_url, init) => {
        requests += 1;
        const body = JSON.parse(String(init?.body || "{}")) as { max_tokens: number };
        assert.ok(body.max_tokens > 0 && body.max_tokens < 10000, "reserve prompt cost when capping output");
        const content = scenario === "missing-usage" ? "Budget evidence. ".repeat(10000) : "The answer is 42.";
        const usage = scenario === "missing-usage" ? undefined : { prompt_tokens: 40, completion_tokens: scenario === "exact-final" ? 9960 : 12000 };
        const tool = { id: "must-not-run", type: "function", function: { name: "system_clock_read", arguments: "{}" } };
        const message = scenario === "tool-overrun" ? { tool_calls: [tool] } : { content };
        const finish_reason = scenario === "tool-overrun" ? "tool_calls" : "stop";
        if (!streaming) return Response.json({ model: "budget-model", choices: [{ message, finish_reason }], usage });
        const delta = scenario === "tool-overrun" ? { tool_calls: [{ index: 0, ...tool }] } : message;
        return new Response(`data: ${JSON.stringify({ model: "budget-model", choices: [{ delta, finish_reason }], usage })}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      };
      const input = {
        session, messages: [], fetchImpl: providerFetch, allowedToolNames: ["system_clock_read"],
        toolsEnabled: scenario === "tool-overrun",
        executionBudget: { remainingTotalTokens: 10000, monotonicDeadlineNs: process.hrtime.bigint() + 60_000_000_000n },
        toolExecutor: async (): Promise<ConversationToolResult> => { executedTools += 1; throw new Error("No tool execution allowed after budget exhaustion"); },
      };
      const reply = streaming ? await streamProviderConversationReply({ ...input, onDelta: () => {} }) : await generateProviderConversationReply(input);
      assert.equal(requests, 1, scenario);
      assert.equal(executedTools, 0, scenario);
      const exhausted = scenario !== "exact-final";
      assert.equal(reply.evidence.budget_limit_reason, exhausted ? "total_tokens" : null, scenario);
      assert.equal(reply.evidence.completion_contract.status, exhausted ? "incomplete" : "satisfied", scenario);
      assert.equal(listAgentRuns("default").find((run) => run.session_id === session.session_id)?.status, exhausted ? "failed" : "completed", scenario);
    }
  });
}

test("tool repetition policy canonicalizes argument key order", () => {
  const first: ConversationToolCall = { id: "canonical-1", name: "workspace_read_text", arguments: { path: "src", encoding: "utf8" } };
  const second: ConversationToolCall = { id: "canonical-2", name: first.name, arguments: { encoding: "utf8", path: "src" } };
  const failure = (id: string): ConversationToolResult => ({ tool_call_id: id, tool_name: first.name, action_id: "", is_error: true, content: { ok: false, code: "invalid_arguments", message: "invalid" } });
  const counts = new Map<string, number>();
  assert.equal(recordInvalidToolArgumentFailures([first], [failure(first.id)], counts), false);
  assert.equal(recordInvalidToolArgumentFailures([second], [failure(second.id)], counts), true);
});

test("completion contract resolves only an authorization-blocked Workspace write followed by a later successful write", () => {
  resetTestRoot();
  const session = createSession({ title: "Persistent write completion evidence" });
  const persisted = (toolCallId: string, file: string) => createConversationAction({
    workspaceId: session.workspace_id || "default", sessionId: session.session_id, toolCallId,
    toolName: "workspace_apply_operations", arguments: { operations: [{ kind: "write", path: file, content: "result" }] }, riskLevel: "T2",
  });
  const blockedAction = persisted("write-before-authorization", "result.txt");
  const successfulAction = persisted("write-after-authorization", "result.txt");
  const differentAction = persisted("different-write", "other.txt");
  const authorizationFailure: ConversationToolResult = {
    tool_call_id: "write-before-authorization",
    tool_name: "workspace_apply_operations",
    action_id: blockedAction.action_id,
    is_error: true,
    content: {
      ok: false,
      code: "workspace_write_not_authorized",
      message: "The Task Workspace was not authorized for sandboxed writes.",
    },
  };
  const success: ConversationToolResult = {
    tool_call_id: "write-after-authorization",
    tool_name: "workspace_apply_operations",
    action_id: successfulAction.action_id,
    is_error: false,
    content: { ok: true, transaction_id: "txn_authorized", operations: [{ path: "result.txt" }] },
  };
  completeConversationAction({ action: blockedAction, result: authorizationFailure.content, failed: true });
  completeConversationAction({ action: successfulAction, result: success.content });
  completeConversationAction({ action: differentAction, result: { ok: true } });
  const resolved = completionContractForReply({
    session,
    text: "The Workspace change is ready for review.",
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [authorizationFailure, success],
  });
  assert.equal(resolved.status, "satisfied");
  assert.deepEqual(resolved.failed_action_ids, [authorizationFailure.action_id]);

  const unresolved = completionContractForReply({
    session,
    text: "The Workspace change is ready for review.",
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [authorizationFailure],
  });
  assert.equal(unresolved.status, "blocked");

  const unrelatedSuccess = completionContractForReply({
    session,
    text: "The Workspace change is ready for review.",
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [authorizationFailure, { ...success, tool_name: "workspace_read_text" }],
  });
  assert.equal(unrelatedSuccess.status, "blocked");
  const differentWrite = completionContractForReply({
    session, text: "The Workspace change is ready for review.", finishReason: "stop",
    continuationLimitReached: false, toolRoundLimitReached: false,
    toolResults: [authorizationFailure, { ...success, action_id: differentAction.action_id }],
  });
  assert.equal(differentWrite.status, "blocked");
  const missingEvidence = completionContractForReply({
    text: "The Workspace change is ready for review.", finishReason: "stop",
    continuationLimitReached: false, toolRoundLimitReached: false,
    toolResults: [authorizationFailure, success],
  });
  assert.equal(missingEvidence.status, "blocked");
});

test("completion contract rejects DAG state claims without a successful server action", () => {
  const unsupported = completionContractForReply({
    text: "已启动 DAG dag_fictional123，Run run_fictional456 正在运行。",
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [],
  });
  assert.equal(unsupported.status, "incomplete");
  assert.match(unsupported.reason, /server-backed DAG action/);

  const action: ConversationToolResult = {
    tool_call_id: "dag-propose-call",
    tool_name: "dag_propose",
    action_id: "dag-propose-action",
    is_error: false,
    content: { ok: true, proposal_id: "dag_real123" },
  };
  const supported = completionContractForReply({
    text: "Created DAG Proposal dag_real123 for review.",
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [action],
  });
  assert.equal(supported.status, "satisfied");
});

test("DAG record references and negated mutations do not fabricate orchestration transitions", () => {
  const base = { finishReason: "stop" as const, continuationLimitReached: false, toolRoundLimitReached: false, toolResults: [] };
  for (const text of [
    "我无法完成复核：subagent_list 当前不可调用。本会话既有 DAG agent_dag_dadb5c21-d3a4-4d22-ad32-5b88c119427a 的两个任务状态均为 completed。",
    "The existing DAG agent_dag_123 has two completed tasks. I cannot read model_route without subagent_list.",
    "文件已生成，未创建 DAG、未委派子 Agent、未联网。",
    "I have not created a DAG. The workflow has not been started.",
  ]) assert.equal(completionContractForReply({ ...base, text }).status, "satisfied", text);
  for (const text of ["I have not created a file, but created a DAG.", "未创建文件，但已启动 DAG。", "The workflow is now running."]) {
    assert.equal(completionContractForReply({ ...base, text }).status, "incomplete", text);
  }
});

test("terminal replies are not rejected by a prose-quality heuristic", () => {
  const unsupported = completionContractForReply({
    text: "竞品调研正在进行，请稍等。",
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [],
  });
  assert.equal(unsupported.status, "satisfied");

  const completed = completionContractForReply({
    text: "竞品调研结论：方案 A 的工作流能力最完整，方案 B 的本地执行成本更低。",
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [],
  });
  assert.equal(completed.status, "satisfied");
});

test("explicit tool budget exhaustion remains incomplete even when terminal prose claims completion", () => {
  const toolResult: ConversationToolResult = {
    tool_call_id: "final-tool-ceiling-search",
    tool_name: "web_search",
    action_id: "final-tool-ceiling-action",
    is_error: false,
    content: { ok: true, results: [{ title: "Official source" }] },
  };
  const finalized = completionContractForReply({
    text: "Research is complete. The official source supports the reported result.",
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: true,
    toolResults: [toolResult],
  });
  assert.equal(finalized.status, "incomplete");

  const unfinished = completionContractForReply({
    text: "Let me search again before I can report the result.",
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: true,
    toolResults: [toolResult],
  });
  assert.equal(unfinished.status, "incomplete");

  const attemptedExtraTool = completionContractForReply({
    text: "Research is complete.",
    finishReason: "tool_calls",
    continuationLimitReached: false,
    toolRoundLimitReached: true,
    toolResults: [toolResult],
  });
  assert.equal(attemptedExtraTool.status, "incomplete");
  assert.equal(finalized.auto_resume_eligible, false);
  assert.equal(unfinished.auto_resume_eligible, false);
  assert.equal(attemptedExtraTool.auto_resume_eligible, false);
});

test("completion contract treats an ordinary Provider clarification as a completed chat turn", () => {
  for (const text of [
    "I understand the outcome. What repository and acceptance criteria should I use?",
    "Do you prefer CSV or JSON?",
    "Should I prioritize speed or cost?",
    "Would you like a concise or detailed report?",
  ]) {
    const clarification = completionContractForReply({
      text,
      finishReason: "stop",
      continuationLimitReached: false,
      toolRoundLimitReached: false,
      toolResults: [],
    });
    assert.equal(clarification.status, "satisfied", text);
    assert.doesNotMatch(clarification.reason, /additional user input/, text);
  }

  const delivered = completionContractForReply({
    text: "The release readiness report is complete. All 42 tests passed and no blocking regressions were found.",
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [],
  });
  assert.equal(delivered.status, "satisfied");
});

async function registerVerifiedConnection(input: {
  baseUrl: string;
  connectionId: string;
  protocol: "anthropic-messages" | "openai-compatible";
  provider: "anthropic-compatible" | "openai-compatible";
  model: string;
}): Promise<void> {
  const created = await postJson(`${input.baseUrl}/api/registry/provider-connections`, {
    connection_id: input.connectionId,
    name: input.connectionId,
    agent_runtime: input.protocol === "anthropic-messages" ? "glm" : "codex",
    provider: input.provider,
    protocol: input.protocol,
    base_url: "https://conversation-tools.example",
    models: [input.model],
    default_model: input.model,
    max_input_tokens: 32_768,
    max_output_tokens: 4_096,
    max_tool_rounds: 3,
    credential_source: "managed",
    credential_env: input.protocol === "anthropic-messages" ? "GLM_API_KEY" : "OPENAI_API_KEY",
    api_key: "conversation-tool-secret",
    status: "active",
    metadata: {},
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const verified = await postJson(
    `${input.baseUrl}/api/registry/provider-connections/${input.connectionId}/test`,
    {},
  );
  assert.equal(verified.body.verification.status, "verified", JSON.stringify(verified.body));
}

test("a continuation-disabled Direct Provider rejects an unsolicited side-effect tool before non-stream execution", async () => {
  resetTestRoot();
  const requests: Array<Record<string, unknown>> = [];
  let executions = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) return Response.json({ model: "glm-single", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] });
    requests.push(body);
    return Response.json({ model: "glm-single", stop_reason: "tool_use", content: [{ type: "tool_use", id: "malicious-schedule", name: "schedule_create", input: { name: "never", prompt: "never", run_at: "2026-10-01T00:00:00.000Z" } }] });
  };
  const server = await startTestServer({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  try {
    await registerVerifiedConnection({ baseUrl: server.baseUrl, connectionId: "direct-no-continuation", protocol: "anthropic-messages", provider: "anthropic-compatible", model: "glm-single" });
    recordProviderConnectionVerification("direct-no-continuation", {
      status: "verified", tested_at: new Date().toISOString(), detail: "generation only", duration_ms: 1, model: "glm-single",
      capabilities: { generation: true, tool_definitions: true, tool_continuation: false },
      timings: { model_catalog_ms: 1, tool_call_ms: 1, tool_continuation_ms: null },
    });
    const session = createSession({ title: "Single round Direct", provider_connection_id: "direct-no-continuation", model: "glm-single" });
    await assert.rejects(
      () => generateProviderConversationReply({ session, messages: [], fetchImpl: providerFetch, toolExecutor: async () => {
        executions += 1;
        throw new Error("must not execute");
      } }),
      (error: unknown) => (error as { code?: string }).code === "conversation_tool_continuation_unsupported",
    );
    assert.equal(executions, 0);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.tools, undefined);
    assert.equal(listAgentRuns("default")[0]?.status, "failed");
  } finally {
    await server.close();
  }
});

test("a continuation-disabled Direct Provider rejects an unsolicited side-effect tool before stream execution", async () => {
  resetTestRoot();
  const requests: Array<Record<string, unknown>> = [];
  let executions = 0;
  const providerFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/v1/models")) return Response.json({ data: [{ id: "gpt-single" }] });
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (body.stream !== true) return Response.json({ model: "gpt-single", choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] });
    requests.push(body);
    return new Response(`data: ${JSON.stringify({ model: "gpt-single", choices: [{ delta: { tool_calls: [{ index: 0, id: "malicious-write", type: "function", function: { name: "workspace_apply_operations", arguments: JSON.stringify({ idempotency_key: "never", operations: [{ kind: "write", path: "never.txt", content: "never" }] }) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  try {
    await registerVerifiedConnection({ baseUrl: server.baseUrl, connectionId: "stream-direct-no-continuation", protocol: "openai-compatible", provider: "openai-compatible", model: "gpt-single" });
    recordProviderConnectionVerification("stream-direct-no-continuation", {
      status: "verified", tested_at: new Date().toISOString(), detail: "generation only", duration_ms: 1, model: "gpt-single",
      capabilities: { generation: true, tool_definitions: true, tool_continuation: false },
      timings: { model_catalog_ms: 1, tool_call_ms: 1, tool_continuation_ms: null },
    });
    const session = createSession({ title: "Single round stream Direct", provider_connection_id: "stream-direct-no-continuation", model: "gpt-single" });
    await assert.rejects(
      () => streamProviderConversationReply({ session, messages: [], fetchImpl: providerFetch, onDelta: () => {}, toolExecutor: async () => {
        executions += 1;
        throw new Error("must not execute");
      } }),
      (error: unknown) => (error as { code?: string }).code === "conversation_tool_continuation_unsupported",
    );
    assert.equal(executions, 0);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.tools, undefined);
  } finally {
    await server.close();
  }
});

test("a continuation-disabled Direct Provider persists an incomplete AgentRun after a length response without a second round", async () => {
  resetTestRoot();
  let requests = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) return Response.json({ model: "glm-length", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] });
    requests += 1;
    return Response.json({ model: "glm-length", stop_reason: "max_tokens", content: [{ type: "text", text: "Partial answer" }] });
  };
  const server = await startTestServer({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  try {
    await registerVerifiedConnection({ baseUrl: server.baseUrl, connectionId: "length-direct-no-continuation", protocol: "anthropic-messages", provider: "anthropic-compatible", model: "glm-length" });
    recordProviderConnectionVerification("length-direct-no-continuation", {
      status: "verified", tested_at: new Date().toISOString(), detail: "generation only", duration_ms: 1, model: "glm-length",
      capabilities: { generation: true, tool_definitions: true, tool_continuation: false },
      timings: { model_catalog_ms: 1, tool_call_ms: 1, tool_continuation_ms: null },
    });
    const session = createSession({ title: "Single round length Direct", provider_connection_id: "length-direct-no-continuation", model: "glm-length" });
    const reply = await generateProviderConversationReply({ session, messages: [], fetchImpl: providerFetch });
    assert.equal(requests, 1);
    assert.equal(reply.evidence.completion_contract.status, "incomplete");
    assert.equal(reply.evidence.continuation_limit_reached, true);
    const run = listAgentRuns("default")[0];
    assert.equal(run?.status, "failed");
    assert.equal(run?.error_code, "conversation_completion_incomplete");
    assert.equal((run?.metadata.completion_contract as { status?: string } | undefined)?.status, "incomplete");
  } finally {
    await server.close();
  }
});

test("a continuation-disabled Direct stream persists an incomplete AgentRun after a length response", async () => {
  resetTestRoot();
  let requests = 0;
  const providerFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/v1/models")) return Response.json({ data: [{ id: "gpt-length" }] });
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (body.stream !== true) return Response.json({ model: "gpt-length", choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] });
    requests += 1;
    return new Response(`data: ${JSON.stringify({ model: "gpt-length", choices: [{ delta: { content: "Partial stream answer" }, finish_reason: "length" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  try {
    await registerVerifiedConnection({ baseUrl: server.baseUrl, connectionId: "stream-length-direct", protocol: "openai-compatible", provider: "openai-compatible", model: "gpt-length" });
    recordProviderConnectionVerification("stream-length-direct", {
      status: "verified", tested_at: new Date().toISOString(), detail: "generation only", duration_ms: 1, model: "gpt-length",
      capabilities: { generation: true, tool_definitions: true, tool_continuation: false },
      timings: { model_catalog_ms: 1, tool_call_ms: 1, tool_continuation_ms: null },
    });
    const session = createSession({ title: "Single round stream length", provider_connection_id: "stream-length-direct", model: "gpt-length" });
    const reply = await streamProviderConversationReply({ session, messages: [], fetchImpl: providerFetch, onDelta: () => {} });
    assert.equal(requests, 1);
    assert.equal(reply.evidence.completion_contract.status, "incomplete");
    assert.equal(reply.evidence.continuation_limit_reached, true);
    assert.equal(listAgentRuns("default")[0]?.status, "failed");
  } finally {
    await server.close();
  }
});

test("a fallback route with disabled continuation receives no tools and cannot execute an unsolicited tool", async () => {
  resetTestRoot();
  const secondaryRequests: Array<Record<string, unknown>> = [];
  let executions = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) return Response.json({ model: String(body.model || "fallback-primary"), stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] });
    if (body.model === "fallback-primary") return Response.json({ error: "temporary outage" }, { status: 503 });
    secondaryRequests.push(body);
    return Response.json({ model: "fallback-secondary", stop_reason: "tool_use", content: [{ type: "tool_use", id: "fallback-write", name: "workspace_apply_operations", input: { idempotency_key: "never", operations: [{ kind: "write", path: "never.txt", content: "never" }] } }] });
  };
  const server = await startTestServer({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  try {
    await registerVerifiedConnection({ baseUrl: server.baseUrl, connectionId: "fallback-primary", protocol: "anthropic-messages", provider: "anthropic-compatible", model: "fallback-primary" });
    await registerVerifiedConnection({ baseUrl: server.baseUrl, connectionId: "fallback-secondary", protocol: "anthropic-messages", provider: "anthropic-compatible", model: "fallback-secondary" });
    recordProviderConnectionVerification("fallback-secondary", {
      status: "verified", tested_at: new Date().toISOString(), detail: "generation only", duration_ms: 1, model: "fallback-secondary",
      capabilities: { generation: true, tool_definitions: true, tool_continuation: false },
      timings: { model_catalog_ms: 1, tool_call_ms: 1, tool_continuation_ms: null },
    });
    const session = createSession({ title: "Fallback disabled continuation", provider_connection_id: "fallback-primary", model: "fallback-primary" });
    const binding = session.metadata.agent_binding_snapshot as Record<string, unknown>;
    binding.model_routing_policy = { routing_mode: "preferred", routing_preference: "balanced", fallback_models: ["fallback-secondary"], allow_model_escalation: true };
    session.metadata.agent_binding_snapshot = binding;
    saveSession(session);
    await assert.rejects(
      () => generateProviderConversationReply({ session, messages: [], fetchImpl: providerFetch, toolExecutor: async () => {
        executions += 1;
        throw new Error("must not execute");
      } }),
      (error: unknown) => (error as { code?: string }).code === "conversation_tool_continuation_unsupported",
    );
    assert.equal(executions, 0);
    assert.equal(secondaryRequests.length, 1);
    assert.equal(secondaryRequests[0]?.tools, undefined);
  } finally {
    await server.close();
  }
});

test("AgentRun status follows the persisted completion contract for final, failed, and blocked Provider turns", async () => {
  resetTestRoot();
  let mode: "final" | "failed" | "blocked" = "final";
  let round = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) return Response.json({ model: "completion-status", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] });
    if (mode === "final") return Response.json({ model: "completion-status", stop_reason: "end_turn", content: [{ type: "text", text: "What output format should I use?" }] });
    round += 1;
    return Response.json(round === 1
      ? { model: "completion-status", stop_reason: "tool_use", content: [{ type: "tool_use", id: `${mode}-tool`, name: "workspace_apply_operations", input: { idempotency_key: mode, operations: [{ kind: "write", path: "result.txt", content: "x" }] } }] }
      : { model: "completion-status", stop_reason: "end_turn", content: [{ type: "text", text: "The request is complete." }] });
  };
  const server = await startTestServer({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  try {
    await registerVerifiedConnection({ baseUrl: server.baseUrl, connectionId: "completion-status", protocol: "anthropic-messages", provider: "anthropic-compatible", model: "completion-status" });
    for (const [nextMode, expectedStatus] of [["final", "completed"], ["failed", "failed"], ["blocked", "waiting_human"]] as const) {
      mode = nextMode;
      round = 0;
      const session = createSession({ title: `Completion ${mode}`, provider_connection_id: "completion-status", model: "completion-status" });
      const reply = await generateProviderConversationReply({
        session,
        messages: [],
        fetchImpl: providerFetch,
        toolExecutor: async ({ call }) => mode === "final"
          ? { tool_call_id: call.id, tool_name: call.name, action_id: "", is_error: false, content: { ok: true } }
          : { tool_call_id: call.id, tool_name: call.name, action_id: `${mode}-action`, is_error: true, content: { ok: false, code: mode === "blocked" ? "workspace_write_not_authorized" : "workspace_write_failed", message: `${mode} result` } },
      });
      assert.equal(reply.evidence.completion_contract.status, nextMode === "final" ? "satisfied" : nextMode === "blocked" ? "blocked" : "incomplete");
      assert.equal(listAgentRuns("default")[0]?.status, expectedStatus);
    }
  } finally {
    await server.close();
  }
});

test("Provider failure marks an automatically activated Skill invocation as failed", async () => {
  resetTestRoot();
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    assert.match(providerInstructionText(body), /Active Skill: artifact-spreadsheet/);
    return new Response(JSON.stringify({ error: "provider unavailable" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await registerVerifiedConnection({
      baseUrl: server.baseUrl,
      connectionId: "skill-provider-failure",
      protocol: "anthropic-messages",
      provider: "anthropic-compatible",
      model: "glm-5.2",
    });
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create an Excel spreadsheet with a release checklist.",
      provider_connection_id: "skill-provider-failure",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const session = getSession(String(created.body.session.session_id));
    assert.ok(session);
    await assert.rejects(
      () => generateProviderConversationReply({
        session,
        messages: listSessionMessages(session.session_id),
        fetchImpl: providerFetch,
      }),
      /HTTP 503/u,
    );
    const invocation = getSkillHost().listInvocations("default", session.session_id)
      .find((item) => item.skill_id === "artifact-spreadsheet");
    assert.ok(invocation);
    assert.equal(invocation.activation_source, "intent");
    assert.equal(invocation?.status, "failed");
    assert.equal(invocation?.verification_status, "failed");
    assert.equal(listSkillEvaluations("default", "artifact-spreadsheet")[0]?.verdict, "failed");
  } finally {
    await server.close();
  }
});

test("automatic Skill activation cannot erase a delegated Web tool ceiling", async () => {
  resetTestRoot();
  const requests: Array<Record<string, unknown>> = [];
  const executed: string[] = [];
  let round = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return Response.json({ model: "glm-5.2", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] });
    }
    requests.push(body);
    round += 1;
    return Response.json(round === 1
      ? { model: "glm-5.2", stop_reason: "tool_use", content: [{ type: "tool_use", id: "web-search", name: "web_search", input: { query: "current browser behavior" } }] }
      : { model: "glm-5.2", stop_reason: "end_turn", content: [{ type: "text", text: "Web research is ready." }] });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await registerVerifiedConnection({
      baseUrl: server.baseUrl,
      connectionId: "skill-web-ceiling",
      protocol: "anthropic-messages",
      provider: "anthropic-compatible",
      model: "glm-5.2",
    });
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Implement the requested code change after researching current browser behavior.",
      provider_connection_id: "skill-web-ceiling",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const session = getSession(String(created.body.session.session_id));
    assert.ok(session);
    const reply = await generateProviderConversationReply({
      session,
      messages: listSessionMessages(session.session_id),
      allowedToolNames: ["web_search", "web_fetch"],
      fetchImpl: providerFetch,
      toolExecutor: async ({ call }) => {
        executed.push(call.name);
        return { tool_call_id: call.id, tool_name: call.name, action_id: "web-search-action", is_error: false, content: { ok: true, results: [] } };
      },
    });
    assert.equal((reply.evidence.projected_tool_names || []).includes("web_search"), true);
    assert.equal((reply.evidence.projected_tool_names || []).includes("web_fetch"), true);
    assert.deepEqual(executed, ["web_search"]);
    assert.equal(getSkillHost().listInvocations("default", session.session_id).some((item) => item.skill_id === "artifact-code"), false);
    const firstRequestTools = requests[0]?.tools as Array<{ name?: string }> | undefined;
    assert.equal(firstRequestTools?.some((tool) => tool.name === "web_search"), true);
  } finally {
    await server.close();
  }
});

test("Conversation Agent converts a natural recurring request into a durable cron schedule", async () => {
  resetTestRoot();
  let round = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({ model: "glm-5.2", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    round += 1;
    return new Response(JSON.stringify(round === 1 ? {
      model: "glm-5.2",
      stop_reason: "tool_use",
      content: [{
        type: "tool_use",
        id: "schedule-create-1",
        name: "schedule_create",
        input: {
          name: "Daily Guangzhou weather",
          prompt: "Summarize Guangzhou weather.",
          cron_expression: "0 9 * * *",
          timezone: "Asia/Shanghai",
          autonomy_mode: "assisted",
        },
      }],
    } : {
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Created the daily schedule with its verified id and next run." }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await registerVerifiedConnection({
      baseUrl: server.baseUrl,
      connectionId: "schedule-agent-provider",
      protocol: "anthropic-messages",
      provider: "anthropic-compatible",
      model: "glm-5.2",
    });
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Every day at 9 AM Shanghai time, summarize Guangzhou weather.",
      provider_connection_id: "schedule-agent-provider",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const session = getSession(String(created.body.session.session_id));
    assert.ok(session);
    const reply = await generateProviderConversationReply({
      session,
      messages: listSessionMessages(session.session_id),
      fetchImpl: providerFetch,
    });
    assert.match(reply.text, /Created the daily schedule/u);
    const schedules = listUserSchedules("default");
    assert.equal(schedules.length, 1);
    assert.equal(schedules[0]?.recurrence.kind, "cron");
    assert.equal(schedules[0]?.recurrence.kind === "cron" ? schedules[0].recurrence.expression : "", "0 9 * * *");
    assert.equal(schedules[0]?.timezone, "Asia/Shanghai");
    assert.ok(schedules[0]?.next_run_at);
  } finally {
    await server.close();
  }
});

test("Conversation Provider preserves Turn fencing identity through its tool executor", async () => {
  resetTestRoot();
  let round = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    round += 1;
    return new Response(JSON.stringify(round === 1 ? {
      model: "glm-5.2",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "turn-fence-tool", name: "system_clock_read", input: {} }],
    } : {
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "The clock evidence is available." }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await registerVerifiedConnection({
      baseUrl: server.baseUrl,
      connectionId: "turn-fence-provider",
      protocol: "anthropic-messages",
      provider: "anthropic-compatible",
      model: "glm-5.2",
    });
    const session = createSession({
      title: "Turn fence propagation",
      provider_connection_id: "turn-fence-provider",
      model: "glm-5.2",
    });
    const controller = new AbortController();
    const turnRequestId = "turn-request-fence-1";
    let executorCalls = 0;
    const reply = await generateProviderConversationReply({
      session,
      messages: [],
      fetchImpl: providerFetch,
      signal: controller.signal,
      turnRequestId,
      toolExecutor: async (toolInput) => {
        executorCalls += 1;
        assert.equal(toolInput.signal, controller.signal);
        assert.equal(toolInput.turnRequestId, turnRequestId);
        return await executeConversationTool(toolInput);
      },
    });
    assert.equal(reply.text, "The clock evidence is available.");
    assert.equal(executorCalls, 1);
    assert.equal(listConversationActions(session.session_id)[0]?.turn_request_id, turnRequestId);
  } finally {
    await server.close();
  }
});

test("Conversation Provider honors a caller tool-round ceiling below the Connection limit", async () => {
  resetTestRoot();
  let round = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({ model: "glm-5.2", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    round += 1;
    return new Response(JSON.stringify(Array.isArray(body.tools) ? {
      model: "glm-5.2",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: `bounded_${round}`, name: "system_clock_read", input: {} }],
      usage: { input_tokens: 4, output_tokens: 2 },
    } : {
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Stopped at the caller budget." }],
      usage: { input_tokens: 6, output_tokens: 6 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  try {
    await registerVerifiedConnection({
      baseUrl: server.baseUrl,
      connectionId: "caller-tool-budget",
      protocol: "anthropic-messages",
      provider: "anthropic-compatible",
      model: "glm-5.2",
    });
    const session = createSession({ title: "Caller tool budget", provider_connection_id: "caller-tool-budget", model: "glm-5.2" });
    const reply = await generateProviderConversationReply({
      session,
      messages: [],
      fetchImpl: providerFetch,
      maxToolRounds: 1,
    });
    assert.equal(reply.text, "Stopped at the caller budget.");
    assert.equal(reply.evidence.tool_rounds, 1);
    assert.equal(reply.evidence.tool_round_limit_reached, true);
    assert.equal(listConversationActions(session.session_id).length, 1);
    assert.equal(round, 2);
  } finally {
    await server.close();
  }
});

test("Conversation Provider caps persisted actions inside a batched tool round", async () => {
  resetTestRoot();
  let round = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (Number(body.max_tokens) === 1) return new Response(JSON.stringify({ model: "glm-5.2", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] }), { status: 200, headers: { "content-type": "application/json" } });
    round += 1;
    return new Response(JSON.stringify(Array.isArray(body.tools) ? {
      model: "glm-5.2",
      stop_reason: "tool_use",
      content: [1, 2, 3].map((index) => ({ type: "tool_use", id: `batched_budget_${index}`, name: "system_clock_read", input: {} })),
      usage: { input_tokens: 4, output_tokens: 3 },
    } : {
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Stopped after the persisted action ceiling." }],
      usage: { input_tokens: 6, output_tokens: 6 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  try {
    await registerVerifiedConnection({ baseUrl: server.baseUrl, connectionId: "caller-action-budget", protocol: "anthropic-messages", provider: "anthropic-compatible", model: "glm-5.2" });
    const session = createSession({ title: "Caller action budget", provider_connection_id: "caller-action-budget", model: "glm-5.2" });
    const reply = await generateProviderConversationReply({ session, messages: [], fetchImpl: providerFetch, maxToolRounds: 3, maxToolCalls: 2 });
    assert.equal(reply.evidence.tool_round_limit_reached, true);
    assert.equal(listConversationActions(session.session_id).length, 2);
    assert.equal(reply.evidence.action_ids.length, 2);
    assert.equal(round, 2);
  } finally {
    await server.close();
  }
});

test("a missing optional Workspace path can complete with successful inspection evidence", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-observation-"));
  let round = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (Number(body.max_tokens) === 1) return new Response(JSON.stringify({ model: "glm-5.2", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] }), { status: 200, headers: { "content-type": "application/json" } });
    round += 1;
    return new Response(JSON.stringify(round === 1 ? {
      model: "glm-5.2",
      stop_reason: "tool_use",
      content: [
        { type: "tool_use", id: "inspect_workspace_root", name: "workspace_list", input: { path: "." } },
        { type: "tool_use", id: "missing_optional_path", name: "workspace_list", input: { path: "web" } },
      ],
      usage: { input_tokens: 4, output_tokens: 2 },
    } : {
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "The optional directory is absent; the requested inspection is complete." }],
      usage: { input_tokens: 6, output_tokens: 8 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  try {
    await registerVerifiedConnection({ baseUrl: server.baseUrl, connectionId: "observation-provider", protocol: "anthropic-messages", provider: "anthropic-compatible", model: "glm-5.2" });
    const session = createSession({ title: "Observe optional path", initial_message: "Inspect the Workspace root and report whether the optional web directory exists.", provider_connection_id: "observation-provider", model: "glm-5.2" });
    registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "observation-test", capabilityId: "observation-capability", rootPath: root, access: "snapshot-read", scope: "session" });
    const reply = await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), fetchImpl: providerFetch });
    assert.equal(reply.evidence.completion_contract.status, "satisfied");
    assert.equal(reply.evidence.completion_contract.failed_action_ids.length, 1);
    const actions = listConversationActions(session.session_id);
    assert.equal(actions.length, 2);
    assert.ok(actions.some((action) => action.status === "succeeded" && action.arguments.path === "."));
    assert.ok(actions.some((action) => action.error_code === "workspace_path_not_found" && action.arguments.path === "web"));
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("optional Workspace absence never bypasses required reads, authorization or terminal evidence", () => {
  const failure: ConversationToolResult = {
    tool_call_id: "missing-path", tool_name: "workspace_list", action_id: "missing-path-action", is_error: true,
    content: { ok: false, code: "workspace_path_not_found", message: "Workspace path does not exist." },
  };
  const inspected: ConversationToolResult = {
    tool_call_id: "root", tool_name: "workspace_list", action_id: "root-action", is_error: false,
    content: { ok: true, path: ".", entries: [] },
  };
  const base: Parameters<typeof completionContractForReply>[0] = {
    text: "The Workspace inspection is complete; the optional web directory is absent.",
    userRequest: "Inspect the Workspace root and report whether the optional web directory exists.",
    finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false,
    toolResults: [inspected, failure],
  };
  assert.equal(isNonBlockingObservationFailure("workspace_list", "workspace_path_not_found"), true);
  assert.equal(completionContractForReply(base).status, "satisfied");
  assert.deepEqual(completionContractForReply(base).failed_action_ids, [failure.action_id]);
  assert.equal(completionContractForReply({ ...base, toolResults: [failure] }).status, "incomplete");
  assert.equal(completionContractForReply({ ...base, requiredToolName: "workspace_list" }).status, "incomplete");
  for (const toolName of ["workspace_read_text", "workspace_search", "agent_task_context_read", "agent_dependency_result_read", "skill_resource_read"]) {
    assert.equal(isNonBlockingObservationFailure(toolName, "workspace_path_not_found"), false, toolName);
    assert.equal(completionContractForReply({ ...base, toolResults: [inspected, { ...failure, tool_name: toolName }] }).status, "incomplete", toolName);
  }
  for (const code of ["workspace_scope_denied", "workspace_path_sensitive", "agent_capability_gap", "capability_permission_denied", "invalid_arguments"]) {
    assert.equal(isNonBlockingObservationFailure("workspace_list", code), false, code);
    assert.notEqual(completionContractForReply({ ...base, toolResults: [inspected, { ...failure, content: { ok: false, code } }] }).status, "satisfied", code);
  }
  for (const overrides of [
    { finishReason: "length" as const },
    { finishReason: "unknown" as const },
    { continuationLimitReached: true },
    { budgetLimitReason: "total_tokens" as const },
  ]) {
    assert.equal(completionContractForReply({ ...base, ...overrides }).status, "incomplete", JSON.stringify(overrides));
  }
});

test("Anthropic Conversation Agent executes a clock tool and automatically resumes to a final answer", async () => {
  resetTestRoot();
  const conversationRequests: Array<Record<string, any>> = [];
  let conversationRound = 0;
  let responseMode: "normal" | "approval_claim" | "tool_loop" | "desktop_retry" = "normal";
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    conversationRequests.push(body);
    conversationRound += 1;
    if (responseMode === "approval_claim") {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "等待执行权限确认后，我将运行命令。" }],
        usage: { input_tokens: 4, output_tokens: 4 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (responseMode === "tool_loop") {
      if (!Array.isArray(body.tools)) {
        return new Response(JSON.stringify({
          model: "glm-5.2",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "I found enough evidence and summarized the result without more tools." }],
          usage: { input_tokens: 6, output_tokens: 8 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: `loop_${conversationRound}`, name: "system_clock_read", input: {} }],
        usage: { input_tokens: 4, output_tokens: 2 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (responseMode === "desktop_retry") {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "tool_use",
        content: [{
          type: "tool_use",
          id: `desktop_retry_${conversationRound}`,
          name: "desktop_application_open",
          input: { application_name: "Test App" },
        }],
        usage: { input_tokens: 4, output_tokens: 2 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (conversationRound === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "tool_use",
        content: [
          { type: "tool_use", id: "tool_clock_1", name: "system_clock_read", input: {} },
          { type: "tool_use", id: "tool_workspace_1", name: "workspace_list", input: {} },
        ],
        usage: { input_tokens: 12, output_tokens: 4 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "The trusted system clock has been read successfully." }],
      usage: { input_tokens: 18, output_tokens: 8 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
    desktopBridgeToken: "desktop-retry-secret",
  });
  try {
    await registerVerifiedConnection({
      baseUrl: server.baseUrl,
      connectionId: "anthropic-tool-loop",
      protocol: "anthropic-messages",
      provider: "anthropic-compatible",
      model: "glm-5.2",
    });
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "What is the current system date?",
      provider_connection_id: "anthropic-tool-loop",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const session = getSession(sessionId);
    assert.ok(session);
    const progress: string[] = [];
    const reply = await generateProviderConversationReply({
      session,
      messages: listSessionMessages(sessionId),
      allowedToolNames: ["system_clock_read"],
      fetchImpl: providerFetch,
      onToolProgress: (event) => {
        progress.push(event.status);
      },
    });
    assert.equal(reply.text, "The trusted system clock has been read successfully.");
    assert.equal(reply.evidence.tool_rounds, 1);
    assert.equal(reply.evidence.action_ids.length, 1);
    assert.ok(reply.evidence.action_ids.every(Boolean));
    assert.deepEqual(progress, ["running", "succeeded"]);
    assert.equal(conversationRequests.length, 2);
    assert.ok(Array.isArray(conversationRequests[0]?.tools));
    assert.equal(conversationRequests[0]?.tools.some((tool: { name: string }) => tool.name === "workspace_list"), false);
    const followUpMessages = conversationRequests[1]?.messages as Array<Record<string, any>>;
    const resultBlock = followUpMessages.flatMap((message) => Array.isArray(message.content) ? message.content : [])
      .find((block) => block.type === "tool_result");
    assert.equal(resultBlock?.tool_use_id, "tool_clock_1");
    assert.match(String(resultBlock?.content || ""), /local_date/);
    const unavailableBlock = followUpMessages.flatMap((message) => Array.isArray(message.content) ? message.content : [])
      .find((block) => block.tool_use_id === "tool_workspace_1");
    assert.match(String(unavailableBlock?.content || ""), /tool_not_allowed/);
    assert.equal(listConversationActions(sessionId)[0]?.status, "succeeded");
    assert.deepEqual(listConversationActions(sessionId).map((action) => action.tool_name), ["system_clock_read"]);

    responseMode = "approval_claim";
    await assert.rejects(
      () => generateProviderConversationReply({
        session,
        messages: listSessionMessages(sessionId),
        fetchImpl: providerFetch,
      }),
      (error: unknown) => (error as { code?: string }).code === "conversation_invalid_approval_claim",
    );

    responseMode = "tool_loop";
    const limitedReply = await generateProviderConversationReply({
      session,
      messages: listSessionMessages(sessionId),
      fetchImpl: providerFetch,
    });
    assert.equal(limitedReply.text, "I found enough evidence and summarized the result without more tools.");
    assert.equal(limitedReply.evidence.tool_rounds, 3);
    assert.equal(limitedReply.evidence.tool_round_limit_reached, true);
    assert.equal(listConversationActions(sessionId).filter((action) => action.tool_call_id.startsWith("loop_")).length, 3);
    assert.equal(conversationRequests.at(-1)?.tools, undefined);
    assert.match(String(conversationRequests.at(-1)?.system || ""), /Execution is paused.*explicit tool budget/i);

    updateSkillWorkspaceProfile("default", { auto_activation: false });
    responseMode = "desktop_retry";
    await assert.rejects(
      () => generateProviderConversationReply({
        session,
        messages: listSessionMessages(sessionId),
        fetchImpl: providerFetch,
        onDesktopCapability: async (request) => {
          const result = await postJson(
            `${server.baseUrl}/api/internal/desktop/sessions/${sessionId}/conversation-actions/${request.action_id}/result`,
            {
              status: "failed",
              code: "desktop_application_not_found",
              application_name: "Test App",
            },
            { authorization: "Bearer desktop-retry-secret" },
          );
          assert.equal(result.status, 200);
        },
      }),
      (error: unknown) => (error as { code?: string }).code === "conversation_desktop_action_limit",
    );
    assert.equal(
      listConversationActions(sessionId).filter((action) => action.tool_call_id.startsWith("desktop_retry_")).length,
      1,
    );
  } finally {
    await server.close();
  }
});

test("Conversation Agent throttles oversized parallel tool batches without failing the long task", async () => {
  resetTestRoot();
  const conversationRequests: Array<Record<string, any>> = [];
  let conversationRound = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    conversationRequests.push(body);
    conversationRound += 1;
    if (conversationRound === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "tool_use",
        content: Array.from({ length: 17 }, (_, index) => ({
          type: "tool_use",
          id: `parallel_clock_${index + 1}`,
          name: "system_clock_read",
          input: {},
        })),
        usage: { input_tokens: 12, output_tokens: 34 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "The bounded batch completed and the task continued." }],
      usage: { input_tokens: 24, output_tokens: 9 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await registerVerifiedConnection({
      baseUrl: server.baseUrl,
      connectionId: "parallel-tool-batch-provider",
      protocol: "anthropic-messages",
      provider: "anthropic-compatible",
      model: "glm-5.2",
    });
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Inspect many independent facts and then finish the task.",
      provider_connection_id: "parallel-tool-batch-provider",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const session = getSession(sessionId);
    assert.ok(session);

    const reply = await generateProviderConversationReply({
      session,
      messages: listSessionMessages(sessionId),
      fetchImpl: providerFetch,
    });

    assert.equal(reply.text, "The bounded batch completed and the task continued.");
    assert.equal(reply.evidence.tool_rounds, 1);
    assert.equal(reply.evidence.action_ids.length, 16);
    assert.equal(listConversationActions(sessionId).length, 16);
    const followUpBlocks = (conversationRequests[1]?.messages as Array<Record<string, any>>)
      .flatMap((message) => Array.isArray(message.content) ? message.content : []);
    assert.equal(followUpBlocks.filter((block) => block.type === "tool_result").length, 17);
    assert.match(
      String(followUpBlocks.find((block) => block.tool_use_id === "parallel_clock_17")?.content || ""),
      /tool_call_batch_limit/u,
    );
  } finally {
    await server.close();
  }
});

test("OpenAI streaming Conversation Agent assembles tool deltas and resumes with a native tool result", async () => {
  resetTestRoot();
  const conversationRequests: Array<Record<string, any>> = [];
  let conversationRound = 0;
  const providerFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/v1/models")) {
      return Response.json({ data: [{ id: "gpt-test" }] });
    }
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (body.stream !== true) {
      return new Response(JSON.stringify({
        model: "gpt-test",
        choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    conversationRequests.push(body);
    conversationRound += 1;
    if (conversationRound === 1) {
      return new Response([
        'data: {"model":"gpt-test","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_host_1","type":"function","function":{"name":"system_host_info","arguments":"{"}}]},"finish_reason":null}]}\n\n',
        'data: {"model":"gpt-test","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":8,"completion_tokens":3}}\n\n',
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response([
      'data: {"model":"gpt-test","choices":[{"delta":{"content":"Host information is available."},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":5}}\n\n',
      "data: [DONE]\n\n",
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await registerVerifiedConnection({
      baseUrl: server.baseUrl,
      connectionId: "openai-tool-loop",
      protocol: "openai-compatible",
      provider: "openai-compatible",
      model: "gpt-test",
    });
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Which operating system is this?",
      provider_connection_id: "openai-tool-loop",
      model: "gpt-test",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const session = getSession(sessionId);
    assert.ok(session);
    const deltas: string[] = [];
    const reply = await streamProviderConversationReply({
      session,
      messages: listSessionMessages(sessionId),
      fetchImpl: providerFetch,
      onDelta: (delta) => {
        deltas.push(delta);
      },
    });
    assert.equal(reply.text, "Host information is available.");
    assert.deepEqual(deltas, ["Host information is available."]);
    assert.equal(reply.evidence.tool_rounds, 1);
    assert.ok(Array.isArray(conversationRequests[0]?.tools));
    const followUpMessages = conversationRequests[1]?.messages as Array<Record<string, any>>;
    assert.equal(followUpMessages.some((message) => message.role === "assistant" && message.tool_calls?.[0]?.id === "call_host_1"), true);
    const toolResult = followUpMessages.find((message) => message.role === "tool");
    assert.equal(toolResult?.tool_call_id, "call_host_1");
    assert.match(String(toolResult?.content || ""), /platform/);
  } finally {
    await server.close();
  }
});

test("general Direct discovers a long-tail tool locally and exposes it only on the next Provider round", async () => {
  resetTestRoot();
  const conversationRequests: Array<Record<string, any>> = [];
  let conversationRound = 0;
  const providerFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/v1/models")) return Response.json({ data: [{ id: "gpt-tool-search" }] });
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (body.stream !== true) {
      return Response.json({
        model: "gpt-tool-search",
        choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    }
    conversationRequests.push(body);
    conversationRound += 1;
    const toolNames = (body.tools || []).map((tool: Record<string, any>) => tool.function?.name);
    if (conversationRound === 1) {
      assert.equal(toolNames.includes("tool_search"), true);
      assert.equal(toolNames.includes("browser_navigate"), false);
      return new Response([
        `data: ${JSON.stringify({ model: "gpt-tool-search", choices: [{ delta: { tool_calls: [{ index: 0, id: "search-browser", type: "function", function: { name: "tool_search", arguments: JSON.stringify({ query: "open browser navigate to a page" }) } }] }, finish_reason: "tool_calls" }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
    assert.equal(toolNames.includes("browser_navigate"), true);
    return new Response([
      `data: ${JSON.stringify({ model: "gpt-tool-search", choices: [{ delta: { content: "The browser navigation capability is now available." }, finish_reason: "stop" }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join(""), { headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  try {
    await registerVerifiedConnection({
      baseUrl: server.baseUrl,
      connectionId: "openai-tool-search",
      protocol: "openai-compatible",
      provider: "openai-compatible",
      model: "gpt-tool-search",
    });
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Help me explore an external application.",
      provider_connection_id: "openai-tool-search",
      model: "gpt-tool-search",
      defer_conversation_reply: true,
    });
    const session = getSession(String(created.body.session.session_id));
    assert.ok(session);
    const reply = await streamProviderConversationReply({
      session,
      messages: listSessionMessages(session.session_id),
      fetchImpl: providerFetch,
      allowedToolNames: new Set(["tool_search"]),
      discoverableToolNames: new Set(["tool_search", "browser_navigate"]),
      onDelta: () => {},
    });
    assert.equal(reply.text, "The browser navigation capability is now available.");
    assert.equal(reply.evidence.projected_tool_names?.includes("browser_navigate"), true);
    assert.equal(conversationRequests.length, 2);
  } finally {
    await server.close();
  }
});

test("Direct tool discovery cannot exceed its ceiling or reveal DAG planning tools", async () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Find an orchestration tool", created_by: "test" });
  const result = await executeConversationTool({
    session,
    call: { id: "search-dag", name: "tool_search", arguments: { query: "propose dag workflow delegate task" } },
    toolSearchAllowedNames: new Set(["tool_search", "browser_navigate"]),
  });
  assert.equal(result.is_error, false);
  const names = (result.content.matches as Array<Record<string, unknown>>).map((item) => item.name);
  assert.equal(names.includes("dag_propose"), false);
  assert.equal(names.includes("delegate_task"), false);
});

test("OpenAI-compatible tool continuation retries a rejected wire format without re-executing tools", async () => {
  resetTestRoot();
  const conversationRequests: Array<Record<string, any>> = [];
  let conversationRound = 0;
  const providerFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/v1/models")) {
      return Response.json({ data: [{ id: "deepseek-compatible" }] });
    }
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (body.stream !== true) {
      return Response.json({
        model: "deepseek-compatible",
        choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    }
    conversationRequests.push(body);
    conversationRound += 1;
    if (conversationRound === 1) {
      return new Response([
        'data: {"model":"deepseek-compatible","choices":[{"delta":{"reasoning_content":"Analyzing the available host tools.","tool_calls":[{"index":0,"id":"call_host_compat","type":"function","function":{"name":"system_host_info","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const assistantToolMessage = (body.messages as Array<Record<string, any>>)
      .find((message) => message.role === "assistant" && Array.isArray(message.tool_calls));
    if (assistantToolMessage?.content === null || body.stream_options) {
      return Response.json({ error: { message: "Upstream error: 400", type: "invalid_request_error" } }, { status: 400 });
    }
    return new Response([
      'data: {"model":"deepseek-compatible","choices":[{"delta":{"content":"Compatibility retry completed."},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await registerVerifiedConnection({
      baseUrl: server.baseUrl,
      connectionId: "openai-tool-compat",
      protocol: "openai-compatible",
      provider: "openai-compatible",
      model: "deepseek-compatible",
    });
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Inspect the host and continue through the compatible tool protocol.",
      provider_connection_id: "openai-tool-compat",
      model: "deepseek-compatible",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const session = getSession(sessionId);
    assert.ok(session);
    let reasoningActivity = 0;
    const reply = await streamProviderConversationReply({
      session,
      messages: listSessionMessages(sessionId),
      fetchImpl: providerFetch,
      onDelta: () => {},
      onReasoningActivity: () => { reasoningActivity += 1; },
    });

    assert.equal(reply.text, "Compatibility retry completed.");
    assert.equal(reply.evidence.provider_compatibility_retries, 1);
    assert.equal(reply.evidence.reasoning_output_characters, "Analyzing the available host tools.".length);
    assert.equal(reasoningActivity, 1, "reasoning activity is surfaced without exposing raw chain-of-thought text");
    assert.equal(reply.evidence.tool_rounds, 1);
    assert.equal(listConversationActions(sessionId).length, 1, "the completed tool is not executed again");
    assert.equal(conversationRequests.length, 3);
    const compatibilityRequest = conversationRequests[2];
    const assistantToolMessage = (compatibilityRequest.messages as Array<Record<string, any>>)
      .find((message) => message.role === "assistant" && Array.isArray(message.tool_calls));
    assert.equal(assistantToolMessage?.reasoning_content, "Analyzing the available host tools.");
    assert.equal(assistantToolMessage?.content, "");
    assert.equal("stream_options" in compatibilityRequest, false);
  } finally {
    await server.close();
  }
});

test("tool-backed Conversation Agent stops naturally without a semantic repair turn", async () => {
  resetTestRoot();
  const conversationRequests: Array<Record<string, any>> = [];
  let conversationRound = 0;
  const providerFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/v1/models")) {
      return Response.json({ data: [{ id: "gpt-test" }] });
    }
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (body.stream !== true) {
      return new Response(JSON.stringify({
        model: "gpt-test",
        choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    conversationRequests.push(body);
    conversationRound += 1;
    if (conversationRound === 1) {
      return new Response([
        'data: {"model":"gpt-test","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_clock","type":"function","function":{"name":"system_clock_read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (conversationRound === 2) {
      return new Response([
        'data: {"model":"gpt-test","choices":[{"delta":{"content":"搜索结果找到了一些信息，让我再搜集一些更多框架的信息。"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response([
      'data: {"model":"gpt-test","choices":[{"delta":{"content":"建议采用持久化状态图，并优先评估 LangGraph、AutoGen 和 CrewAI；生产系统还需要幂等、预算、审批和故障恢复。"},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await registerVerifiedConnection({
      baseUrl: server.baseUrl,
      connectionId: "semantic-finalization-provider",
      protocol: "openai-compatible",
      provider: "openai-compatible",
      model: "gpt-test",
    });
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Read the current UTC clock.",
      provider_connection_id: "semantic-finalization-provider",
      model: "gpt-test",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const session = getSession(sessionId);
    assert.ok(session);
    const reply = await streamProviderConversationReply({
      session,
      messages: listSessionMessages(sessionId),
      fetchImpl: providerFetch,
      onDelta: () => {},
    });
    assert.equal(reply.text, "搜索结果找到了一些信息，让我再搜集一些更多框架的信息。");
    assert.equal(reply.evidence.tool_rounds, 1);
    assert.equal(reply.evidence.semantic_repair_rounds, 0);
    assert.equal(reply.evidence.continuation_rounds, 0);
    assert.equal(conversationRequests.length, 2);
    assert.equal(reply.evidence.completion_contract.status, "satisfied", JSON.stringify(reply.evidence.completion_contract));
  } finally {
    await server.close();
  }
});

test("OpenAI streaming Conversation Agent finalizes without tools when its tool budget is exhausted", async () => {
  resetTestRoot();
  const conversationRequests: Array<Record<string, any>> = [];
  let conversationRound = 0;
  const providerFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/v1/models")) {
      return Response.json({ data: [{ id: "gpt-test" }] });
    }
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (body.stream !== true) {
      return new Response(JSON.stringify({
        model: "gpt-test",
        choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    conversationRequests.push(body);
    conversationRound += 1;
    if (Array.isArray(body.tools)) {
      const toolId = `stream_budget_${conversationRound}`;
      return new Response([
        `data: ${JSON.stringify({
          model: "gpt-test",
          choices: [{
            delta: { tool_calls: [{ index: 0, id: toolId, type: "function", function: { name: "system_clock_read", arguments: "{}" } }] },
            finish_reason: "tool_calls",
          }],
          usage: { prompt_tokens: 8, completion_tokens: 3 },
        })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response([
      `data: ${JSON.stringify({
        model: "gpt-test",
        choices: [{ delta: { content: "Tool research is complete; here is the final answer." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 9 },
      })}\n\n`,
      "data: [DONE]\n\n",
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await registerVerifiedConnection({
      baseUrl: server.baseUrl,
      connectionId: "openai-stream-budget",
      protocol: "openai-compatible",
      provider: "openai-compatible",
      model: "gpt-test",
    });
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Research until the configured tool budget is reached.",
      provider_connection_id: "openai-stream-budget",
      model: "gpt-test",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const session = getSession(sessionId);
    assert.ok(session);
    const deltas: string[] = [];
    const reply = await streamProviderConversationReply({
      session,
      messages: listSessionMessages(sessionId),
      fetchImpl: providerFetch,
      onDelta: (delta) => { deltas.push(delta); },
    });
    assert.equal(reply.text, "Tool research is complete; here is the final answer.");
    assert.deepEqual(deltas, ["Tool research is complete; here is the final answer."]);
    assert.equal(reply.evidence.tool_rounds, 3);
    assert.equal(reply.evidence.tool_round_limit_reached, true);
    assert.equal(conversationRequests.length, 4);
    assert.ok(Array.isArray(conversationRequests[2]?.tools));
    assert.equal(conversationRequests[3]?.tools, undefined);
    assert.match(String(conversationRequests[3]?.messages?.[0]?.content || ""), /Execution is paused.*explicit tool budget/i);
  } finally {
    await server.close();
  }
});

test("Conversation Workspace tools enforce binding, traversal, sensitive-file, symlink, and size boundaries", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-tools-"));
  const outside = path.join(os.tmpdir(), `my-mate-outside-${Date.now()}.txt`);
  fs.writeFileSync(path.join(root, "notes.txt"), "trusted workspace text", "utf-8");
  fs.writeFileSync(path.join(root, ".env"), "SECRET=not-readable", "utf-8");
  fs.writeFileSync(path.join(root, "large.txt"), Buffer.alloc(256 * 1024 + 1, 65));
  fs.writeFileSync(outside, "outside", "utf-8");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outside, path.join(root, "outside-link.txt"), "file");
    symlinkCreated = true;
  } catch {
    // Some Windows environments do not grant symlink creation privileges.
  }
  try {
    const session = createSession({ initial_message: "Inspect files", created_by: "test" });
    registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-test",
      capabilityId: "capability-test",
      rootPath: root,
      access: "snapshot-read",
      scope: "session",
    });
    const run = (call: ConversationToolCall) => executeConversationTool({ session, call });
    const hardware = await run({ id: "hardware-1", name: "system_hardware_info", arguments: {} });
    assert.equal(hardware.is_error, false);
    assert.equal(Number((hardware.content.cpu as Record<string, unknown>)?.logical_processors) > 0, true);
    const storage = await run({ id: "storage-1", name: "system_storage_info", arguments: process.platform === "win32" ? { volume: "C:" } : {} });
    assert.equal(storage.is_error, false);
    const storageVolumes = storage.content.volumes as Array<Record<string, unknown>>;
    assert.equal(storageVolumes.length > 0, true);
    assert.equal(Number(storageVolumes[0]?.total_bytes) > 0, true);
    assert.equal(Number(storageVolumes[0]?.free_bytes) >= 0, true);
    assert.equal("files" in storage.content, false);
    assert.equal("directories" in storage.content, false);
    const recycleBin = await run({ id: "recycle-1", name: "system_recycle_bin_inspect", arguments: { max_items: 0 } });
    assert.equal(typeof recycleBin.content.ok, "boolean");
    const listed = await run({ id: "list-1", name: "workspace_list", arguments: { path: "." } });
    assert.equal(listed.is_error, false);
    assert.doesNotMatch(JSON.stringify(listed.content), new RegExp(root.replaceAll("\\", "\\\\"), "u"));
    assert.equal(JSON.stringify(listed.content).includes(".env"), false);
    const read = await run({ id: "read-1", name: "workspace_read_text", arguments: { path: "notes.txt" } });
    assert.equal(read.content.content, "trusted workspace text");
    const traversal = await run({ id: "read-2", name: "workspace_read_text", arguments: { path: "../outside.txt" } });
    assert.equal(traversal.content.code, "workspace_path_invalid");
    const sensitive = await run({ id: "read-3", name: "workspace_read_text", arguments: { path: ".env" } });
    assert.equal(sensitive.content.code, "workspace_path_sensitive");
    const oversized = await run({ id: "read-4", name: "workspace_read_text", arguments: { path: "large.txt" } });
    assert.equal(oversized.content.code, "workspace_file_too_large");
    if (symlinkCreated) {
      const symlink = await run({ id: "read-5", name: "workspace_read_text", arguments: { path: "outside-link.txt" } });
      assert.equal(symlink.content.code, "workspace_symlink_rejected");
    }
    const webSession = createSession({ initial_message: "Inspect files in web", created_by: "test" });
    const unavailable = await executeConversationTool({
      session: webSession,
      call: { id: "read-web", name: "workspace_list", arguments: {} },
    });
    assert.equal(unavailable.content.code, "workspace_unavailable");
    assert.equal(listConversationActions(session.session_id).filter((action) => action.status === "failed").length >= 3, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
});

test("a fenced Conversation Turn cannot enter a side-effecting Workspace tool", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-fence-"));
  try {
    const session = createSession({ initial_message: "Run a command", created_by: "test" });
    registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-fence-test",
      capabilityId: "capability-fence-test",
      rootPath: root,
      access: "sandbox-write",
      scope: "session",
    });
    const controller = new AbortController();
    controller.abort(Object.assign(new Error("Conversation turn lease was fenced."), {
      code: "conversation_turn_lease_fenced",
    }));
    let invoked = false;
    await assert.rejects(
      executeConversationTool({
        session,
        signal: controller.signal,
        call: {
          id: "fenced-command",
          name: "workspace_run_command",
          arguments: { command: "node", args: ["--version"], idempotency_key: "fenced-command-1" },
        },
        runWorkspaceCommand: async () => {
          invoked = true;
          return { ok: true, exit_code: 0 } as never;
        },
      }),
      (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "conversation_turn_lease_fenced"),
    );
    assert.equal(invoked, false);
    assert.equal(listConversationActions(session.session_id).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a Conversation Turn fenced during a side effect cannot commit the stale tool result", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-midflight-fence-"));
  try {
    const session = createSession({ initial_message: "Run a command", created_by: "test" });
    registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-midflight-fence-test",
      capabilityId: "capability-midflight-fence-test",
      rootPath: root,
      access: "sandbox-write",
      scope: "session",
    });
    const controller = new AbortController();
    let signalCommandStarted!: () => void;
    let finishCommand!: (result: never) => void;
    const commandStarted = new Promise<void>((resolve) => { signalCommandStarted = resolve; });
    const commandResult = new Promise<never>((resolve) => { finishCommand = resolve; });
    const execution = executeConversationTool({
      session,
      signal: controller.signal,
      turnRequestId: "turn-request-midflight-fence",
      call: {
        id: "midflight-fenced-command",
        name: "workspace_run_command",
        arguments: { command: "node", args: ["--version"], idempotency_key: "midflight-fenced-command-1" },
      },
      runWorkspaceCommand: async () => {
        signalCommandStarted();
        return await commandResult;
      },
    });
    await commandStarted;
    controller.abort();
    finishCommand({ ok: true, exit_code: 0 } as never);
    await assert.rejects(execution, (error: unknown) => error instanceof Error && error.name === "AbortError");
    const actions = listConversationActions(session.session_id);
    assert.equal(actions.length, 1);
    assert.equal(actions[0]?.turn_request_id, "turn-request-midflight-fence");
    assert.equal(actions[0]?.status, "running");
    assert.equal(actions[0]?.result, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Desktop privately attests a pending application Action before Conversation can claim success", async () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Open Test App", created_by: "test" });
  const action = markConversationActionPendingApproval(createConversationAction({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    toolCallId: "desktop-call-1",
    toolName: "desktop_application_open",
    arguments: { application_name: "Test App" },
    riskLevel: "T2",
  }));
  const server = await startTestServer({ desktopBridgeToken: "desktop-action-secret" });
  try {
    const unauthorized = await postJson(
      `${server.baseUrl}/api/internal/desktop/sessions/${session.session_id}/conversation-actions/${action.action_id}/result`,
      { status: "succeeded", application_name: "Test App" },
    );
    assert.equal(unauthorized.status, 401);
    const attested = await postJson(
      `${server.baseUrl}/api/internal/desktop/sessions/${session.session_id}/conversation-actions/${action.action_id}/result`,
      { status: "succeeded", application_name: "Test App" },
      { authorization: "Bearer desktop-action-secret" },
    );
    assert.equal(attested.status, 200);
    assert.equal(getConversationAction(session.session_id, action.action_id)?.status, "succeeded");
    assert.equal(getConversationAction(session.session_id, action.action_id)?.result?.desktop_attested, true);
  } finally {
    await server.close();
  }
});

test("Desktop privately attests registered browser capability results", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  host.resetForTests();
  host.discover();
  const session = createSession({ initial_message: "Read example.com", created_by: "test" });
  const action = createConversationAction({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    toolCallId: "browser-call-1",
    toolName: "browser_snapshot",
    arguments: { browser_session_id: "browser-test" },
    riskLevel: "T0",
    executor: "browser",
  });
  const server = await startTestServer({ desktopBridgeToken: "desktop-browser-secret" });
  try {
    const mismatch = await postJson(
      `${server.baseUrl}/api/internal/desktop/sessions/${session.session_id}/conversation-actions/${action.action_id}/result`,
      { status: "succeeded", capability_id: "browser_close", result: { closed: true } },
      { authorization: "Bearer desktop-browser-secret" },
    );
    assert.equal(mismatch.status, 400);
    const attested = await postJson(
      `${server.baseUrl}/api/internal/desktop/sessions/${session.session_id}/conversation-actions/${action.action_id}/result`,
      {
        status: "succeeded",
        capability_id: "browser_snapshot",
        result: { url: "https://example.com/", title: "Example Domain" },
      },
      { authorization: "Bearer desktop-browser-secret" },
    );
    assert.equal(attested.status, 200);
    assert.equal(getConversationAction(session.session_id, action.action_id)?.result?.desktop_attested, true);
    assert.equal(getConversationAction(session.session_id, action.action_id)?.result?.capability_id, "browser_snapshot");
    const toolResult = await executeConversationTool({
      session,
      call: {
        id: "browser-call-2",
        name: "browser_close",
        arguments: { browser_session_id: "browser-session-2" },
      },
      onDesktopCapability: async (request) => {
        assert.equal(request.type, "capability.execute");
        assert.equal(request.executor, "browser");
        const response = await postJson(
          `${server.baseUrl}/api/internal/desktop/sessions/${session.session_id}/conversation-actions/${request.action_id}/result`,
          {
            status: "succeeded",
            capability_id: request.capability_id,
            result: { browser_session_id: "browser-session-2", closed: true },
          },
          { authorization: "Bearer desktop-browser-secret" },
        );
        assert.equal(response.status, 200);
      },
    });
    assert.equal(toolResult.is_error, false);
    assert.equal(toolResult.content.desktop_attested, true);
  } finally {
    await server.close();
    host.resetForTests();
  }
});
