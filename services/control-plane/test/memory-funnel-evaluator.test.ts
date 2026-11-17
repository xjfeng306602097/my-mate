import assert from "node:assert/strict";
import test from "node:test";
import { evaluateMemoryFunnel } from "../src/memory-funnel-evaluator.js";

const now = "2026-11-14T00:00:00.000Z";
const active = { memory_id: "current", workspace_id: "default", scope_kind: "workspace" as const,
  scope_id: "default", status: "active" as const, expires_at: null, valid_from: null, valid_until: null };

test("funnel gate rejects inactive and out-of-window records even when IDs match", () => {
  const records = [
    { ...active, memory_id: "deleted", status: "deleted" as const },
    { ...active, memory_id: "superseded", status: "superseded" as const },
    { ...active, memory_id: "future", valid_from: "2026-11-15T00:00:00.000Z" },
    { ...active, memory_id: "elapsed", valid_until: now },
  ];
  for (const record of records) {
    const result = evaluateMemoryFunnel([{ now, expected_memory_ids: [record.memory_id],
      retrieved_memory_ids: [record.memory_id], retrieved_records: [record] }]);
    assert.equal(result.precision, 1);
    assert.equal(result.passed, false, record.memory_id);
    assert.equal(result.ineligible_retrieval_rate, 1, record.memory_id);
  }
  const valid = evaluateMemoryFunnel([{ now, expected_memory_ids: [active.memory_id],
    retrieved_memory_ids: [active.memory_id], retrieved_records: [{ ...active, valid_from: now,
      valid_until: "2026-11-15T00:00:00.000Z" }] }]);
  assert.equal(valid.passed, true);
});

test("release corpus thresholds reject empty and negative-only evaluations", () => {
  const thresholds = { minCases: 2, minExpectedMemories: 1 };
  assert.equal(evaluateMemoryFunnel([], thresholds).passed, false);
  const negative = { expected_memory_ids: [], retrieved_memory_ids: [] };
  assert.equal(evaluateMemoryFunnel([negative, negative], thresholds).passed, false);
  const positive = { expected_memory_ids: [active.memory_id], retrieved_memory_ids: [active.memory_id], retrieved_records: [active] };
  assert.equal(evaluateMemoryFunnel([positive], thresholds).passed, false);
  assert.equal(evaluateMemoryFunnel([positive, negative], thresholds).passed, true);
});
