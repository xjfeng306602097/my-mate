import assert from "node:assert/strict";
import test from "node:test";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { completionContractForReply } from "../src/conversation-provider.js";
import { detectConversationFileDeliverableIntent, hasConversationHostCleanupIntent } from "../src/conversation-file-deliverable-intent.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, transitionTaskCheckpoint } from "../src/task-checkpoint-store.js";
import type { ConversationProviderEvidence } from "../src/conversation-provider.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { completeConversationAction, createConversationAction, markConversationActionPendingApproval } from "../src/conversation-action-store.js";
import { resetTestRoot, startTestServer } from "./helpers.js";

test("host deletion and cleanup plan follow-ups are operations, not downloadable file revisions", () => {
  for (const request of [
    "帮我删除电脑里的临时文件",
    "清理 C:\\Users\\test\\AppData\\Local\\Temp 里的垃圾文件",
    "调用 desktop_cleanup_execute，只处理这个隔离目录里的测试文件，如果被拒绝不要删除。",
    "重新清理计划 cleanup_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee，只删除旧文件。",
  ]) {
    assert.equal(hasConversationHostCleanupIntent(request), true);
    assert.equal(detectConversationFileDeliverableIntent(request), null);
  }
  assert.equal(hasConversationHostCleanupIntent("编辑 report.md，删除第二节内容"), false);
  assert.equal(detectConversationFileDeliverableIntent("编辑 report.md，删除第二节内容")?.operation, "modify");
});

test("Windows cleanup is discoverable, destructive and unavailable without an attested Desktop", async () => {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  const plugin = getCapabilityPluginHost().discover().find((item) => item.plugin_id === "desktop.cleanup");
  assert.equal(plugin?.status, "ready");
  assert.equal(getCapabilityRegistry().toolRiskLevel("desktop_cleanup_execute"), "T3");
  assert.equal(getCapabilityRegistry().toolExecutionPolicy("desktop_cleanup_execute")?.max_attempts, 1);
  const session = createSession({ initial_message: "Inspect old temporary files", created_by: "test" });
  const search = await executeConversationTool({ session, call: { id: "find", name: "tool_search", arguments: { query: "本机 C盘 临时文件 清理 删除", limit: 8 } } });
  assert.ok((search.content.matches as Array<{ name: string }>).some((match) => match.name === "desktop_cleanup_scan"));
  const missing = await executeConversationTool({ session, call: { id: "missing-desktop", name: "desktop_cleanup_scan", arguments: {} } });
  assert.equal(missing.is_error, true);
  assert.equal(missing.content.code, "desktop_capability_unavailable");
  const unkeyed = await executeConversationTool({ session, call: { id: "missing-key", name: "desktop_cleanup_execute", arguments: { plan_id: "cleanup_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" } } });
  assert.equal(unkeyed.content.code, "idempotency_key_required");
});

test("Desktop fetches trusted pending cleanup arguments; untrusted clients and terminal actions are rejected", async () => {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const session = createSession({ initial_message: "Clean temporary files", created_by: "test" });
  const action = markConversationActionPendingApproval(createConversationAction({
    sessionId: session.session_id, workspaceId: "default", toolCallId: "cleanup", toolName: "desktop_cleanup_execute", executor: "desktop", riskLevel: "T3",
    arguments: { plan_id: "cleanup_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", idempotency_key: "cleanup-once" },
  }));
  const server = await startTestServer({ desktopBridgeToken: "cleanup-desktop-bridge" });
  const url = `${server.baseUrl}/api/internal/desktop/sessions/${session.session_id}/conversation-actions/${action.action_id}`;
  try {
    assert.equal((await fetch(url)).status, 401);
    const authenticated = await fetch(url, { headers: { Authorization: "Bearer cleanup-desktop-bridge" } });
    assert.equal(authenticated.status, 200);
    const body = await authenticated.json() as Record<string, unknown>;
    assert.equal(body.risk_level, "T3");
    assert.deepEqual(body.arguments, action.arguments);
    completeConversationAction({ action, errorCode: "desktop_cleanup_denied", result: { ok: false, code: "desktop_cleanup_denied" } });
    assert.equal((await fetch(url, { headers: { Authorization: "Bearer cleanup-desktop-bridge" } })).status, 409);
  } finally {
    await server.close();
  }
});

test("declined and expired cleanup is blocked rather than automatically retried or falsely completed", () => {
  for (const code of ["desktop_cleanup_denied", "cleanup_plan_expired", "cleanup_plan_interrupted", "desktop_capability_timeout", "desktop_cleanup_action_invalid"]) {
    const contract = completionContractForReply({
      text: "No files were deleted. A new explicit decision is required.", finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false,
      toolResults: [{ tool_call_id: "cleanup", tool_name: "desktop_cleanup_execute", action_id: "cleanup-action", is_error: true, content: { ok: false, code, message: "No deletion authorization is available." } }],
    });
    assert.equal(contract.status, "blocked");
    assert.equal(contract.auto_resume_eligible, false);
  }
});

test("lightweight session summary carries only the current cleanup blocker and its scoped scan", async () => {
  resetTestRoot();
  const session = createSession({ initial_message: "帮我清理吧" });
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "帮我清理吧" } });
  const planId = "cleanup_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const scan = completeConversationAction({ action: createConversationAction({ sessionId: session.session_id, workspaceId: "default",
    toolCallId: "scan", toolName: "desktop_cleanup_scan", executor: "desktop", riskLevel: "T1", arguments: { target_path: "C:\\temp\\fixture", min_age_hours: 24 } }),
    result: { ok: true, desktop_attested: true, plan_id: planId, candidates: [{ path: "not needed for recovery UI" }] } });
  const failed = completeConversationAction({ action: createConversationAction({ sessionId: session.session_id, workspaceId: "default",
    toolCallId: "timeout", toolName: "desktop_cleanup_execute", executor: "desktop", riskLevel: "T3", arguments: { plan_id: planId } }),
    errorCode: "desktop_capability_timeout", result: { ok: false, code: "desktop_capability_timeout" } });
  completeConversationAction({ action: createConversationAction({ sessionId: session.session_id, workspaceId: "default", toolCallId: "unrelated", toolName: "system_host_info", arguments: {}, riskLevel: "T1" }), result: { ok: true } });
  const contract = { status: "blocked" as const, reason: "Cleanup confirmation expired", successful_action_ids: [scan.action_id], failed_action_ids: [failed.action_id] };
  transitionTaskCheckpoint(beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id }), { status: "waiting_human", reason: "waiting_approval",
    providerEvidence: { action_ids: [scan.action_id, failed.action_id], completion_contract: contract } as ConversationProviderEvidence, completionContract: contract });
  session.status = "waiting_human";
  saveSession(session);
  const server = await startTestServer();
  try {
    const response = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}?include=summary`);
    assert.equal(response.status, 200);
    const body = await response.json() as { conversation_actions: Array<{ action_id: string; arguments: Record<string, unknown>; result: Record<string, unknown> }> };
    assert.deepEqual(body.conversation_actions.map((action) => action.action_id), [scan.action_id, failed.action_id]);
    assert.equal(body.conversation_actions[0].arguments.min_age_hours, 24);
    assert.equal(body.conversation_actions[0].result.plan_id, planId);
    assert.equal(body.conversation_actions[0].result.candidates, undefined);
  } finally { await server.close(); }
});

test("a later attested completion resolves only the same frozen cleanup plan and retains the denied action", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Clean the inspected temporary files", created_by: "test" });
  const planId = "cleanup_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const denied = completeConversationAction({
    action: createConversationAction({ sessionId: session.session_id, workspaceId: "default", toolCallId: "declined", toolName: "desktop_cleanup_execute", executor: "desktop", riskLevel: "T3", arguments: { plan_id: planId, idempotency_key: "rejected" } }),
    errorCode: "desktop_cleanup_denied", result: { ok: false, code: "desktop_cleanup_denied" },
  });
  const successful = (plan: string, attested: boolean, outcome = "completed") => completeConversationAction({
    action: createConversationAction({ sessionId: session.session_id, workspaceId: "default", toolCallId: `approved-${plan}-${attested}-${outcome}`, toolName: "desktop_cleanup_execute", executor: "desktop", riskLevel: "T3", arguments: { plan_id: plan, idempotency_key: "approved" } }),
    result: { ok: true, plan_id: plan, desktop_attested: attested, outcome },
  });
  const failedResult = { tool_call_id: denied.tool_call_id, tool_name: denied.tool_name, action_id: denied.action_id, is_error: true, content: denied.result! };
  const contract = (action: ReturnType<typeof createConversationAction>, reverse = false) => {
    const results = [failedResult, { tool_call_id: action.tool_call_id, tool_name: action.tool_name, action_id: action.action_id, is_error: false, content: action.result! }];
    return completionContractForReply({ session, text: "Deletion confirmed by the Desktop receipt.", finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false, toolResults: reverse ? results.reverse() : results });
  };
  assert.equal(contract(successful("cleanup_ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee", true)).status, "blocked");
  assert.equal(contract(successful(planId, false)).status, "blocked");
  assert.equal(contract(successful(planId, true, "partial")).status, "blocked");
  const completion = successful(planId, true);
  assert.equal(contract(completion, true).status, "blocked");
  const resolved = contract(completion);
  assert.equal(resolved.status, "satisfied");
  assert.ok(resolved.failed_action_ids.includes(denied.action_id));
});

for (const failureCode of ["desktop_cleanup_denied", "desktop_capability_timeout", "tool_execution_failed"]) {
test(`an explicit cleanup follow-up consumes ${failureCode} without skipping execution authorization`, async () => {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const connectionId = "cleanup-follow-up-provider";
  upsertProviderConnection({
    connection_id: connectionId, name: "Cleanup fixture", agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://cleanup.example", models: ["cleanup-model"], default_model: "cleanup-model",
    max_input_tokens: 32768, max_output_tokens: 4096, credential_source: "managed", credential_env: "OPENAI_API_KEY",
    api_key: "test-only-cleanup-key", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connectionId, {
    status: "verified", tested_at: new Date().toISOString(), model: "cleanup-model", detail: "fixture", duration_ms: 0,
    capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
  });
  const planId = "cleanup_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  let approved = false;
  let round = 0;
  let executions = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const request = JSON.parse(String(init?.body || "{}"));
    if (!request.stream) return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }] });
    round += 1;
    const tool = round === 1 ? "tool_search" : "desktop_cleanup_execute";
    const args = round === 1 ? { query: "desktop cleanup delete files", limit: 8 } : { plan_id: planId, idempotency_key: approved ? "approved" : "denied" };
    return Response.json({
      model: "cleanup-model", usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
      choices: [{ finish_reason: round < 3 ? "tool_calls" : "stop", message: round < 3
        ? { role: "assistant", tool_calls: [{ id: `cleanup-${approved}-${round}`, type: "function", function: { name: tool, arguments: JSON.stringify(args) } }] }
        : { role: "assistant", content: approved ? "The Desktop receipt confirms deletion of one inspected old file." : "Desktop confirmation was declined. No files were deleted and no automatic retry will occur." } }],
    });
  };
  const server = await startTestServer({ conversation: {
    fetchImpl: providerFetch,
    toolExecutor: async (input) => {
      if (input.call.name !== "desktop_cleanup_execute") return executeConversationTool(input);
      executions += 1;
      const result = approved
        ? { ok: true, plan_id: planId, desktop_attested: true, outcome: "completed", deleted_count: 1 }
        : { ok: false, code: failureCode, message: "Desktop confirmation was unavailable.", desktop_attested: true };
      const action = completeConversationAction({
        action: createConversationAction({ sessionId: input.session.session_id, workspaceId: "default", toolCallId: input.call.id,
          toolName: input.call.name, executor: "desktop", riskLevel: "T3", arguments: input.call.arguments }),
        result, errorCode: approved ? undefined : failureCode,
      });
      return { tool_call_id: input.call.id, tool_name: input.call.name, action_id: action.action_id, is_error: !approved, content: result };
    },
  } });
  try {
    const session = createSession({ provider_connection_id: connectionId, model: "cleanup-model" });
    const turn = (content: string) => server.app.locals.streamConversationTurn({ sessionId: session.session_id, content, onDelta: () => {} });
    await turn(`现在清理 plan_id=${planId} 的文件，如果被拒绝不要自动重试。`);
    assert.equal(getSession(session.session_id)?.status, "waiting_human");
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.provider_state?.completion_contract.status, "blocked");
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.auto_resume_eligible, false);
    assert.equal(executions, 1);
    approved = true;
    round = 0;
    await turn(`我现在重新明确授权清理同一个冻结计划 ${planId}，请调用 desktop_cleanup_execute，保留 recent-keep.txt，不要自动重试。`);
    assert.equal(executions, 2);
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
    assert.equal(getSession(session.session_id)?.status, "completed");
    assert.equal(getSession(session.session_id)?.metadata.pending_decision, null);
  } finally {
    await server.close();
  }
});
}
