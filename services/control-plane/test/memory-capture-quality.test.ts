import assert from "node:assert/strict";
import test from "node:test";
import { runBackgroundMemoryReview } from "../src/memory-background-review.js";
import { feedbackSentenceKind, sensitiveTopicText, trivialMemoryMessage } from "../src/memory-content-policy.js";
import { getMemorySettings, updateMemorySettings } from "../src/memory-settings-store.js";
import { createMemory, getMemory, listAllMemories, listMemoryCandidates } from "../src/memory-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { extractModelMemoryProposals } from "../src/memory-intelligence.js";
import { saveTaskWorkspace } from "../src/task-workspace-store.js";
import { resetTestRoot } from "./helpers.js";

function configureHybrid(): void {
  const connection = upsertProviderConnection({
    connection_id: "cq-intelligence", name: "CQ", agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://memory.example", models: ["memory-test"], default_model: "memory-test",
    api_key: "memory-test-secret", credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: "2026-07-16T00:00:00.000Z", detail: "ok", duration_ms: 1, model: "memory-test",
  });
  updateMemorySettings({ intelligence: { extraction_mode: "hybrid", provider_connection_id: connection.connection_id, model: "memory-test", min_confidence: 0.7 } });
}

function turn(userText: string, assistantText?: string) {
  const session = createSession({ title: "capture quality", created_by: "cq-owner" });
  if (assistantText) createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: assistantText } });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: userText } });
  return session;
}

function modelFetch(memories: unknown[], calls: string[] = []): typeof fetch {
  return async (_url, init) => {
    calls.push(String(init?.body || ""));
    return new Response(JSON.stringify({
      id: "cq", model: "memory-test",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ memories }) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
}

for (const operation of ["create", "update"] as const) test(`equivalent hybrid ${operation} retains one memory and adds the new source`, async () => {
  resetTestRoot(); configureHybrid();
  const original = createMemory({ scope_kind: "user", scope_id: "cq-owner", kind: "preference", content: "我偏好技术回答使用中文，先给结论。" })!;
  const session = turn("以后所有技术回答默认用中文，开头先说结论。");
  const review = await runBackgroundMemoryReview(session.session_id, { fetchImpl: modelFetch([{
    operation, target_memory_id: operation === "update" ? original.memory_id : null,
    scope_kind: "user", kind: "preference", content: "技术解释默认使用中文，首先给结论。", confidence: 0.95, sensitivity: "normal",
  }]) });
  assert.equal(review.reason, "duplicate_canonical");
  assert.equal(listAllMemories({ status: "active" }).length, 1);
  assert.equal(review.candidate_ids.length, 0);
  assert.ok(getMemory(original.memory_id)!.source.references?.some(reference => reference.session_id === session.session_id));
});

test("lexically similar opposite preferences cannot become an inferred update", async () => {
  resetTestRoot(); configureHybrid();
  const original = createMemory({ scope_kind: "user", scope_id: "cq-owner", kind: "preference", content: "我默认希望所有技术回答都使用中文，先给结论，再给三个步骤。" })!;
  const session = turn("以后所有技术回答都不要使用中文，其他格式沿用。");
  const extracted = await extractModelMemoryProposals({ session, fetchImpl: modelFetch([{
    operation: "create", scope_kind: "user", kind: "preference", content: "我默认希望所有技术回答都不使用中文，先给结论，再给三个步骤。", confidence: 0.95,
  }]) });
  assert.equal(extracted!.proposals[0]!.operation, "create");
  assert.equal(extracted!.proposals[0]!.target_memory_id, null);
  assert.equal(getMemory(original.memory_id)!.content, original.content);
});

const feedbackProposal = {
  operation: "create", target_memory_id: null, scope_kind: "user", kind: "feedback",
  content: "Do not mock the database in integration tests; mocks hid a migration failure.",
  confidence: 0.9, importance: 0.7, sensitivity: "normal", tags: [], rationale: "correction",
};

test("hybrid extraction respects scope switches, record eligibility and the requested scope", async () => {
  resetTestRoot();
  configureHybrid();
  const session = turn("For future releases this project uses the stable deployment channel.");
  const now = new Date().toISOString();
  saveTaskWorkspace({ task_workspace_id: "capture-scope", workspace_id: "default", session_id: session.session_id,
    project_id: "capture-project", binding_id: "capture-binding", output_relative_path: "outputs", status: "active",
    created_at: now, updated_at: now, archived_at: null, metadata: {} });
  const project = createMemory({ scope_kind: "project", scope_id: "capture-project", kind: "decision", content: "PROJECT_SCOPE_CANARY" })!;
  createMemory({ scope_kind: "project", scope_id: "other-project", kind: "decision", content: "OTHER_PROJECT_CANARY" });
  createMemory({ scope_kind: "workspace", kind: "fact", content: "RESTRICTED_CANARY", sensitivity: "restricted" });
  createMemory({ scope_kind: "workspace", kind: "fact", content: "EXPIRED_CANARY", expires_at: "2020-01-01T00:00:00.000Z" });
  createMemory({ scope_kind: "user", scope_id: "cq-owner", kind: "preference", content: "VISIBLE_USER_CANARY" });
  updateMemorySettings({ scope_policy: { project_memory_enabled: false, agent_memory_enabled: false } });
  const calls: string[] = [];
  const proposals = [
    { ...feedbackProposal, scope_kind: "project" },
    { ...feedbackProposal, scope_kind: "agent" },
    { ...feedbackProposal, operation: "update", target_memory_id: project.memory_id, scope_kind: "user" },
  ];
  const disabled = await extractModelMemoryProposals({ session, fetchImpl: modelFetch(proposals, calls) });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /VISIBLE_USER_CANARY/);
  for (const marker of ["PROJECT_SCOPE_CANARY", "OTHER_PROJECT_CANARY", "RESTRICTED_CANARY", "EXPIRED_CANARY"]) {
    assert.equal(calls[0]!.includes(marker), false, `${marker} must not reach the extraction provider`);
  }
  assert.deepEqual(disabled?.proposals, [], "disabled scopes must never widen into the user profile");
  updateMemorySettings({ scope_policy: { project_memory_enabled: true } });
  const enabled = await extractModelMemoryProposals({ session, fetchImpl: modelFetch([proposals[0]], calls) });
  assert.match(calls[1]!, /PROJECT_SCOPE_CANARY/);
  assert.equal(calls[1]!.includes("OTHER_PROJECT_CANARY"), false);
  assert.equal(enabled?.proposals[0]?.scope_kind, "project");
  assert.equal(enabled?.proposals[0]?.scope_id, "capture-project");
});

test("hybrid mode calls the model without a regex hit and skips trivial messages", async () => {
  resetTestRoot();
  configureHybrid();
  const calls: string[] = [];
  const session = turn("No, don't mock the database in the integration tests, they hid a broken migration last quarter.");
  const review = await runBackgroundMemoryReview(session.session_id, { fetchImpl: modelFetch([feedbackProposal], calls) });
  assert.equal(calls.length, 1);
  assert.equal(review.extractor, "model");
  assert.equal(review.candidate_ids.length + review.committed_memory_ids.length, 1);
  const trivial = turn("好的，谢谢你的帮助，辛苦了！");
  const skipped = await runBackgroundMemoryReview(trivial.session_id, { fetchImpl: modelFetch([feedbackProposal], calls) });
  assert.equal(calls.length, 1);
  assert.ok(["no_durable_memory", "insufficient_event_content"].includes(skipped.reason || ""));
  assert.equal(trivialMemoryMessage("ok thanks"), true);
});

test("model extractor receives the previous assistant reply as labeled context", async () => {
  resetTestRoot();
  configureHybrid();
  const calls: string[] = [];
  const session = turn("对，就这样做，以后所有迁移都先在影子库验证。", "I will run the migration in a shadow database first, ZEBRA-MARKER.");
  await runBackgroundMemoryReview(session.session_id, { fetchImpl: modelFetch([], calls) });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /PREVIOUS_ASSISTANT_REPLY/);
  assert.match(calls[0]!, /ZEBRA-MARKER/);
  assert.match(calls[0]!, /never store its content as a user fact/);
});

test("deterministic mode captures corrections and confirmations as feedback", async () => {
  resetTestRoot();
  assert.equal(feedbackSentenceKind("不对，应该用 pnpm 而不是 npm"), "correction");
  assert.equal(feedbackSentenceKind("Yes, keep doing it this way for every release"), "confirmation");
  assert.equal(feedbackSentenceKind("No problem, thanks"), null);
  const session = turn("不对，应该用 pnpm 而不是 npm 来管理依赖，因为 workspace 协议更稳定。");
  const review = await runBackgroundMemoryReview(session.session_id);
  assert.equal(review.extractor, "deterministic");
  const kinds = [
    ...listMemoryCandidates("pending").map((candidate) => candidate.proposed_memory?.kind),
    ...listAllMemories({ status: "all" }).map((memory) => memory.kind),
  ];
  assert.ok(kinds.includes("feedback"));
});

for (const text of ["我在做产品汇报，习惯先用中文给结论，再给简洁的要点。", "我看技术建议时喜欢中文先讲结论，然后列几个简洁要点。"]) test(`default capture recognizes a contextual first-person preference: ${text}`, async () => {
  resetTestRoot();
  const session = turn(text);
  const review = await runBackgroundMemoryReview(session.session_id);
  assert.ok(review.committed_memory_ids.length + review.candidate_ids.length > 0);
  const captured = [...listAllMemories({ status: "all" }).map(memory => memory.content), ...listMemoryCandidates("pending").map(candidate => candidate.proposed_memory?.content)];
  assert.ok(captured.includes(text), "preserve the original context and qualifiers instead of broadening the preference");
});

test("feedback and reference kinds round-trip through create and get", () => {
  resetTestRoot();
  for (const kind of ["feedback", "reference"] as const) {
    const memory = createMemory({ scope_kind: "user", scope_id: "cq-owner", kind, content: `Sample ${kind} memory about grafana dashboards.` });
    assert.equal(getMemory(memory!.memory_id)?.kind, kind);
  }
});

test("sensitive topics are excluded by default and allowed by setting", async () => {
  resetTestRoot();
  assert.equal(getMemorySettings().automatic_capture.sensitive_topics, "exclude");
  assert.throws(() => updateMemorySettings({ automatic_capture: { sensitive_topics: "maybe" } }));
  assert.equal(sensitiveTopicText("我是穆斯林，我偏好每天中午安排清真餐食。"), true);
  assert.equal(sensitiveTopicText("I prefer concise reports."), false);
  const text = "我是穆斯林，我偏好每天中午为团队聚餐安排清真餐食，并且希望在所有会议安排中长期保持这一点。";
  const excluded = await runBackgroundMemoryReview(turn(text).session_id);
  assert.equal(excluded.reason, "sensitive_topic_excluded");
  assert.equal(excluded.candidate_ids.length + excluded.committed_memory_ids.length, 0);
  updateMemorySettings({ automatic_capture: { sensitive_topics: "allow" } });
  assert.equal(getMemorySettings().automatic_capture.sensitive_topics, "allow");
  const allowed = await runBackgroundMemoryReview(turn(text).session_id);
  assert.equal(allowed.candidate_ids.length + allowed.committed_memory_ids.length, 1);
});

test("explicit remember request on a sensitive topic is stored as private", async () => {
  resetTestRoot();
  const review = await runBackgroundMemoryReview(turn("请记住：我是穆斯林，我偏好清真餐食。").session_id);
  assert.equal(review.candidate_ids.length + review.committed_memory_ids.length, 1);
  const sensitivities = [
    ...listMemoryCandidates("pending").map((candidate) => candidate.proposed_memory?.sensitivity),
    ...listAllMemories({ status: "all" }).map((memory) => memory.sensitivity),
  ];
  assert.deepEqual(sensitivities, ["private"]);
});
