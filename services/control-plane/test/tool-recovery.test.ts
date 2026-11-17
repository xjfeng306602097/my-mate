import assert from "node:assert/strict";
import test from "node:test";
import {
  CapabilityToolError,
  getCapabilityRegistry,
  type CapabilityToolHandler,
  type ToolExecutionPolicyInput,
} from "../src/capability-registry.js";
import {
  claimPendingConversationAction,
  completeConversationAction,
  createConversationAction,
  findConversationActionByIdempotencyKey,
  getConversationAction,
  listConversationActions,
  markConversationActionApproved,
  markConversationActionPendingApproval,
  reconcileConversationAction,
  saveConversationAction,
} from "../src/conversation-action-store.js";
import { createConversationWebTurnState, executeConversationTool } from "../src/conversation-tools.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

test.beforeEach(() => {
  resetTestRoot();
  getCapabilityRegistry().clear();
});
test.after(() => getCapabilityRegistry().clear());

function registerTool(name: string, handler: CapabilityToolHandler, policy: ToolExecutionPolicyInput = {}) {
  return getCapabilityRegistry().registerTool({
    descriptor: {
      capability_id: name, plugin_id: "recovery.test", name, description: "Recovery fixture",
      version: "1", risk_level: "T0", permission_scopes: [], executor: "control-plane", metadata: {},
    },
    input_schema: { type: "object", additionalProperties: true },
    execution_policy: { side_effects: "none", initial_backoff_ms: 0, ...policy },
    handler,
  });
}

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((complete) => { resolve = complete; });
  return { promise, resolve };
}

test("a live action retains ownership through pending approval and executes only after attestation", () => {
  const session = createSession({ initial_message: "Approve a sandbox command" });
  const action = createConversationAction({ workspaceId: "default", sessionId: session.session_id,
    toolCallId: "live-approval", toolName: "workspace_run_command", arguments: { command: "node" }, riskLevel: "T2", executor: "runtime-worker" });
  const pending = markConversationActionPendingApproval(action, { type: "capability.approve",
    capability_id: action.tool_name, executor: "worker", risk_level: "T2", arguments: action.arguments });
  assert.equal(getConversationAction(session.session_id, action.action_id)?.status, "pending_approval");
  markConversationActionApproved(pending);
  assert.equal(getConversationAction(session.session_id, action.action_id)?.status, "running");
  assert.equal(listConversationActions(session.session_id)[0]?.status, "running");
  const completed = completeConversationAction({ action, result: { ok: true, exit_code: 0 } });
  assert.equal(getConversationAction(session.session_id, action.action_id)?.status, "succeeded");
  saveConversationAction({ ...completed, status: "running" });
  assert.equal(getConversationAction(session.session_id, action.action_id)?.status, "unknown");
});

test("approving a recovered pending record does not invent an active execution owner", () => {
  const session = createSession({ initial_message: "Recover an approval" });
  const action = createConversationAction({ workspaceId: "default", sessionId: session.session_id,
    toolCallId: "recovered-approval", toolName: "workspace_run_command", arguments: { command: "node" }, riskLevel: "T2", executor: "runtime-worker" });
  completeConversationAction({ action, result: { ok: true } });
  const recovered = markConversationActionPendingApproval(action, { type: "capability.approve",
    capability_id: action.tool_name, executor: "worker", risk_level: "T2", arguments: action.arguments });
  markConversationActionApproved(recovered);
  assert.equal(getConversationAction(session.session_id, action.action_id)?.status, "unknown");
});

test("pending execution ownership cannot steal a live action or claim an unknown outcome", () => {
  const session = createSession({ initial_message: "Keep one execution owner" });
  const action = createConversationAction({ workspaceId: "default", sessionId: session.session_id,
    toolCallId: "single-owner", toolName: "workspace_run_command", arguments: { command: "node" }, riskLevel: "T2" });
  const pending = markConversationActionPendingApproval(action);
  assert.equal(claimPendingConversationAction(pending), null);
  completeConversationAction({ action, result: { ok: true } });
  const cold = markConversationActionPendingApproval(action);
  assert.ok(claimPendingConversationAction(cold));
  assert.equal(claimPendingConversationAction(cold), null);
  completeConversationAction({ action, result: { ok: true } });
  saveConversationAction({ ...action, status: "running" });
  assert.equal(claimPendingConversationAction(getConversationAction(session.session_id, action.action_id)!), null);
});

test("recovery policy is durable before progress and bounded read attempts share one action", async () => {
  const session = createSession({ initial_message: "read" });
  const actionIds: string[] = [];
  registerTool("recovery_read", ({ action_id: actionId, attempt }) => {
    const action = getConversationAction(session.session_id, actionId!);
    assert.equal(action?.status, "running");
    assert.deepEqual(action?.recovery_policy, {
      side_effects: "none", max_attempts: 2, retryable_error_codes: ["mcp_tool_call_failed"], replay: "reconcile",
    });
    actionIds.push(actionId!);
    if (attempt === 1) throw new CapabilityToolError("mcp_tool_call_failed", "temporary");
    return { ok: true, evidence: "read receipt" };
  }, { max_attempts: 2, retryable_error_codes: ["mcp_tool_call_failed"] });
  const result = await executeConversationTool({
    session, call: { id: "read", name: "recovery_read", arguments: {} },
    onProgress: (progress) => { assert.ok(getConversationAction(session.session_id, progress.action_id)?.recovery_policy); },
  });
  assert.equal(result.is_error, false);
  assert.deepEqual(actionIds, [result.action_id, result.action_id]);
  assert.equal(listConversationActions(session.session_id).length, 1);
});

test("malformed mutation JSON fails before idempotency validation and never invokes its handler", async () => {
  const session = createSession({ initial_message: "write document" });
  let calls = 0;
  registerTool("recovery_json_mutation", () => { calls += 1; return { ok: true }; }, { side_effects: "external_mutation" });
  const result = await executeConversationTool({ session, call: { id: "malformed", name: "recovery_json_mutation", arguments: { _invalid_json: '{"idempotency_key":"document",' } } });
  assert.equal(result.content.code, "invalid_arguments");
  assert.match(String(result.content.message), /No operation was executed/u);
  assert.equal(calls, 0);
  assert.equal(getConversationAction(session.session_id, result.action_id)?.status, "failed");
});

for (const mode of ["throw", "timeout"] as const) test(`mutations never repeat automatically after ${mode}`, async () => {
  const session = createSession({ initial_message: "write" });
  const pending = deferred<Record<string, unknown>>();
  let calls = 0;
  const descriptor = registerTool("recovery_mutation", ({ attempt, idempotency_key: key }) => {
    calls += 1;
    assert.equal(attempt, 1);
    assert.equal(key, "mutation:1");
    if (mode === "timeout") return pending.promise;
    throw new CapabilityToolError("mcp_tool_call_failed", "receipt lost after write");
  }, { side_effects: "external_mutation", max_attempts: 10, timeout_ms: 5 });
  assert.equal(descriptor.execution_policy?.max_attempts, 1);
  const input = { session, call: { id: "write", name: "recovery_mutation", arguments: { idempotency_key: "mutation:1" } } };
  const first = await executeConversationTool(input);
  assert.equal(first.is_error, true);
  assert.equal(first.content.code, mode === "timeout" ? "capability_tool_timeout" : "mcp_tool_call_failed");
  assert.deepEqual(getConversationAction(session.session_id, first.action_id)?.recovery_policy, {
    side_effects: "external_mutation", max_attempts: 1, retryable_error_codes: [], replay: "idempotent_result",
  });
  pending.resolve({ ok: true });
  const replay = await executeConversationTool({ ...input, call: { ...input.call, id: "duplicate" } });
  assert.equal(replay.is_error, true);
  assert.equal(replay.content.original_action_id, first.action_id);
  assert.equal(calls, 1);
  assert.equal(getConversationAction(session.session_id, first.action_id)?.status, "failed");
});

test("hosted and remote mutations receive the same one-attempt policy", () => {
  const descriptor = {
    capability_id: "recovery_hosted", plugin_id: "recovery.test", name: "hosted", description: "mutation",
    version: "1", risk_level: "T0" as const, permission_scopes: [], executor: "mcp" as const, metadata: {},
  };
  const registry = getCapabilityRegistry();
  const hosted = registry.registerHostedTool({ descriptor, input_schema: { type: "object" },
    handler: () => ({ ok: true }), execution_policy: { side_effects: "external_mutation", max_attempts: 10 } });
  const remote = registry.registerRemoteTool({ descriptor: { ...descriptor, capability_id: "recovery_remote", executor: "desktop" },
    input_schema: { type: "object" }, execution_policy: { side_effects: "external_mutation", max_attempts: 10 } });
  assert.equal(hosted.execution_policy?.max_attempts, 1);
  assert.equal(remote.execution_policy?.max_attempts, 1);
});

test("read retries stop at the configured bound and never retry permanent errors", async () => {
  const session = createSession({ initial_message: "read" });
  let transientCalls = 0;
  let permanentCalls = 0;
  registerTool("recovery_bounded", () => { transientCalls += 1; throw new CapabilityToolError("mcp_tool_call_failed", "offline"); },
    { max_attempts: 100 });
  registerTool("recovery_permanent", () => { permanentCalls += 1; throw new CapabilityToolError("capability_permission_denied", "denied"); });
  const registry = getCapabilityRegistry();
  await assert.rejects(registry.executeTool({ toolName: "recovery_bounded", session, arguments: {} }), /offline/);
  await assert.rejects(registry.executeTool({ toolName: "recovery_permanent", session, arguments: {} }), /denied/);
  assert.equal(transientCalls, 10);
  assert.equal(permanentCalls, 1);
});

test("cancellation during a retryable failure prevents the next handler invocation", async () => {
  const session = createSession({ initial_message: "read" });
  const controller = new AbortController();
  const reason = new CapabilityToolError("mcp_tool_call_failed", "cancelled turn");
  let calls = 0;
  registerTool("recovery_cancel", ({ signal }) => {
    assert.equal(signal, controller.signal);
    calls += 1;
    controller.abort(reason);
    throw new CapabilityToolError("mcp_tool_call_failed", "transient");
  }, { max_attempts: 3 });
  await assert.rejects(executeConversationTool({ session, signal: controller.signal,
    call: { id: "cancel", name: "recovery_cancel", arguments: {} } }), (error) => error === reason);
  assert.equal(calls, 1);
  assert.equal(listConversationActions(session.session_id)[0]?.status, "running");
});

test("cancellation while waiting for retry backoff fences the next attempt", async () => {
  const session = createSession({ initial_message: "read" });
  const controller = new AbortController();
  const reason = new Error("cancelled during backoff");
  let calls = 0;
  registerTool("recovery_backoff", () => {
    calls += 1;
    setTimeout(() => controller.abort(reason), 0);
    throw new CapabilityToolError("mcp_tool_call_failed", "transient");
  }, { max_attempts: 3, initial_backoff_ms: 10 });
  await assert.rejects(getCapabilityRegistry().executeTool({ toolName: "recovery_backoff", session, arguments: {},
    signal: controller.signal }), (error) => error === reason);
  assert.equal(calls, 1);
});

test("unknown outcomes remain authoritative through duplicate rejections and explicit reconciliation", async () => {
  const session = createSession({ initial_message: "recover write" });
  let calls = 0;
  registerTool("recovery_unknown", () => { calls += 1; return { ok: true, receipt: "committed" }; },
    { side_effects: "external_mutation" });
  const args = { idempotency_key: "unknown:1" };
  const prior = createConversationAction({ workspaceId: session.workspace_id || "default", sessionId: session.session_id,
    toolCallId: "before-crash", toolName: "recovery_unknown", arguments: args, idempotencyKey: "unknown:1", riskLevel: "T0" });
  saveConversationAction({ ...prior, status: "unknown" });
  for (const id of ["duplicate-1", "duplicate-2"]) {
    const blocked = await executeConversationTool({ session, call: { id, name: "recovery_unknown", arguments: args } });
    assert.equal(blocked.content.code, "idempotency_action_unknown");
    assert.equal(getConversationAction(session.session_id, blocked.action_id)?.idempotency_source_action_id, prior.action_id);
  }
  assert.equal(calls, 0);
  reconcileConversationAction({ action: getConversationAction(session.session_id, prior.action_id)!, outcome: "retry" });
  const retried = await executeConversationTool({ session, call: { id: "authorized-retry", name: "recovery_unknown", arguments: args } });
  const replay = await executeConversationTool({ session, call: { id: "after-retry", name: "recovery_unknown", arguments: args } });
  assert.equal(retried.is_error, false);
  assert.equal(replay.content.original_action_id, retried.action_id);
  assert.equal(calls, 1);
  assert.equal(getConversationAction(session.session_id, prior.action_id)?.result?.reconciliation !== undefined, true);
});

test("concurrent duplicates do not hide the eventual successful receipt", async () => {
  const session = createSession({ initial_message: "write once" });
  const started = deferred<void>();
  const receipt = deferred<Record<string, unknown>>();
  let calls = 0;
  registerTool("recovery_concurrent", () => { calls += 1; started.resolve(); return receipt.promise; },
    { side_effects: "external_mutation" });
  const args = { idempotency_key: "concurrent:1" };
  const original = executeConversationTool({ session, call: { id: "original", name: "recovery_concurrent", arguments: args } });
  await started.promise;
  for (const id of ["duplicate-1", "duplicate-2"]) {
    const blocked = await executeConversationTool({ session, call: { id, name: "recovery_concurrent", arguments: args } });
    assert.equal(blocked.content.code, "idempotency_action_in_progress");
  }
  receipt.resolve({ ok: true, receipt: "committed" });
  const first = await original;
  const replay = await executeConversationTool({ session, call: { id: "replay", name: "recovery_concurrent", arguments: args } });
  assert.equal(replay.is_error, false);
  assert.equal(replay.content.original_action_id, first.action_id);
  assert.equal(calls, 1);
});

test("conflicting and malformed duplicates cannot poison a successful idempotency key", async () => {
  const session = createSession({ initial_message: "write once" });
  let calls = 0;
  registerTool("recovery_conflict", () => { calls += 1; return { ok: true }; }, { side_effects: "external_mutation" });
  const args = { idempotency_key: "conflict:1", value: "original" };
  const first = await executeConversationTool({ session, call: { id: "first", name: "recovery_conflict", arguments: args } });
  for (const id of ["conflict-1", "conflict-2"]) {
    const conflict = await executeConversationTool({ session, call: { id, name: "recovery_conflict", arguments: { ...args, value: "changed" } } });
    assert.equal(conflict.content.code, "idempotency_key_conflict");
  }
  const malformed = await executeConversationTool({ session, call: { id: "malformed", name: "recovery_conflict",
    arguments: { ...args, idempotency_key: `${args.idempotency_key} `.padEnd(161, " ") } } });
  assert.equal(malformed.content.code, "invalid_arguments");
  const replay = await executeConversationTool({ session, call: { id: "replay", name: "recovery_conflict", arguments: args } });
  assert.equal(replay.is_error, false);
  assert.equal(replay.content.original_action_id, first.action_id);
  assert.equal(findConversationActionByIdempotencyKey(session.session_id, "recovery_conflict", "conflict:1")?.action_id, first.action_id);
  assert.equal(calls, 1);
});

test("failed receipts without error codes remain failed when replayed", async () => {
  const session = createSession({ initial_message: "failed write" });
  let calls = 0;
  registerTool("recovery_failed", () => { calls += 1; return { ok: true }; }, { side_effects: "external_mutation" });
  const args = { idempotency_key: "failed:1" };
  const prior = createConversationAction({ workspaceId: session.workspace_id || "default", sessionId: session.session_id,
    toolCallId: "old", toolName: "recovery_failed", arguments: args, idempotencyKey: "failed:1", riskLevel: "T0" });
  saveConversationAction({ ...prior, status: "failed", error_code: null, result: { message: "failed legacy receipt" } });
  for (const id of ["replay-1", "replay-2"]) {
    const result = await executeConversationTool({ session, call: { id, name: "recovery_failed", arguments: args } });
    assert.equal(result.is_error, true);
    assert.equal(getConversationAction(session.session_id, result.action_id)?.status, "failed");
  }
  assert.equal(calls, 0);
});

test("failed web receipts cannot enter the turn cache or checkpoint evidence", async () => {
  const session = createSession({ initial_message: "read page" });
  const state = createConversationWebTurnState();
  let calls = 0;
  registerTool("web_fetch", () => {
    calls += 1;
    return calls === 1
      ? { ok: false, code: "web_request_failed", format: "text", content: "failed page" }
      : { ok: true, format: "text", content: "fresh page" };
  });
  const args = { url: "https://example.test/page" };
  const first = await executeConversationTool({ session, webTurnState: state, call: { id: "failed", name: "web_fetch", arguments: args } });
  assert.equal(first.is_error, true);
  assert.equal(first.content.code, "web_request_failed");
  assert.equal(state.fetched_pages.size, 0);
  const second = await executeConversationTool({ session, webTurnState: state, reusableActionIds: [first.action_id],
    call: { id: "fresh", name: "web_fetch", arguments: args } });
  assert.equal(second.is_error, false);
  assert.equal(second.content.content, "fresh page");
  assert.equal(calls, 2);
});

for (const failure of [{ ok: false, code: "read_failed" }, { isError: true, error_code: "read_failed" }]) {
  test(`structured ${Object.keys(failure)[0]} failure is never a successful action`, async () => {
    const session = createSession({ initial_message: "read" });
    registerTool("recovery_result", () => failure);
    const result = await executeConversationTool({ session, call: { id: "failure", name: "recovery_result", arguments: {} } });
    assert.equal(result.is_error, true);
    assert.equal(result.content.code, "read_failed");
    const action = getConversationAction(session.session_id, result.action_id)!;
    assert.equal(action.status, "failed");
    assert.equal(completeConversationAction({ action, result: failure }).status, "failed");
    saveConversationAction({ ...action, status: "succeeded", error_code: null });
    assert.equal(getConversationAction(session.session_id, action.action_id)?.status, "failed");
  });
}

test("successful legacy read evidence reuses its original action without a new call", async () => {
  const session = createSession({ initial_message: "resume read" });
  const prior = completeConversationAction({ action: createConversationAction({ workspaceId: session.workspace_id || "default",
    sessionId: session.session_id, toolCallId: "old-read", toolName: "system_host_info", arguments: {}, riskLevel: "T0" }),
    result: { ok: true, platform: "checkpoint-host" } });
  assert.equal(prior.recovery_policy?.replay, "checkpoint_read");
  saveConversationAction({ ...prior, recovery_policy: undefined });
  const result = await executeConversationTool({ session, reusableActionIds: [prior.action_id],
    call: { id: "resumed", name: "system_host_info", arguments: {} } });
  assert.equal(result.action_id, prior.action_id);
  assert.equal(result.content.checkpoint_cached_replay, true);
  assert.equal(result.content.platform, "checkpoint-host");
  assert.equal(listConversationActions(session.session_id).length, 1);
});

test("checkpoint reuse checks both the recorded and current mutation policy", async () => {
  const session = createSession({ initial_message: "resume page" });
  const args = { url: "https://example.test/page", idempotency_key: "policy:1" };
  registerTool("web_fetch", () => ({ ok: true }), { side_effects: "external_mutation" });
  const prior = completeConversationAction({ action: createConversationAction({ workspaceId: session.workspace_id || "default",
    sessionId: session.session_id, toolCallId: "old", toolName: "web_fetch", arguments: args, riskLevel: "T0" }),
    result: { ok: true, content: "old mutation result" } });
  getCapabilityRegistry().unregisterPlugin("recovery.test");
  let calls = 0;
  registerTool("web_fetch", () => { calls += 1; return { ok: true, content: "fresh read" }; });
  const fresh = await executeConversationTool({ session, reusableActionIds: [prior.action_id],
    call: { id: "read", name: "web_fetch", arguments: args } });
  assert.equal(fresh.content.content, "fresh read");
  assert.equal(calls, 1);
  getCapabilityRegistry().unregisterPlugin("recovery.test");
  registerTool("web_fetch", () => { calls += 1; return { ok: true, content: "new mutation receipt" }; }, { side_effects: "external_mutation" });
  const mutation = await executeConversationTool({ session, reusableActionIds: [fresh.action_id],
    call: { id: "mutation", name: "web_fetch", arguments: args } });
  assert.equal(mutation.content.checkpoint_cached_replay, undefined);
  assert.equal(mutation.is_error, true);
  assert.equal(mutation.content.code, "idempotency_policy_conflict");
  assert.equal(calls, 1);
  assert.equal(getConversationAction(session.session_id, prior.action_id)?.recovery_policy?.side_effects, "external_mutation");
});

test("undeclared external effects record an unknown policy and never retry automatically", async () => {
  const session = createSession({ initial_message: "external call" });
  const registry = getCapabilityRegistry();
  let calls = 0;
  const descriptor = registry.registerHostedTool({
    descriptor: { capability_id: "recovery_undeclared", plugin_id: "recovery.test", name: "external", description: "undeclared effects",
      version: "1", risk_level: "T0", permission_scopes: [], executor: "mcp", metadata: {} },
    input_schema: { type: "object" }, execution_policy: { max_attempts: 10, initial_backoff_ms: 0 },
    handler: () => { calls += 1; throw new CapabilityToolError("mcp_tool_call_failed", "outcome unknown"); },
  });
  assert.equal(descriptor.execution_policy?.side_effects, "unknown");
  assert.equal(descriptor.execution_policy?.max_attempts, 1);
  const result = await executeConversationTool({ session, call: { id: "external", name: "recovery_undeclared", arguments: {} } });
  assert.equal(result.is_error, true);
  assert.equal(calls, 1);
  assert.deepEqual(getConversationAction(session.session_id, result.action_id)?.recovery_policy, {
    side_effects: "unknown", max_attempts: 1, retryable_error_codes: [], replay: "reconcile",
  });
});

test("tools without a known policy record a conservative recovery contract", async () => {
  const session = createSession({ initial_message: "unknown capability" });
  const result = await executeConversationTool({ session, call: { id: "unknown", name: "missing_tool", arguments: {} } });
  assert.equal(result.is_error, true);
  assert.deepEqual(getConversationAction(session.session_id, result.action_id)?.recovery_policy, {
    side_effects: "unknown", max_attempts: 1, retryable_error_codes: [], replay: "reconcile",
  });
});
