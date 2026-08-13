import assert from "node:assert/strict";
import test from "node:test";
import { recordWebInfrastructureFailures } from "../src/conversation-provider.js";
import { createConversationWebTurnState, type ConversationToolResult } from "../src/conversation-tools.js";

function webFailure(toolName: "web_search" | "web_fetch", code: string): ConversationToolResult {
  return { tool_call_id: "call", tool_name: toolName, action_id: "", is_error: true, content: { code } };
}

function webSuccess(toolName: "web_search" | "web_fetch"): ConversationToolResult {
  return { tool_call_id: "call", tool_name: toolName, action_id: "", is_error: false, content: { ok: true } };
}

function nonWebFailure(toolName: string, code: string): ConversationToolResult {
  return { tool_call_id: "call", tool_name: toolName, action_id: "", is_error: true, content: { code } };
}

test("one terminal Web infrastructure failure exhausts the turn budget", () => {
  const state = createConversationWebTurnState();
  recordWebInfrastructureFailures(state, [webFailure("web_fetch", "web_url_private_blocked")]);
  assert.equal(state.budget_exhausted, true);
  assert.equal(state.infrastructure_failures.get("web_url_private_blocked"), 1);
});

test("repeated same-class transient Web failures exhaust the turn budget", () => {
  const state = createConversationWebTurnState();
  recordWebInfrastructureFailures(state, [webFailure("web_search", "web_dns_failed")]);
  assert.equal(state.budget_exhausted, false);
  recordWebInfrastructureFailures(state, [webFailure("web_search", "web_dns_failed")]);
  assert.equal(state.budget_exhausted, true);
  assert.equal(state.infrastructure_failures.get("web_dns_failed"), 2);
});

test("successful Web reads and unrelated tool errors do not exhaust the turn", () => {
  const state = createConversationWebTurnState();
  recordWebInfrastructureFailures(state, [webSuccess("web_search"), nonWebFailure("workspace_run_command", "command_failed")]);
  assert.equal(state.budget_exhausted, false);
  assert.equal(state.infrastructure_failures.size, 0);
});

test("a terminal failure bounds the turn even when mixed with successes", () => {
  const state = createConversationWebTurnState();
  recordWebInfrastructureFailures(state, [webSuccess("web_search"), webFailure("web_fetch", "web_url_scheme_blocked")]);
  assert.equal(state.budget_exhausted, true);
  assert.equal(state.infrastructure_failures.get("web_url_scheme_blocked"), 1);
});
