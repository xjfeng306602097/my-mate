import assert from "node:assert/strict";
import test from "node:test";
import { ROLE_PERMISSIONS, type RequestAuthContext } from "@my-mate/shared-types/identity";
import { equivalentMemoryContent } from "../src/memory-equivalence.js";
import { createMemory, deleteMemory, getMemory, listMemories, observeEquivalentMemory } from "../src/memory-store.js";
import { executeMemoryManagement } from "../src/memory-management.js";
import { runBackgroundMemoryReview } from "../src/memory-background-review.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { activeCoreMemoryEntries, ensureCoreMemorySnapshot } from "../src/memory-snapshot-store.js";
import { runWithRequestContext, runWithSystemWorkspaceContext } from "../src/request-security.js";
import { memoryPrincipalId, ownsUserMemory } from "../src/memory-identity.js";
import { resetTestRoot } from "./helpers.js";

const preference = "我偏好所有技术答复默认使用中文，先给一句结论，再给 2 个可执行步骤。";
const paraphrase = "我偏好技术解释用中文，先说结论，再分成两点说明。";

test("style equivalence preserves numbers, language, qualifiers and unknown facts", () => {
  assert.equal(equivalentMemoryContent(preference, paraphrase, "preference"), true);
  for (const changed of [preference.replace("2", "3"), preference.replace("中文", "英文"), `不${preference}`,
    `${paraphrase}只在项目 A 中使用。`, `${paraphrase}必须保留 SQL 语句。`, "我偏好 TypeScript。", "我偏好 JavaScript。"])
    assert.equal(equivalentMemoryContent(preference, changed, "preference"), false, changed);
  assert.equal(equivalentMemoryContent(preference, paraphrase, "fact"), false);
  assert.equal(equivalentMemoryContent("Remember: I prefer concise answers!", "I prefer concise answers.", "preference"), true);
});

test("default Desktop capture, recall and manual MCP management share a principal and multiple sources", async () => {
  resetTestRoot();
  await runWithSystemWorkspaceContext("default", async () => {
    const first = createSession({ title: "Release advice", created_by: "studio-orchestrator" });
    const firstMessage = createSessionMessage({ session_id: first.session_id, role: "user", kind: "text", content: { text: `${preference}怎么发布小功能？` } });
    await runBackgroundMemoryReview(first.session_id, { sourceMessageId: firstMessage.message_id });
    const memory = listMemories()[0]!;
    assert.ok(memory); assert.equal(memory.scope_id, "dev-user");
    const second = createSession({ title: "Idempotency explanation", created_by: "studio-orchestrator" });
    const snapshot = ensureCoreMemorySnapshot(second);
    const secondMessage = createSessionMessage({ session_id: second.session_id, role: "user", kind: "text", content: { text: `${paraphrase}HTTP 幂等性有什么好处？` } });
    const repeat = await runBackgroundMemoryReview(second.session_id, { sourceMessageId: secondMessage.message_id });
    assert.equal(repeat.reason, "duplicate_canonical");
    assert.equal(listMemories().length, 1);
    const current = getMemory(memory.memory_id)!;
    assert.equal(current.content, preference);
    assert.equal(current.source.references?.length, 2);
    assert.equal(current.source.references?.[1]?.title, "Idempotency explanation");
    assert.equal(executeMemoryManagement("memory_search", { query: "中文" }).count, 1);
    assert.equal((executeMemoryManagement("memory_get", { memory_id: memory.memory_id }).memory as typeof memory).version, current.version);
    assert.equal(activeCoreMemoryEntries(snapshot)[0]?.memory_version, current.version, "source-only changes retain the frozen preference");
    await runBackgroundMemoryReview(second.session_id, { sourceMessageId: secondMessage.message_id });
    assert.equal(getMemory(memory.memory_id)?.version, current.version, "replaying the same observation is idempotent");
    deleteMemory(memory.memory_id);
    const third = createSession({ title: "Repeat forgotten style", created_by: "studio-orchestrator" });
    const thirdMessage = createSessionMessage({ session_id: third.session_id, role: "user", kind: "text", content: { text: paraphrase } });
    await runBackgroundMemoryReview(third.session_id, { sourceMessageId: thirdMessage.message_id });
    assert.equal(listMemories().length, 0, "a paraphrase must not resurrect deleted memory");
  });
});

test("legacy local scopes remain manageable without granting aliases to real or other development users", () => {
  resetTestRoot();
  const ids: string[] = [];
  runWithSystemWorkspaceContext("default", () => {
    for (const scope_id of ["studio-orchestrator", "development-user", "unknown"])
      ids.push(createMemory({ content: `Legacy local preference ${scope_id}`, scope_kind: "user", scope_id, sensitivity: "private" }).memory_id);
    assert.equal(memoryPrincipalId(), "dev-user");
    assert.equal(executeMemoryManagement("memory_search", { query: "Legacy local preference", scope_kind: "user", scope_id: "dev-user" }).count, 3);
    for (const memory_id of ids) assert.equal(executeMemoryManagement("memory_get", { memory_id }).ok, true);
  });
  for (const principal_type of ["user", "development"] as const) {
    const principal_id = principal_type === "user" ? "dev-user" : "other-dev-user";
    const member = { workspace_id: "default", workspace_name: "Default", role: "owner" as const };
    const identity: RequestAuthContext = { schema_version: 1, principal: { principal_id, principal_type, display_name: "Test user" },
      memberships: [member], selected_workspace: member, permissions: [...ROLE_PERMISSIONS.owner], auth_method: "bearer", issued_at: new Date().toISOString(), request_id: "privacy" };
    runWithRequestContext(identity, () => {
      assert.equal(ownsUserMemory("studio-orchestrator", principal_id), false);
      assert.equal(executeMemoryManagement("memory_search", { query: "Legacy local preference" }).count, 0);
      assert.throws(() => executeMemoryManagement("memory_get", { memory_id: ids[0] }), /not found/i);
    });
  }
});

test("source conversation titles cannot copy recognized credentials into Memory", () => {
  resetTestRoot();
  const title = ["api", "key"].join("_") + "=" + "x".repeat(24);
  const memory = createMemory({ content: preference, kind: "preference", source: { origin: "background_review", session_id: "first",
    references: [{ session_id: "first", message_ids: [], observed_at: new Date().toISOString(), title }] } });
  assert.equal(memory.source.references?.[0]?.title, null);
  const observed = observeEquivalentMemory(memory, { ...memory.source, session_id: "second",
    references: [{ session_id: "second", message_ids: ["message"], observed_at: new Date().toISOString(), title }] }, "test");
  assert.equal(observed?.source.references?.[1]?.title, null);
  assert.doesNotMatch(JSON.stringify(observed), /x{24}/);
});

test("cleanup merges compatible legacy duplicates' evidence before recoverable deletion", () => {
  resetTestRoot();
  runWithSystemWorkspaceContext("default", () => {
    for (const [index, content] of [preference, paraphrase].entries()) createMemory({ content, kind: "preference", scope_kind: "user", scope_id: index ? "dev-user" : "studio-orchestrator",
      source: { origin: "background_review", session_id: `source-${index}`, message_ids: [`message-${index}`] } });
    const plan = executeMemoryManagement("memory_cleanup", { mode: "duplicates" });
    assert.equal(plan.count, 1);
    const result = executeMemoryManagement("memory_cleanup", { mode: "duplicates", apply: true, plan_token: plan.plan_token });
    assert.equal(result.count, 1);
    assert.equal(listMemories().length, 1);
    assert.equal(listMemories()[0]?.source.references?.length, 2);
    assert.equal(listMemories({ status: "deleted" }).length, 1);
  });
});
