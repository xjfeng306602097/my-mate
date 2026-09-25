import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const testRoot = path.dirname(fileURLToPath(import.meta.url));
const appSource = fs.readFileSync(path.join(testRoot, "..", "src", "app.js"), "utf8");
const modelSource = fs.readFileSync(path.join(testRoot, "..", "src", "task-workspace-model.js"), "utf8");

test("Studio consumes the server-owned wait state before legacy status fallbacks", () => {
  assert.match(appSource, /taskAttentionPresentation\(detail\.wait_state, runtimeStatus\)/u);
  assert.match(appSource, /const waitState = state\.workspaceDetail\?\.wait_state \|\| null/u);
  assert.match(appSource, /waitState\?\.next_action \|\| checkpoint\.next_action/u);
  assert.match(modelSource, /export function taskAttentionPresentation\(waitState, fallbackStatus = ""\)/u);
});

test("Studio gives categorized attention states distinct labels", () => {
  for (const label of [
    "Provider setup required",
    "Workspace runtime unavailable",
    "Desktop authorization required",
    "Verification required",
    "Execution limit reached",
  ]) {
    assert.match(modelSource, new RegExp(label, "u"));
  }
});
