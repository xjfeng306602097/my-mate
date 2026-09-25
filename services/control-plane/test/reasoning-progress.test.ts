import assert from "node:assert/strict";
import test from "node:test";
import { summarizeReasoningProgress } from "../src/reasoning-progress.js";

test("reasoning progress is readable, bounded, and redacts sensitive values", () => {
  const progress = summarizeReasoningProgress(
    "Checking the repository; authorization: Bearer super-secret-token and https://internal.example/path should not be shown.",
  );
  assert.match(progress || "", /Checking the repository/);
  assert.match(progress || "", /sensitive value removed/);
  assert.match(progress || "", /link omitted/);
  assert.doesNotMatch(progress || "", /super-secret-token|internal\.example/u);
  assert.ok((progress || "").length <= 280);
});

test("reasoning progress ignores empty and non-text values", () => {
  assert.equal(summarizeReasoningProgress(" \n\t "), null);
  assert.equal(summarizeReasoningProgress({ text: "nope" }), null);
});
