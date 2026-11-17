import assert from "node:assert/strict";
import test from "node:test";
import { runBackgroundMemoryReview, scheduleBackgroundMemoryReview } from "../src/memory-background-review.js";
import { buildAutomaticMemoryRecallContext } from "../src/memory-auto-recall.js";
import { contextEntryFromCore, createRecommendationFeedback, freezeTurnMemoryContext, renderActivatedMemoryContext } from "../src/memory-activation-store.js";
import { listSessionMemoryRecommendations } from "../src/memory-recommendation.js";
import { ensureCoreMemorySnapshot, renderCoreMemorySnapshot } from "../src/memory-snapshot-store.js";
import { createMemory, deleteMemory, getMemory, listMemories, updateMemory } from "../src/memory-store.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { runWithRequestContext } from "../src/request-security.js";
import { resetTestRoot } from "./helpers.js";
import { acquireConversationTurnLease, releaseConversationTurnLease } from "../src/conversation-turn-lease-store.js";

function asOwner<T>(callback: () => T): T {
  return runWithRequestContext({
    schema_version: 1,
    principal: { principal_id: "memory-owner", display_name: "Owner", principal_type: "user" },
    memberships: [{ workspace_id: "default", workspace_name: "Default", role: "owner" }],
    selected_workspace: { workspace_id: "default", workspace_name: "Default", role: "owner" },
    permissions: ["memory.read", "memory.write"], auth_method: "bearer", issued_at: new Date().toISOString(), request_id: "memory-experience",
  }, callback);
}

test("automatic retention skips temporary requests and capability failures, but accepts a short explicit remember", async () => {
  resetTestRoot();
  const session = createSession({ title: "Browser debug", created_by: "memory-owner" });
  for (const text of [
    "我希望这次先检查浏览器标签切换的问题，今天暂时不要修改其他模块。",
    "我希望打开浏览器帮我检查一下这个页面，并给出详细的调试结果。",
    "我偏好这一次先给出计划，明天再修改代码，今天先不执行其他操作。",
    "请始终记住浏览器工具不可用，当前助手没有打开浏览器的能力。",
    "I prefer that you only inspect this task today and temporarily avoid changing any files.",
  ]) {
    const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text } });
    const review = await runBackgroundMemoryReview(session.session_id, { sourceMessageId: message.message_id });
    assert.deepEqual(review.committed_memory_ids, [], text);
    assert.deepEqual(review.candidate_ids, [], text);
  }
  const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "记住：我的时区是北京时间。" } });
  const saved = await runBackgroundMemoryReview(session.session_id, { sourceMessageId: message.message_id });
  assert.equal(saved.committed_memory_ids.length, 1);
  assert.match(getMemory(saved.committed_memory_ids[0]!)!.content, /北京时间/u);
});

test("repeating an explicit preference without its remember prefix does not create another record", async () => {
  resetTestRoot();
  const session = createSession({ title: "Preferences", created_by: "memory-owner" });
  for (const text of ["记住：我偏好所有工程报告使用中文，并保留必要的验证证据。", "我偏好所有工程报告使用中文，并保留必要的验证证据！"]) {
    const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text } });
    await runBackgroundMemoryReview(session.session_id, { sourceMessageId: message.message_id });
  }
  assert.equal(listMemories({ status: "active" }).length, 1);
  deleteMemory(listMemories({ status: "active" })[0]!.memory_id);
  const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "我偏好所有工程报告使用中文，并保留必要的验证证据。" } });
  await runBackgroundMemoryReview(session.session_id, { sourceMessageId: message.message_id });
  assert.equal(listMemories({ status: "active" }).length, 0, "background review cannot resurrect a forgotten preference");
});

test("weak topic overlap cannot recommend or recall a high-importance memory", async () => {
  resetTestRoot();
  const stale = createMemory({ content: "浏览器的历史演示已完成", importance: 1, confidence: 1 });
  const relevant = createMemory({ content: "浏览器标签切换时必须验证用户接管、暂停原因和恢复页面。", kind: "decision" });
  const session = createSession({ title: "浏览器", created_by: "memory-owner" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "浏览器 标签切换 当前错误 复现步骤 开发服务 用户接管 下载验证 暂停原因 调试入口 恢复页面" } });
  const recommendations = listSessionMemoryRecommendations(session);
  assert.equal(recommendations.some((item) => item.memory_id === stale.memory_id), false);
  assert.equal(recommendations.some((item) => item.memory_id === relevant.memory_id), true);
  const recall = await asOwner(() => buildAutomaticMemoryRecallContext(session, listSessionMessages(session.session_id)));
  assert.equal(recall.entries.some((item) => item.memory_id === stale.memory_id), false);
  assert.equal(recall.entries.some((item) => item.memory_id === relevant.memory_id), true);
});

test("a self-contained thanks does not recall the previous task", async () => {
  resetTestRoot();
  createMemory({ content: "Orion release reports need rollback evidence.", kind: "decision" });
  const session = createSession({ title: "Orion release report", created_by: "memory-owner" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Prepare Orion release reports." } });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "谢谢，辛苦了。" } });
  assert.deepEqual(listSessionMemoryRecommendations(session), []);
  const recall = await asOwner(() => buildAutomaticMemoryRecallContext(session, listSessionMessages(session.session_id)));
  assert.equal(recall.text, null);
});

test("core memory is bounded and does not promote task decisions or legacy temporary requests", () => {
  resetTestRoot();
  createMemory({ content: "临时浏览器调试已经完成，明天再检查下载。", kind: "decision" });
  createMemory({ content: "我希望这次先检查浏览器标签，今天暂时不要修改其他模块。", kind: "preference", source: { origin: "background_review" } });
  for (let index = 0; index < 25; index += 1) createMemory({ kind: "preference", content: `用户长期偏好 ${index}：${"工程报告使用简洁中文并提供验证证据。".repeat(8)}` });
  const session = createSession({ title: "New task", created_by: "memory-owner" });
  const core = ensureCoreMemorySnapshot(session);
  const rendered = asOwner(() => renderCoreMemorySnapshot(core))!;
  assert.ok(rendered.length <= 3_000, `core rendered ${rendered.length} characters`);
  assert.doesNotMatch(rendered, /临时浏览器|我希望这次/u);
});

test("a core item is injected once and corrected or forgotten versions cannot survive a frozen retry", () => {
  resetTestRoot();
  const memory = createMemory({ kind: "preference", content: "Always use Chinese for reports." });
  const session = createSession({ title: "Reports", created_by: "memory-owner" });
  const core = ensureCoreMemorySnapshot(session);
  const entry = contextEntryFromCore(core.entries.find((item) => item.memory_id === memory.memory_id)!);
  const input = {
    session, sourceUserMessageId: "turn-1", providerConnectionId: "provider", model: "model",
    coreEntries: [entry], automaticEntries: [{ ...entry, source: "automatic_recall" as const }], prompt: "prompt",
  };
  const frozen = freezeTurnMemoryContext(input);
  assert.equal(frozen.snapshot.entries.filter((item) => item.memory_id === memory.memory_id).length, 1);
  assert.equal(renderActivatedMemoryContext(frozen.snapshot), null);
  updateMemory(memory.memory_id, { content: "Always use English for reports." });
  assert.doesNotMatch(asOwner(() => renderCoreMemorySnapshot(core)) || "", /Chinese/);
  const retry = freezeTurnMemoryContext(input);
  assert.equal(retry.snapshot.entries.some((item) => item.content.includes("Chinese")), false);
  deleteMemory(memory.memory_id);
  assert.equal(asOwner(() => renderCoreMemorySnapshot(core)), null);
  assert.equal(renderActivatedMemoryContext(retry.snapshot), null);
});

test("automatic recall excludes an existing core item and a cached item after forgetting", async () => {
  resetTestRoot();
  const coreMemory = createMemory({ kind: "preference", content: "Atlas reports use Chinese." });
  const session = createSession({ title: "Atlas", created_by: "memory-owner" });
  const projectMemory = createMemory({ kind: "decision", content: "Atlas report acceptance requires rollback evidence." });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Prepare the Atlas report acceptance with rollback evidence." } });
  const first = await asOwner(() => buildAutomaticMemoryRecallContext(session, listSessionMessages(session.session_id)));
  assert.equal(first.entries.some((item) => item.memory_id === coreMemory.memory_id), false);
  assert.equal(first.entries.some((item) => item.memory_id === projectMemory.memory_id), true);
  createRecommendationFeedback({ session, memoryId: projectMemory.memory_id, memoryVersion: projectMemory.version, recommendationId: "irrelevant", action: "not_relevant" });
  const dismissed = await asOwner(() => buildAutomaticMemoryRecallContext(session, listSessionMessages(session.session_id)));
  assert.equal(dismissed.entries.some((item) => item.memory_id === projectMemory.memory_id), false);
  deleteMemory(projectMemory.memory_id);
  const second = await asOwner(() => buildAutomaticMemoryRecallContext(session, listSessionMessages(session.session_id)));
  assert.equal(second.entries.some((item) => item.memory_id === projectMemory.memory_id), false);
});

test("background review waits for a quiet window and retains all user sources in a burst", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const session = createSession({ title: "Quiet review", created_by: "memory-owner" });
  const first = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "我偏好所有工程报告使用中文，并且保留必要的验证证据。" } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: first.message_id });
  assert.equal(listMemories({ status: "active" }).length, 0);
  context.mock.timers.tick(10_000);
  const second = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "我偏好所有设计文档附上简洁的流程图，并保持术语一致。" } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: second.message_id });
  context.mock.timers.tick(10_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(listMemories({ status: "active" }).length, 0);
  context.mock.timers.tick(5_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const memories = listMemories({ status: "active" });
  assert.equal(memories.length, 2);
  assert.ok(memories.some((memory) => memory.source.message_ids.includes(first.message_id)));
  assert.ok(memories.some((memory) => memory.source.message_ids.includes(second.message_id)));
});

test("forgetting invalidates an automatic recall cache without dismissal feedback", async () => {
  resetTestRoot();
  const memory = createMemory({ kind: "decision", content: "Lyra release acceptance requires signed rollback evidence." });
  const session = createSession({ title: "Lyra release", created_by: "memory-owner" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Check Lyra release acceptance and signed rollback evidence." } });
  const before = await asOwner(() => buildAutomaticMemoryRecallContext(session, listSessionMessages(session.session_id)));
  assert.ok(before.entries.some((entry) => entry.memory_id === memory.memory_id));
  deleteMemory(memory.memory_id);
  const after = await asOwner(() => buildAutomaticMemoryRecallContext(session, listSessionMessages(session.session_id)));
  assert.equal(after.entries.some((entry) => entry.memory_id === memory.memory_id), false);
});

test("an explicit remember bypasses an active turn while ordinary retention waits", async (context) => {
  resetTestRoot();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const session = createSession({ title: "Active conversation", created_by: "memory-owner" });
  const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: session.session_id });
  assert.ok(lease);
  const ordinary = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "我偏好所有设计文档附上简洁的流程图，并保持术语一致。" } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: ordinary.message_id });
  context.mock.timers.tick(15_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(listMemories({ status: "active" }).length, 0);
  const explicit = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "记住我的时区是北京时间。" } });
  scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: explicit.message_id });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const immediate = listMemories({ status: "active" });
  assert.equal(immediate.length, 1);
  assert.ok(immediate[0]!.source.message_ids.includes(explicit.message_id));
  releaseConversationTurnLease(lease);
  context.mock.timers.tick(15_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(listMemories({ status: "active" }).length, 2);
});

test("an existing automatic-only frozen snapshot stops rendering corrected and deleted memory", () => {
  resetTestRoot();
  const memory = createMemory({ kind: "decision", content: "Vega release approval requires written rollback evidence." });
  const session = createSession({ title: "Vega release", created_by: "memory-owner" });
  const entry = {
    memory_id: memory.memory_id, memory_version: memory.version, source: "automatic_recall" as const,
    scope_kind: memory.scope_kind, scope_id: memory.scope_id, kind: memory.kind,
    sensitivity: "normal" as const, content: memory.content, content_digest: "vega-evidence",
  };
  const input = {
    session, sourceUserMessageId: "vega-turn", providerConnectionId: "provider", model: "model",
    coreEntries: [], automaticEntries: [entry], prompt: "Check Vega release approval.",
  };
  const original = freezeTurnMemoryContext(input).snapshot;
  assert.match(renderActivatedMemoryContext(original) || "", /written rollback evidence/);
  const corrected = updateMemory(memory.memory_id, { content: "Vega release approval requires signed rollback evidence." });
  assert.ok(corrected);
  assert.equal(renderActivatedMemoryContext(original), null, "rendering the old snapshot must reject the corrected version");
  const current = freezeTurnMemoryContext({ ...input, automaticEntries: [{ ...entry, memory_version: corrected.version, content: corrected.content }] }).snapshot;
  assert.match(renderActivatedMemoryContext(current) || "", /signed rollback evidence/);
  deleteMemory(memory.memory_id);
  assert.equal(renderActivatedMemoryContext(current), null, "rendering the current snapshot must reject a deleted record");
});
