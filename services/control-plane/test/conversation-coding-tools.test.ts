import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyConversationWorkspaceOperations,
  applyTextReplacement,
  conversationWorkspaceDiff,
} from "../src/conversation-coding-workspace.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { createSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { unifiedDiff } from "../src/workspace-unified-diff.js";
import { resetTestRoot } from "./helpers.js";

function fixture(files: Record<string, string>) {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-coding-tools-"));
  for (const [relative, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content, "utf8");
  }
  const session = createSession({ initial_message: "Edit this project", created_by: "test" });
  registerWorkspaceBinding({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    desktopInstanceId: "desktop-coding-tools-test",
    capabilityId: "capability-coding-tools-test",
    rootPath: root,
    access: "sandbox-write",
    scope: "session",
  });
  return { root, session, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

async function callTool(session: ReturnType<typeof createSession>, name: string, args: Record<string, unknown>) {
  return executeConversationTool({ session, call: { id: `call-${name}-${Math.random()}`, name, arguments: args } });
}

test("replace writes $ patterns in new_text verbatim", () => {
  const content = "const price = PLACEHOLDER;\n";
  for (const replacement of ["`$${amount}`", "'$&'", "\"$1$2\"", "'$$'", "'$`'", "\"$'\""]) {
    assert.equal(
      applyTextReplacement(content, { path: "a.ts", old_text: "PLACEHOLDER", new_text: replacement }),
      `const price = ${replacement};\n`,
    );
  }
  assert.equal(applyTextReplacement("a a", { path: "a.ts", old_text: "a", new_text: "$&$&", replace_all: true }), "$&$& $&$&");
});

test("replace adopts CRLF line endings when old_text uses LF", () => {
  const content = "line one\r\nline two\r\nline three\r\n";
  const result = applyTextReplacement(content, { path: "a.ts", old_text: "line one\nline two", new_text: "first\nsecond\nextra" });
  assert.equal(result, "first\r\nsecond\r\nextra\r\nline three\r\n");
});

test("replace not-found errors point at the nearest matching line", () => {
  assert.throws(
    () => applyTextReplacement("function a() {\n    return 1;\n}\n", { path: "a.ts", old_text: "  return 1;\n  // gone", new_text: "x" }),
    (error: Error & { code?: string }) => error.code === "workspace_replace_not_found" && /near line 2/u.test(error.message),
  );
});

test("unified diff trims common context and reports hunks for large files", () => {
  const before = Array.from({ length: 5000 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
  const after = before.replace("line 2500\n", "line 2500 changed\nline 2500b\n");
  const diff = unifiedDiff(before, after, { path: "big.txt" });
  assert.equal(diff.hunks, 1);
  assert.equal(diff.added_lines, 2);
  assert.equal(diff.deleted_lines, 1);
  assert.match(diff.text, /^--- a\/big\.txt\n\+\+\+ b\/big\.txt\n@@ -2497,7 \+2497,8 @@\n line 2497\n/u);
  assert.match(diff.text, /\n-line 2500\n\+line 2500 changed\n\+line 2500b\n/u);
  assert.equal(unifiedDiff("same\n", "same\n", { path: "x" }).hunks, 0);
  assert.match(unifiedDiff("", "new\n", { path: "n.txt" }).text, /@@ -0,0 \+1 @@\n\+new/u);
});

test("workspace_diff shows sandbox edits against the baseline without touching the source", async () => {
  const lines = Array.from({ length: 1200 }, (_, index) => `export const v${index} = ${index};`).join("\n") + "\n";
  const { root, session, cleanup } = fixture({ "src/big.ts": lines, "src/small.ts": "export const a = 1;\n" });
  try {
    const empty = conversationWorkspaceDiff(session, {});
    assert.deepEqual(empty.files, []);
    const applied = applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "diff-1",
      operations: [
        { kind: "replace", path: "src/big.ts", old_text: "export const v700 = 700;", new_text: "export const v700 = 7000;" },
        { kind: "write", path: "src/added.ts", content: "export const added = true;\n" },
      ],
    });
    assert.equal(applied.ok, true);
    const result = await callTool(session, "workspace_diff", {});
    assert.equal(result.is_error, false);
    const files = result.content.files as Array<Record<string, unknown>>;
    const big = files.find(file => file.path === "src/big.ts")!;
    assert.equal(big.diff_status, "available");
    assert.match(String(big.unified_diff), /-export const v700 = 700;\n\+export const v700 = 7000;/u);
    assert.equal(files.find(file => file.path === "src/added.ts")!.added_lines, 1);
    assert.equal(files.some(file => file.path === "src/small.ts"), false);
    const scoped = conversationWorkspaceDiff(session, { path: "src/added.ts" });
    assert.deepEqual((scoped.files as Array<Record<string, unknown>>).map(file => file.path), ["src/added.ts"]);
    assert.equal(fs.readFileSync(path.join(root, "src", "big.ts"), "utf8"), lines);
  } finally {
    cleanup();
  }
});

test("workspace_read_text pages by line and returns a hash usable as expected_sha256", async () => {
  const content = Array.from({ length: 10 }, (_, index) => `row ${index + 1}`).join("\n") + "\n";
  const { session, cleanup } = fixture({ "notes.txt": content });
  try {
    const whole = await callTool(session, "workspace_read_text", { path: "notes.txt" });
    assert.equal(whole.content.content, content);
    const hash = createHash("sha256").update(content).digest("hex");
    assert.equal(whole.content.sha256, hash);
    const page = await callTool(session, "workspace_read_text", { path: "notes.txt", start_line: 4, line_count: 3 });
    assert.equal(page.content.content, "row 4\nrow 5\nrow 6\n");
    assert.deepEqual([page.content.start_line, page.content.end_line, page.content.total_lines, page.content.has_more], [4, 6, 10, true]);
    const tail = await callTool(session, "workspace_read_text", { path: "notes.txt", start_line: 9 });
    assert.equal(tail.content.has_more, false);
    const beyond = await callTool(session, "workspace_read_text", { path: "notes.txt", start_line: 50 });
    assert.equal(beyond.is_error, true);
    assert.equal(beyond.content.code, "workspace_line_out_of_range");
    const edited = applyConversationWorkspaceOperations({ session, idempotencyKey: "hash-edit",
      operations: [{ kind: "replace", path: "notes.txt", old_text: "row 5\n", new_text: "row five\n", expected_sha256: hash }] });
    assert.equal(edited.ok, true);
  } finally {
    cleanup();
  }
});

test("whole-file reads of large files explain how to page", async () => {
  const { session, cleanup } = fixture({ "large.txt": `${"x".repeat(100)}\n`.repeat(3000) });
  try {
    const whole = await callTool(session, "workspace_read_text", { path: "large.txt" });
    assert.equal(whole.is_error, true);
    assert.match(String(whole.content.message), /start_line/u);
    const page = await callTool(session, "workspace_read_text", { path: "large.txt", start_line: 2990, line_count: 100 });
    assert.equal(page.is_error, false);
    assert.equal(page.content.end_line, 3000);
  } finally {
    cleanup();
  }
});
