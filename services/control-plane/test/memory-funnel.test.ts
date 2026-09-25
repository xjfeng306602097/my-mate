import assert from "node:assert/strict";
import test from "node:test";
import { createRecommendationFeedback, freezeTurnMemoryContext } from "../src/memory-activation-store.js";
import { listSessionMemoryReviewFunnels, runBackgroundMemoryReview } from "../src/memory-background-review.js";
import { createMemory, createMemoryCandidate, getMemory, rejectMemoryCandidate } from "../src/memory-store.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { createSession } from "../src/session-store.js";
import { getJson, resetTestRoot, startTestServer } from "./helpers.js";

test("Memory funnel classifies a fixed corpus and records use only from recommendation feedback", async () => {
  resetTestRoot();
  const session = createSession({ title: "Funnel corpus", created_by: "funnel-owner" });

  const durable = await runBackgroundMemoryReview(session.session_id, {
    triggerId: "durable",
    sourceText: "I am based in Shanghai, China.",
  });
  const noise = await runBackgroundMemoryReview(session.session_id, {
    triggerId: "noise",
    sourceText: "Thanks, that is all. Thanks, that is all.",
  });
  createMemory({
    scope_kind: "user",
    scope_id: "funnel-owner",
    kind: "fact",
    content: "I am based in Beijing, China.",
  });
  const canonicalDuplicate = await runBackgroundMemoryReview(session.session_id, {
    triggerId: "canonical-duplicate",
    sourceText: "I am based in Beijing, China.",
  });
  const pending = createMemoryCandidate({
    proposed_memory: {
      scope_kind: "user",
      scope_id: "funnel-owner",
      kind: "decision",
      content: "We decided to use TypeScript.",
    },
  });
  const pendingDuplicate = await runBackgroundMemoryReview(session.session_id, {
    triggerId: "pending-duplicate",
    sourceText: "We decided to use TypeScript.",
  });
  const rejected = await runBackgroundMemoryReview(session.session_id, {
    triggerId: "rejection",
    sourceText: "We decided to use PostgreSQL.",
  });
  rejectMemoryCandidate(rejected.candidate_ids[0]!);

  assert.equal(durable.reason, null);
  assert.equal(noise.reason, "no_durable_memory");
  assert.equal(canonicalDuplicate.reason, "duplicate_canonical");
  assert.equal(pendingDuplicate.reason, "duplicate_pending");

  const committed = getMemory(durable.committed_memory_ids[0]!);
  assert.ok(committed);
  freezeTurnMemoryContext({
    session,
    sourceUserMessageId: "funnel-context",
    providerConnectionId: null,
    model: null,
    coreEntries: [],
    automaticEntries: [{
      memory_id: committed.memory_id,
      memory_version: committed.version,
      source: "automatic_recall",
      scope_kind: committed.scope_kind,
      scope_id: committed.scope_id,
      kind: committed.kind,
      sensitivity: committed.sensitivity as "normal" | "private",
      content: committed.content,
      content_digest: "funnel-context",
    }],
    prompt: "test",
  });

  let funnels = listSessionMemoryReviewFunnels(session.session_id, "default");
  const durableFunnel = funnels.find((item) => item.review.message_digest === durable.message_digest)!;
  assert.equal(durableFunnel.recall.status, "recalled");
  assert.equal(durableFunnel.user_selection, "unknown", "injected recall must not be treated as a user selection");
  assert.equal(funnels.find((item) => item.review.message_digest === rejected.message_digest)?.review_stage, "rejected");

  createRecommendationFeedback({
    session,
    recommendationId: "funnel-recommendation",
    memoryId: committed.memory_id,
    memoryVersion: committed.version,
    action: "use_next_turn",
  });
  funnels = listSessionMemoryReviewFunnels(session.session_id, "default");
  assert.equal(funnels.find((item) => item.review.message_digest === durable.message_digest)?.user_selection, "selected");

  const isolated = await runWithSystemWorkspaceContext("other-workspace", async () => {
    const other = createSession({ title: "Other funnel", created_by: "other-owner" });
    await runBackgroundMemoryReview(other.session_id, {
      triggerId: "other-durable",
      sourceText: "I am based in Shenzhen, China.",
    });
    return other;
  });
  assert.equal(listSessionMemoryReviewFunnels(session.session_id, "other-workspace").length, 0);
  assert.equal(listSessionMemoryReviewFunnels(isolated.session_id, "other-workspace").length, 1);
});

test("Memory funnel API lists a Session only and rejects unknown Session IDs", async () => {
  resetTestRoot();
  const session = createSession({ title: "Funnel route", created_by: "funnel-owner" });
  await runBackgroundMemoryReview(session.session_id, { triggerId: "route", sourceText: "I am based in Hangzhou, China." });
  const server = await startTestServer();
  try {
    const listed = await getJson(`${server.baseUrl}/api/sessions/${encodeURIComponent(session.session_id)}/memory-reviews`);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.items.length, 1);
    const missing = await getJson(`${server.baseUrl}/api/sessions/missing-memory-funnel/memory-reviews`);
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }
});
