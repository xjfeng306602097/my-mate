import test from "node:test";
import assert from "node:assert/strict";

import { selectConversationBlockerTarget } from "../src/task-guidance-model.js";

const step = (key, extra = {}) => ({ key, failed: false, resolved: false, merged: null, ...extra });

test("blocker target is the latest turn with an unresolved failed step", () => {
  const turns = [
    { key: "t1", steps: [step("a", { failed: true })] },
    { key: "t2", steps: [step("b"), step("c", { failed: true }), step("d", { failed: true })] },
    { key: "t3", steps: [step("e")] },
  ];
  assert.deepEqual(selectConversationBlockerTarget(turns), { type: "failed-turn", turnKey: "t2", stepKeys: ["c", "d"] });
});

test("resolved failures are skipped and merged groups open with their failed children", () => {
  const turns = [
    { key: "t1", steps: [step("a", { merged: { steps: [step("a1", { failed: true })] } })] },
    { key: "t2", steps: [step("b", { failed: true, resolved: true })] },
  ];
  assert.deepEqual(selectConversationBlockerTarget(turns), { type: "failed-turn", turnKey: "t1", stepKeys: ["a", "a1"] });
});

test("blocker target is null without failed steps", () => {
  assert.equal(selectConversationBlockerTarget([{ key: "t", steps: [step("a")] }]), null);
  assert.equal(selectConversationBlockerTarget(null), null);
});

test("falls back to the completion notice when no step failed", () => {
  assert.deepEqual(selectConversationBlockerTarget([{ key: "t", steps: [step("a")] }], { notice: true }), { type: "notice" });
  assert.equal(selectConversationBlockerTarget([], { notice: false }), null);
  const failed = [{ key: "t", steps: [step("a", { failed: true })] }];
  assert.equal(selectConversationBlockerTarget(failed, { notice: true }).type, "failed-turn");
});
