import assert from "node:assert/strict";
import test from "node:test";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { completionContractForReply, completionContractToolResults, unresolvedCarriedDelegationFailureActionIds } from "../src/conversation-provider.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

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
