import assert from "node:assert/strict";
import test from "node:test";
import { recordWebInfrastructureFailures, toolsAllowedForRound } from "../src/conversation-provider.js";

test("a single origin's invalid TLS certificate does not close independent Web reads", () => {
  const state = createConversationWebTurnState();
  recordWebInfrastructureFailures(state, [webFailure("web_fetch", "web_tls_certificate_untrusted")]);
  assert.equal(state.budget_exhausted, false);
  assert.equal(state.infrastructure_failures.get("web_tls_certificate_untrusted"), 1);
});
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

test("repeated search infrastructure failures pause search while preserving known-source fetch", () => {
  const state = createConversationWebTurnState();
  recordWebInfrastructureFailures(state, [webFailure("web_search", "web_dns_failed")]);
  assert.equal(state.budget_exhausted, false);
  recordWebInfrastructureFailures(state, [webFailure("web_search", "web_dns_failed")]);
  assert.equal(state.budget_exhausted, false);
  assert.equal(state.infrastructure_failures.get("web_dns_failed"), 2);
  const allowed = toolsAllowedForRound("default", new Set(["web_search", "web_fetch"]), state)!;
  assert.equal(allowed.has("web_search"), false);
  assert.equal(allowed.has("web_fetch"), true);
});

test("successful Web reads and unrelated tool errors do not exhaust the turn", () => {
  const state = createConversationWebTurnState();
  recordWebInfrastructureFailures(state, [webSuccess("web_search"), nonWebFailure("workspace_run_command", "command_failed")]);
  assert.equal(state.budget_exhausted, false);
  assert.equal(state.infrastructure_failures.size, 0);
});

test("a search Fake-IP resolver failure preserves direct source reads", () => {
  const state = createConversationWebTurnState();
  const tools = new Set(["web_search", "web_fetch", "tool_result_read"]);
  recordWebInfrastructureFailures(state, [webFailure("web_search", "web_fake_ip_resolution_failed")]);
  assert.equal(state.budget_exhausted, false);
  assert.equal(toolsAllowedForRound("default", tools, state)!.has("web_fetch"), true);
  recordWebInfrastructureFailures(state, [webFailure("web_search", "web_search_unavailable")]);
  const allowed = toolsAllowedForRound("default", tools, state)!;
  assert.equal(allowed.has("web_search"), false);
  assert.equal(allowed.has("web_fetch"), true);
  assert.equal(allowed.has("tool_result_read"), true);
});

test("a terminal failure bounds the turn even when mixed with successes", () => {
  const state = createConversationWebTurnState();
  recordWebInfrastructureFailures(state, [webSuccess("web_search"), webFailure("web_fetch", "web_url_scheme_blocked")]);
  assert.equal(state.budget_exhausted, true);
  assert.equal(state.infrastructure_failures.get("web_url_scheme_blocked"), 1);
});

test("exhausting one Web class preserves the other classes and existing browser evidence readers", () => {
  // A caller's tool-round budget tightens the research budget, never widens it.
  assert.deepEqual(createConversationWebTurnState(32).limits, createConversationWebTurnState().limits);
  assert.deepEqual(createConversationWebTurnState().limits, { search: 12, fetch: 16, browser: 12 });
  assert.deepEqual(createConversationWebTurnState(4).limits, { search: 4, fetch: 4, browser: 4 });
  const state = createConversationWebTurnState(24);
  const tools = new Set(["web_search", "web_fetch", "browser_navigate", "browser_snapshot", "browser_close", "tool_result_read"]);
  state.exhausted_tools.add("web_search");
  assert.deepEqual([...toolsAllowedForRound("default", tools, state)!], [...tools].filter((tool) => tool !== "web_search"));
  state.exhausted_tools.add("browser_navigate");
  const remaining = toolsAllowedForRound("default", tools, state)!;
  assert.equal(remaining.has("web_fetch"), true);
  assert.equal(remaining.has("browser_snapshot"), true);
  assert.equal(remaining.has("browser_close"), true);
  assert.equal(remaining.has("browser_navigate"), false);
});
