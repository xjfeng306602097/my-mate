import assert from "node:assert/strict";
import test from "node:test";
import { completeConversationAction, createConversationAction, listConversationActions, saveConversationAction } from "../src/conversation-action-store.js";
import { generateProviderConversationReply, completionContractForReply, completionContractToolResults, unresolvedCarriedDelegationFailureActionIds } from "../src/conversation-provider.js";
import { configureAgentDagExecutionHandler, executeConversationTool } from "../src/conversation-tools.js";
import { listAgentDags } from "../src/agent-orchestration-store.js";
import { upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot, seedAgentProfile } from "./helpers.js";

for (const variant of ["same-work", "reworded-instructions", "other-work", "missing-city", "execution-failure"] as const) {
  test(`a corrected delegation role resolves only the rejected assignment: ${variant}`, () => {
    resetTestRoot();
    const session = createSession({ title: "Four city research" });
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Research four cities and summarize." } });
    const args = { idempotency_key: "batch-v1", name: "City research", objective: "Compare four cities",
      tasks: ["Guangzhou", "Shenzhen", "Beijing", "Shanghai"].map(name => ({ name, objective: `Research ${name}`, role: "specialist", agent_id: "researcher" })),
      synthesis: { name: "Report", objective: "Summarize all cities", role: "orchestrator", agent_id: "writer" } };
    const failure = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "failed", toolName: "delegate_batch", arguments: args, riskLevel: "T1" }),
      result: { ok: false }, errorCode: variant === "execution-failure" ? "delegation_failed" : "agent_role_binding_mismatch" });
    createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { completion_contract: { failed_action_ids: [failure.action_id] } } });
    const corrected = structuredClone(args);
    corrected.idempotency_key = "batch-v2";
    corrected.synthesis.role = "specialist";
    if (variant === "reworded-instructions") corrected.tasks[1]!.objective += "; do not invent unsupported figures.";
    if (variant === "other-work") corrected.synthesis.objective = "Write an unrelated document";
    if (variant === "missing-city") corrected.tasks.pop();
    const success = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "corrected", toolName: "delegate_batch", arguments: corrected, riskLevel: "T1" }), result: { ok: true, delegated: true, dag_id: "durable-dag", execution: { accepted: true } } });
    const results = [failure, success].map(action => ({ tool_call_id: action.tool_call_id, tool_name: action.tool_name, action_id: action.action_id, is_error: action.status === "failed", content: { ...action.result, code: action.error_code } }));
    const pending = unresolvedCarriedDelegationFailureActionIds(session, listSessionMessages(session.session_id), []);
    const resolved = variant === "same-work" || variant === "reworded-instructions";
    assert.deepEqual(pending, resolved ? [] : [failure.action_id]);
    const contract = completionContractForReply({ session, text: "Delegated work is running.", finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false, orchestrationBoundaryReached: true,
      toolResults: completionContractToolResults(session, results, []),
    });
    assert.equal(contract.status, resolved ? "satisfied" : "incomplete");
  });
}

test("a corrected role binding with a new retry key creates exactly one durable DAG", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "role-retry-provider", name: "Role retry provider", agent_runtime: "codex",
    provider: "test", protocol: "openai-compatible", base_url: "https://fixture.example",
    models: ["role-retry-model"], default_model: "role-retry-model", credential_source: "managed",
    api_key: "test-only", status: "active", metadata: { test_fixture: true },
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), model: "role-retry-model", detail: "test", duration_ms: 0,
    capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
  });
  seedAgentProfile({ profile_id: "default-agent", name: "Main", description: "Main", provider_connection_id: connection.connection_id,
    agent_runtime: "codex", default_skills: [], allowed_tools: ["delegate_batch"], policy_tags: [], status: "active", metadata: {} });
  upsertAgentDefinition({ agentId: "specialist", name: "Specialist", createdBy: "test", version: {
    role: "specialist", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "role-retry-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 8 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  } });
  const session = createSession({ title: "Role correction", provider_connection_id: connection.connection_id, model: "role-retry-model", agent_id: "default-agent" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Process the two supplied notes and synthesize them." } });
  const rejectedArgs = {
    idempotency_key: "retry-v1", name: "Research", objective: "Compare two sources",
    tasks: ["First", "Second"].map((name) => ({ name, objective: `Return the supplied note ${name.toLowerCase()}; do not browse or create files.`, role: "specialist", agent_id: "specialist" })),
    synthesis: { name: "Report", objective: "Synthesize the research", role: "orchestrator", agent_id: "specialist" },
  };
  const rejected = await executeConversationTool({ session, call: { id: "rejected", name: "delegate_batch", arguments: rejectedArgs } });
  assert.equal(rejected.is_error, true);
  assert.equal(rejected.content.code, "agent_role_binding_mismatch");
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { completion_contract: { failed_action_ids: [rejected.action_id] } } });
  const correctedArgs = { ...rejectedArgs, idempotency_key: "retry-v2", synthesis: { ...rejectedArgs.synthesis, role: "specialist" } };
  let round = 0;
  configureAgentDagExecutionHandler(async ({ dagId }) => ({ ok: true, dag_id: dagId, queued: true }));
  try {
    const reply = await generateProviderConversationReply({
      session, messages: listSessionMessages(session.session_id), memoryRecall: false, allowedToolNames: ["delegate_batch"],
      fetchImpl: async () => {
        round += 1;
        const message = round === 1
          ? { role: "assistant", content: "", tool_calls: [{ id: "corrected", type: "function", function: { name: "delegate_batch", arguments: JSON.stringify(correctedArgs) } }] }
          : { role: "assistant", content: "The corrected research batch is running." };
        return Response.json({ model: "role-retry-model", choices: [{ message, finish_reason: round === 1 ? "tool_calls" : "stop" }] });
      },
    });
    assert.equal(reply.evidence.completion_contract.status, "satisfied");
    assert.equal(listAgentDags("default", session.session_id).length, 1);
    assert.equal(listConversationActions(session.session_id).filter((action) => action.tool_name === "delegate_batch" && action.status === "succeeded").length, 1);
  } finally {
    configureAgentDagExecutionHandler(null);
  }
});

for (const receipt of ["prior-success", "later-ok-false", "later-empty-dag"] as const) {
  test(`a matching ${receipt} delegation action cannot erase a real failure`, () => {
    resetTestRoot();
    const session = createSession({ title: "Delegation failure ordering" });
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Delegate this batch." } });
    const args = { idempotency_key: "same-retry-key", name: "Batch", objective: "Complete the batch", tasks: [], synthesis: {} };
    completeConversationAction({
      action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "later", toolName: "delegate_batch", arguments: args, riskLevel: "T1" }),
      result: { ok: false, message: "The durable dispatch failed." }, errorCode: "delegation_failed",
    });
    const purportedSuccess = completeConversationAction({
      action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "success", toolName: "delegate_batch", arguments: args, riskLevel: "T1" }),
      result: receipt === "later-ok-false" ? { ok: false, delegated: false } : receipt === "later-empty-dag" ? { ok: true, delegated: true, dag_id: " " } : { ok: true, delegated: true, dag_id: "agent_dag_prior" },
    });
    if (receipt === "prior-success") {
      completeConversationAction({
        action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "later-again", toolName: "delegate_batch", arguments: args, riskLevel: "T1" }),
        result: { ok: false, message: "The later durable dispatch failed." }, errorCode: "delegation_failed",
      });
    }
    const terminalFailure = [...listConversationActions(session.session_id)].reverse().find((action) => action.status === "failed")!;
    createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { completion_contract: { failed_action_ids: [terminalFailure.action_id] } } });
    const pending = unresolvedCarriedDelegationFailureActionIds(session, listSessionMessages(session.session_id), []);
    assert.deepEqual(pending, [terminalFailure.action_id]);
    const currentTurnResults = [terminalFailure, purportedSuccess].map((action) => ({ tool_call_id: action.tool_call_id, tool_name: action.tool_name, action_id: action.action_id,
      is_error: action.status === "failed", content: { ...action.result, code: action.error_code } }));
    const contract = completionContractForReply({ session, text: "Delegation completed.", finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false,
      priorUnresolvedDelegationFailureActionIds: pending, toolResults: completionContractToolResults(session, currentTurnResults, pending),
    });
    assert.equal(contract.status, "incomplete");
    assert.deepEqual(contract.failed_action_ids, [terminalFailure.action_id]);
  });
}

test("same-millisecond retry ordering uses sortable Action IDs after a valid DAG receipt", () => {
  resetTestRoot();
  const session = createSession({ title: "Same millisecond retry" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Delegate this batch." } });
  const args = { idempotency_key: "same-millisecond", name: "Batch", objective: "Complete the batch", tasks: [], synthesis: {} };
  const failure = completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "failed", toolName: "delegate_batch", arguments: args, riskLevel: "T1" }),
    result: { ok: false }, errorCode: "delegation_failed",
  });
  const success = completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "retry", toolName: "delegate_batch", arguments: args, riskLevel: "T1" }),
    result: { ok: true, delegated: true, dag_id: "agent_dag_same_millisecond" },
  });
  const sameMillisecond = success.completed_at!;
  saveConversationAction({ ...failure, created_at: sameMillisecond, completed_at: sameMillisecond, updated_at: sameMillisecond });
  saveConversationAction({ ...success, created_at: sameMillisecond, completed_at: sameMillisecond, updated_at: sameMillisecond });
  assert.ok(success.action_id > failure.action_id);
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { completion_contract: { failed_action_ids: [failure.action_id] } } });
  assert.deepEqual(unresolvedCarriedDelegationFailureActionIds(session, listSessionMessages(session.session_id), []), []);
});
