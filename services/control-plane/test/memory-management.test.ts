import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { ROLE_PERMISSIONS, type RequestAuthContext } from "@my-mate/shared-types/identity";
import { executeMemoryManagement } from "../src/memory-management.js";
import { createMemory, deleteMemory, getMemory, updateMemory } from "../src/memory-store.js";
import { runWithRequestContext } from "../src/request-security.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { listConversationActions } from "../src/conversation-action-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import type { AutopilotMode, MemoryRecord, SessionRecord } from "../src/types.js";
import { postJson, resetTestRoot, startTestServer } from "./helpers.js";

export function memoryIdentity(role: "owner" | "viewer" = "owner", principal = "memory-user", workspace = "default"): RequestAuthContext {
  const membership = { workspace_id: workspace, workspace_name: workspace, role };
  return { schema_version: 1, principal: { principal_id: principal, display_name: principal, principal_type: "user" },
    memberships: [membership], selected_workspace: membership, permissions: [...ROLE_PERMISSIONS[role]],
    auth_method: "bearer", issued_at: new Date().toISOString(), request_id: randomUUID() };
}
const asOwner = <T>(fn: () => T) => runWithRequestContext(memoryIdentity(), fn);

test("manual management shares canonical versions, privacy and recoverable cleanup", () => {
  resetTestRoot();
  asOwner(() => {
    const original = createMemory({ content: "User prefers concise TypeScript examples.", scope_kind: "user" });
    const other = createMemory({ content: original.content, scope_kind: "user", scope_id: "someone-else", sensitivity: "private" });
    const restricted = createMemory({ content: original.content, sensitivity: "restricted" });
    const duplicate = createMemory({ content: original.content, scope_kind: "user" });
    assert.throws(() => executeMemoryManagement("memory_get", { memory_id: other.memory_id }), /not found/i);
    assert.throws(() => executeMemoryManagement("memory_forget", { memory_id: restricted.memory_id }), /not found/i);
    const result = executeMemoryManagement("memory_search", { query: "TypeScript examples" }) as { count: number; outcome: string; plan_token: string; deleted_memory_ids: string[] };
    assert.equal(result.count, 2);
    const plan = executeMemoryManagement("memory_cleanup", {}) as { count: number; outcome: string; plan_token: string; deleted_memory_ids: string[] };
    assert.equal(plan.outcome, "preview"); assert.equal(plan.count, 1);
    assert.equal(getMemory(original.memory_id)?.status, "active");
    updateMemory(duplicate.memory_id, { content: "User prefers detailed TypeScript examples.", expected_version: 1 });
    assert.throws(() => executeMemoryManagement("memory_cleanup", { apply: true, plan_token: plan.plan_token }), /plan changed/i);
    assert.throws(() => executeMemoryManagement("memory_update", { memory_id: duplicate.memory_id, content: "stale", expected_version: 1 }), /changed/i);
    assert.equal(getMemory(duplicate.memory_id)?.content, "User prefers detailed TypeScript examples.");
    createMemory({ content: original.content, scope_kind: "user" });
    const fresh = executeMemoryManagement("memory_cleanup", {}) as { count: number; outcome: string; plan_token: string; deleted_memory_ids: string[] };
    const cleaned = executeMemoryManagement("memory_cleanup", { apply: true, plan_token: fresh.plan_token }) as { count: number; outcome: string; plan_token: string; deleted_memory_ids: string[] };
    assert.equal(cleaned.outcome, "cleaned"); assert.equal(cleaned.count, 1);
    const deleted = getMemory(cleaned.deleted_memory_ids[0])!;
    assert.equal(deleted.status, "deleted");
    executeMemoryManagement("memory_restore", { memory_id: deleted.memory_id, expected_version: deleted.version });
    assert.equal(getMemory(deleted.memory_id)?.status, "active");
    assert.equal(getMemory(other.memory_id)?.status, "active");
    assert.equal(getMemory(restricted.memory_id)?.status, "active");
    assert.throws(() => deleteMemory(original.memory_id, "test", 999), /changed/i);
    assert.throws(() => executeMemoryManagement("memory_remember", { content: "private workspace", sensitivity: "private" }), /own user/i);
  });
  runWithRequestContext(memoryIdentity("viewer"), () => {
    assert.equal(executeMemoryManagement("memory_search", { query: "TypeScript examples" }).ok, true);
    assert.throws(() => executeMemoryManagement("memory_remember", { content: "write blocked" }), /write permission/i);
    assert.throws(() => executeMemoryManagement("memory_cleanup", { apply: true, plan_token: "bad" }), /write permission/i);
  });
  runWithRequestContext(memoryIdentity("owner", "memory-user", "other"), () => {
    assert.equal(executeMemoryManagement("memory_search", { query: "TypeScript examples" }).count, 0);
  });
});

test("cleanup preserves different validity/tag scopes and previews expired records without deleting them", () => {
  resetTestRoot();
  asOwner(() => {
    const content = "Use the release checklist for deployments.";
    createMemory({ content });
    createMemory({ content, expires_at: "2099-01-01T00:00:00Z" });
    createMemory({ content, tags: ["production"] });
    const expired = createMemory({ content: "Obsolete deployment preference", expires_at: "2020-01-01T00:00:00Z" });
    assert.equal(executeMemoryManagement("memory_cleanup", {}).count, 0);
    const preview = executeMemoryManagement("memory_cleanup", { mode: "expired" });
    assert.equal(preview.count, 1); assert.equal(getMemory(expired.memory_id)?.status, "active");
    const result = executeMemoryManagement("memory_cleanup", { mode: "expired", apply: true, plan_token: preview.plan_token });
    assert.equal(result.count, 1); assert.equal(getMemory(expired.memory_id)?.status, "deleted");
  });
});

function session(text: string, mode: AutopilotMode = "assisted") {
  const result = createSession({ initial_message: text, created_by: "memory-user", autonomy_mode: mode });
  createSessionMessage({ session_id: result.session_id, role: "user", kind: "text", content: { text } });
  return result;
}
function call(sessionRecord: SessionRecord, name: string, args: Record<string, unknown>) {
  return executeConversationTool({ session: sessionRecord, call: { id: randomUUID(), name,
    arguments: name === "memory_get" ? args : { ...args, idempotency_key: randomUUID() } } });
}

test("Conversation Actions honor explicit edit/forget requests while inferred edits and Review First stay reviewed", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost(), registry = getCapabilityRegistry();
  host.resetForTests(); registry.clear(); host.discover();
  try {
    await asOwner(async () => {
      const memory = createMemory({ content: "User prefers concise answers.", scope_kind: "user" });
      const edit = session("把这条记忆修改成：我喜欢详细回答。");
      const updated = await call(edit, "memory_update", { memory_id: memory.memory_id, content: "User prefers detailed answers.", expected_version: 1 });
      assert.equal(updated.is_error, false, JSON.stringify(updated)); assert.equal(updated.content.outcome, "updated");
      assert.equal(getMemory(memory.memory_id)?.version, 2);
      const stale = await call(edit, "memory_update", { memory_id: memory.memory_id, content: "stale", expected_version: 1 });
      assert.equal(stale.is_error, true); assert.equal(stale.content.code, "memory_version_conflict");
      const inferred = await call(session("Review my previous preferences."), "memory_update", { memory_id: memory.memory_id, content: "inferred correction", expected_version: 2 });
      assert.equal(inferred.content.outcome, "pending_review");
      const reviewed = await call(session("请删除这条记忆。", "review_first"), "memory_forget", { memory_id: memory.memory_id, expected_version: 2 });
      assert.equal(reviewed.content.outcome, "pending_review");
      assert.equal(getMemory(memory.memory_id)?.status, "active");
      const negated = await call(session("不要删除这条记忆。"), "memory_forget", { memory_id: memory.memory_id, expected_version: 2 });
      assert.equal(negated.content.outcome, "pending_review");
      assert.equal(getMemory(memory.memory_id)?.status, "active");
      const forgotten = await call(session("请删除这条 memory。"), "memory_forget", { memory_id: memory.memory_id, expected_version: 2 });
      assert.equal(forgotten.content.outcome, "deleted");
      const restored = await call(session("恢复刚才删除的记忆。"), "memory_restore", { memory_id: memory.memory_id, expected_version: 3 });
      assert.equal(restored.content.outcome, "restored");
      const blocked = await call(session("帮我看看今天的天气。"), "memory_cleanup", { apply: true, plan_token: "0".repeat(64) });
      assert.equal(blocked.is_error, true); assert.equal(blocked.content.code, "memory_explicit_request_required");
      const read = await call(edit, "memory_get", { memory_id: memory.memory_id });
      assert.equal((read.content.memory as MemoryRecord).version, 4);
      createMemory({ content: "User prefers detailed answers.", scope_kind: "user" });
      const cleaning = session("清理重复的记忆。");
      const preview = await call(cleaning, "memory_cleanup", {});
      assert.equal(preview.content.outcome, "preview");
      const applied = await call(cleaning, "memory_cleanup", { apply: true, plan_token: preview.content.plan_token });
      assert.equal(applied.content.outcome, "cleaned"); assert.equal(applied.content.count, 1);
    });
  } finally { host.resetForTests(); registry.clear(); }
});

test("a user HTTP chat edits Memory through a real provider tool loop and returns the canonical receipt", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost(); host.resetForTests(); getCapabilityRegistry().clear(); host.discover();
  const memory = createMemory({ content: "User prefers concise responses." });
  upsertProviderConnection({ connection_id: "memory-chat-fixture", name: "Memory chat fixture", agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["fixture-model"], default_model: "fixture-model",
    credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: randomUUID(), status: "active", metadata: {} });
  recordProviderConnectionVerification("memory-chat-fixture", { status: "verified", tested_at: new Date().toISOString(), model: "fixture-model",
    detail: "synthetic provider", duration_ms: 0, capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
  let rounds = 0;
  const server = await startTestServer({ conversation: { fetchImpl: async (_url, init) => {
    const request = JSON.parse(String(init?.body || "{}")) as { tools?: Array<{ function: { name: string } }> };
    const index = rounds++;
    if (index < 2) {
      const name = index === 0 ? "memory_get" : "memory_update";
      assert.ok(request.tools?.some(tool => tool.function.name === name), `${name} must be exposed to the provider`);
      const args = index === 0 ? { memory_id: memory.memory_id } : { memory_id: memory.memory_id, expected_version: 1,
        content: "User prefers detailed responses.", idempotency_key: "memory-http-edit" };
      return Response.json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: `memory-call-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] });
    }
    return Response.json({ choices: [{ message: { role: "assistant", content: "Memory updated successfully." }, finish_reason: "stop" }] });
  } } });
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, { initial_message: "把这条记忆修改为：我喜欢详细回答。", provider_connection_id: "memory-chat-fixture", model: "fixture-model", autonomy_mode: "assisted" });
    assert.equal(created.status, 201);
    const id = created.body.session.session_id as string;
    assert.ok(rounds >= 3 && rounds < 8, `Unexpected provider loop length: ${rounds}`);
    assert.equal(getMemory(memory.memory_id)?.content, "User prefers detailed responses.");
    assert.equal(getMemory(memory.memory_id)?.version, 2);
    const actions = listConversationActions(id);
    assert.ok(actions.some(action => action.tool_name === "memory_get"));
    assert.ok(actions.some(action => action.tool_name === "memory_update" && action.status === "succeeded"));
    console.log("Memory chat E2E: HTTP user turn → provider memory_get/update → canonical v2 → completed action receipt.");
  } finally { await server.close(); host.resetForTests(); getCapabilityRegistry().clear(); }
});
