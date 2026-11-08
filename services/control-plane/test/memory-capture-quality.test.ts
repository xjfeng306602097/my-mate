import assert from "node:assert/strict";
import test from "node:test";
import { runBackgroundMemoryReview } from "../src/memory-background-review.js";
import { feedbackSentenceKind, sensitiveTopicText, trivialMemoryMessage } from "../src/memory-content-policy.js";
import { getMemorySettings, updateMemorySettings } from "../src/memory-settings-store.js";
import { createMemory, getMemory, listAllMemories, listMemoryCandidates } from "../src/memory-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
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

const feedbackProposal = {
  operation: "create", target_memory_id: null, scope_kind: "user", kind: "feedback",
  content: "Do not mock the database in integration tests; mocks hid a migration failure.",
  confidence: 0.9, importance: 0.7, sensitivity: "normal", tags: [], rationale: "correction",
};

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
