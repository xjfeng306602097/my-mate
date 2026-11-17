import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  approveMemoryCandidate,
  createMemory,
  createMemoryCandidate,
  deleteMemory,
  expireMemory,
  getMemory,
  rejectMemoryCandidate,
  restoreMemory,
  updateMemory,
} from "../src/memory-store.js";
import { hardPurgeMemory } from "../src/memory-operations.js";
import {
  listMemoryLifecycleEvents,
  memoryContentDigest,
  memoryLifecycleEventPathsForTests,
} from "../src/memory-lifecycle-events.js";
import { resetTestRoot } from "./helpers.js";

function eventTypes(memoryId: string): string[] {
  return listMemoryLifecycleEvents({ memoryId }).map((event) => event.event_type);
}

test("memory mutations journal an immutable lifecycle timeline", () => {
  resetTestRoot();
  const memory = createMemory({ content: "Workspace reports use stable headings.", kind: "convention" });
  assert.deepEqual(eventTypes(memory.memory_id), ["memory_created"]);

  const updated = updateMemory(memory.memory_id, { content: "Workspace reports use stable headings and a dated footer." });
  assert.deepEqual(eventTypes(memory.memory_id), ["memory_created", "memory_updated"]);
  assert.equal(updated?.version, 2);

  const expired = expireMemory(memory.memory_id);
  assert.deepEqual(eventTypes(memory.memory_id), ["memory_created", "memory_updated", "memory_expired"]);
  assert.equal(expired?.status, "expired");

  const restored = restoreMemory(memory.memory_id);
  assert.deepEqual(eventTypes(memory.memory_id), ["memory_created", "memory_updated", "memory_expired", "memory_restored"]);
  assert.equal(restored?.status, "active");

  const deleted = deleteMemory(memory.memory_id);
  assert.deepEqual(eventTypes(memory.memory_id), ["memory_created", "memory_updated", "memory_expired", "memory_restored", "memory_deleted"]);
  assert.equal(deleted?.status, "deleted");
});

test("supersede emits a superseded event on the replaced memory", () => {
  resetTestRoot();
  const original = createMemory({ content: "Old durable fact.", kind: "fact" });
  const superseding = createMemory({
    content: "New durable fact.",
    kind: "fact",
    supersedes_memory_id: original.memory_id,
  });

  assert.deepEqual(eventTypes(original.memory_id), ["memory_created", "memory_superseded"]);
  assert.equal(getMemory(original.memory_id)?.status, "superseded");
  assert.deepEqual(eventTypes(superseding.memory_id), ["memory_created"]);
  const supersededEvent = listMemoryLifecycleEvents({ memoryId: original.memory_id })
    .find((event) => event.event_type === "memory_superseded");
  assert.equal(supersededEvent?.data.superseded_by_memory_id, superseding.memory_id);
});

test("candidate propose/approve/reject are each journaled", () => {
  resetTestRoot();
  const approvedCandidate = createMemoryCandidate({
    operation: "create",
    proposed_memory: { content: "Reviewer-approved convention.", kind: "convention" },
  });
  assert.deepEqual(listMemoryLifecycleEvents({ candidateId: approvedCandidate.candidate_id }).map((e) => e.event_type), ["candidate_proposed"]);

  const approved = approveMemoryCandidate(approvedCandidate.candidate_id);
  assert.ok(approved);
  assert.deepEqual(
    listMemoryLifecycleEvents({ candidateId: approvedCandidate.candidate_id }).map((e) => e.event_type),
    ["candidate_proposed", "candidate_approved"],
  );
  const approvedEvent = listMemoryLifecycleEvents({ candidateId: approvedCandidate.candidate_id })
    .find((e) => e.event_type === "candidate_approved");
  assert.equal(approvedEvent?.data.committed_memory_id, approved!.memory.memory_id);

  const rejectedCandidate = createMemoryCandidate({
    operation: "create",
    proposed_memory: { content: "Rejected convention.", kind: "convention" },
  });
  rejectMemoryCandidate(rejectedCandidate.candidate_id, { note: "Not durable." });
  assert.deepEqual(
    listMemoryLifecycleEvents({ candidateId: rejectedCandidate.candidate_id }).map((e) => e.event_type),
    ["candidate_proposed", "candidate_rejected"],
  );
});

test("hard purge emits memory_purged with a digest but leaves no raw content", () => {
  resetTestRoot();
  const memory = createMemory({ content: "Purge target convention.", kind: "convention" });
  hardPurgeMemory(memory.memory_id);
  assert.equal(getMemory(memory.memory_id), null);

  const events = listMemoryLifecycleEvents({ memoryId: memory.memory_id });
  assert.deepEqual(events.map((e) => e.event_type), ["memory_created", "memory_purged"]);
  const purgeEvent = events.find((e) => e.event_type === "memory_purged");
  assert.equal(purgeEvent?.data.content_sha256, memoryContentDigest("Purge target convention."));
  assert.equal("content" in (purgeEvent?.data || {}), false);
});

test("ledger events never store raw memory content", () => {
  resetTestRoot();
  const secret = "Confidential-but-legal memory content.";
  createMemory({ content: secret, kind: "fact", sensitivity: "private" });
  const events = listMemoryLifecycleEvents({});
  assert.ok(events.length > 0);
  for (const event of events) {
    assert.equal("content" in event, false, "top-level content field must never be persisted");
    assert.equal("content" in event.data, false, "data.content field must never be persisted");
    assert.equal(JSON.stringify(event).includes(secret), false, "raw content must never appear in any ledger event");
    if (event.data.content_sha256) {
      assert.equal(event.data.content_sha256, memoryContentDigest(secret));
    }
  }
});

test("ledger append failures never block a memory write", () => {
  resetTestRoot();
  // Occupy the journal path with a directory so appendFileSync fails (EISDIR).
  fs.mkdirSync(memoryLifecycleEventPathsForTests().journal, { recursive: true });
  const memory = createMemory({ content: "Fail-open ledger content." });
  assert.ok(memory.memory_id);
  assert.equal(getMemory(memory.memory_id)?.content, "Fail-open ledger content.");
});
