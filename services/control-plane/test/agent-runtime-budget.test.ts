import assert from "node:assert/strict";
import test from "node:test";
import { createAgentRuntimeBudget, runtimeSoftDeadlineReached } from "../src/agent-runtime-budget.js";

test("short tasks retain a tool phase instead of starting in finalization", () => {
  for (const seconds of [1, 30, 120, 300, 600, 1_800]) {
    const budget = createAgentRuntimeBudget({ nowMs: 100_000, budgetSeconds: seconds });
    assert.equal(runtimeSoftDeadlineReached(budget, 100_000), false);
    assert.ok(budget.softDeadlineAtMs >= 100_000 + seconds * 500);
    assert.equal(budget.hardDeadlineAtMs, 100_000 + seconds * 1_000);
  }
  assert.equal(createAgentRuntimeBudget({ nowMs: 0, budgetSeconds: 1_800 }).softDeadlineAtMs, 1_350_000);
});

test("a tighter DAG deadline scales the reserve without extending authority", () => {
  const budget = createAgentRuntimeBudget({ nowMs: 100_000, budgetSeconds: 1_800, hardDeadlineAtMs: 110_000 });
  assert.equal(budget.softDeadlineAtMs, 105_000);
  assert.equal(budget.hardDeadlineAtMs, 110_000);
});

test("resumed tasks do not reset used runtime or expired deadlines", () => {
  const budget = createAgentRuntimeBudget({ nowMs: 100_000, budgetSeconds: 120, usedSeconds: 90 });
  assert.equal(budget.hardDeadlineAtMs, 130_000);
  assert.equal(runtimeSoftDeadlineReached(budget, 100_000), true);
  assert.ok(createAgentRuntimeBudget({ nowMs: 100_000, budgetSeconds: 120, usedSeconds: 130 }).hardDeadlineAtMs <= 100_000);
});
