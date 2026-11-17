import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { executeConversationTool } from "../src/conversation-tools.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { createMemory, getMemory } from "../src/memory-store.js";
import { runWithRequestContext } from "../src/request-security.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { resetTestRoot } from "./helpers.js";
import { ROLE_PERMISSIONS, type RequestAuthContext } from "@my-mate/shared-types/identity";

function memoryIdentity(): RequestAuthContext {
  const membership = { workspace_id: "default", workspace_name: "default", role: "owner" as const };
  return { schema_version: 1, principal: { principal_id: "memory-user", display_name: "memory-user", principal_type: "user" },
    memberships: [membership], selected_workspace: membership, permissions: [...ROLE_PERMISSIONS.owner],
    auth_method: "bearer", issued_at: new Date().toISOString(), request_id: randomUUID() };
}

function session(text: string) {
  const result = createSession({ initial_message: text, created_by: "memory-user", autonomy_mode: "assisted" });
  createSessionMessage({ session_id: result.session_id, role: "user", kind: "text", content: { text } });
  return result;
}
const call = (s: ReturnType<typeof session>, args: Record<string, unknown>) =>
  executeConversationTool({ session: s, call: { id: randomUUID(), name: "memory_consolidate", arguments: { ...args, idempotency_key: randomUUID() } } });

test("memory_consolidate tool previews without mutating and applies only on explicit request", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost(), registry = getCapabilityRegistry();
  host.resetForTests(); registry.clear(); host.discover();
  try {
    await runWithRequestContext(memoryIdentity(), async () => {
      const a = createMemory({ content: "Use the release checklist for deployments." });
      const b = createMemory({ content: "Use the release checklist for deployments." });
      const preview = await call(session("看看我的记忆有什么可以改进的。"), {});
      assert.equal(preview.is_error, false, JSON.stringify(preview));
      assert.equal(preview.content.outcome, "preview");
      const plan = preview.content.plan as { plan_token: string; operations: unknown[] };
      assert.match(plan.plan_token, /^[0-9a-f]{64}$/); assert.ok(plan.operations.length >= 1);
      assert.equal(getMemory(a.memory_id)?.status, "active"); assert.equal(getMemory(b.memory_id)?.status, "active");
      const refused = await call(session("帮我看看今天的天气。"), { apply: true, plan, plan_token: plan.plan_token });
      assert.equal(refused.is_error, true); assert.equal(refused.content.code, "memory_explicit_request_required");
      assert.equal(getMemory(a.memory_id)?.status, "active");
      const applied = await call(session("请整理合并重复的记忆。"), { apply: true, plan, plan_token: plan.plan_token });
      assert.equal(applied.is_error, false, JSON.stringify(applied));
      assert.equal(applied.content.outcome, "consolidated");
      assert.deepEqual([a, b].map((m) => getMemory(m.memory_id)!.status).sort(), ["active", "superseded"]);
    });
  } finally { host.resetForTests(); registry.clear(); }
});
