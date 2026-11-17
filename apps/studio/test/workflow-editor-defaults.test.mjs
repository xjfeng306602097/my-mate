import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("a new Workflow Agent step inherits deliverables and tools until the user narrows them", async () => {
  const source = await readFile(path.join(root, "src", "app.js"), "utf8");
  const start = source.indexOf("function emptyEditor()");
  const end = source.indexOf("\nfunction ", start + 1);
  assert.ok(start >= 0 && end > start, "emptyEditor source must remain discoverable");
  const emptyEditorSource = source.slice(start, end);
  assert.doesNotMatch(emptyEditorSource, /expected_artifacts/u);
  assert.doesNotMatch(emptyEditorSource, /allowed_tools/u);
});
