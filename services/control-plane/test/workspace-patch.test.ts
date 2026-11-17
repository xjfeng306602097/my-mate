import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyConversationWorkspacePatchAsync, ConversationCodingError, getConversationCodingTransaction } from "../src/conversation-coding-workspace.js";
import { buildPatchOperations } from "../src/workspace-patch.js";
import { createSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { resetTestRoot } from "./helpers.js";

function fixture(files: Record<string, string>) {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-patch-"));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  const session = createSession({ initial_message: "patch", created_by: "test" });
  registerWorkspaceBinding({ workspaceId: session.workspace_id || "default", sessionId: session.session_id, desktopInstanceId: "d", capabilityId: "c", rootPath: root, access: "sandbox-write", scope: "session" });
  const sandbox = () => getConversationCodingTransaction(session.session_id)!.sandbox_root;
  return { root, session, sandbox };
}

const unified = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,3 +1,3 @@
 one
-two
+TWO
 three
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+hello
+world
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
`;

test("unified diff: multi-file update, add and delete apply atomically", async () => {
  const { root, session, sandbox } = fixture({ "a.txt": "one\ntwo\nthree\n", "gone.txt": "bye\n" });
  try {
    const result = await applyConversationWorkspacePatchAsync({ session, idempotencyKey: "p1", patch: unified });
    assert.equal(result.ok, true);
    assert.equal(fs.readFileSync(path.join(sandbox(), "a.txt"), "utf8"), "one\nTWO\nthree\n");
    assert.equal(fs.readFileSync(path.join(sandbox(), "new.txt"), "utf8"), "hello\nworld\n");
    assert.equal(fs.existsSync(path.join(sandbox(), "gone.txt")), false);
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "one\ntwo\nthree\n", "real Workspace untouched");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("codex envelope: update, add, delete and move", async () => {
  const { root, session, sandbox } = fixture({ "a.txt": "alpha\nbeta\ngamma\n", "old.txt": "x\n", "gone.txt": "bye\n" });
  try {
    const patch = `*** Begin Patch
*** Update File: a.txt
@@
 alpha
-beta
+BETA
 gamma
*** Add File: dir/n.txt
+line1
+line2
*** Delete File: gone.txt
*** Update File: old.txt
*** Move to: moved.txt
*** End Patch`;
    await applyConversationWorkspacePatchAsync({ session, idempotencyKey: "p2", patch });
    assert.equal(fs.readFileSync(path.join(sandbox(), "a.txt"), "utf8"), "alpha\nBETA\ngamma\n");
    assert.equal(fs.readFileSync(path.join(sandbox(), "dir", "n.txt"), "utf8"), "line1\nline2\n");
    assert.equal(fs.existsSync(path.join(sandbox(), "gone.txt")), false);
    assert.equal(fs.existsSync(path.join(sandbox(), "old.txt")), false);
    assert.equal(fs.readFileSync(path.join(sandbox(), "moved.txt"), "utf8"), "x\n");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("CRLF files keep their line endings", () => {
  const { operations } = buildPatchOperations(unified.split("\n").slice(0, 10).join("\r\n") + "\r\n", (p) => (p === "a.txt" ? "one\r\ntwo\r\nthree\r\n" : null));
  const write = operations[0] as { content: string };
  assert.equal(write.content, "one\r\nTWO\r\nthree\r\n");
});

test("hunk mismatch fails the whole patch with no partial writes", async () => {
  const { root, session } = fixture({ "a.txt": "one\ntwo changed\nthree\n", "gone.txt": "bye\n" });
  try {
    await assert.rejects(
      applyConversationWorkspacePatchAsync({ session, idempotencyKey: "p3", patch: unified }),
      (error: unknown) => error instanceof ConversationCodingError && error.code === "patch_hunk_mismatch" && /a\.txt: hunk 1 of 1/u.test(error.message) && /line 2/u.test(error.message),
    );
    const transaction = getConversationCodingTransaction(session.session_id);
    if (transaction) {
      assert.equal(fs.existsSync(path.join(transaction.sandbox_root, "new.txt")), false);
      assert.equal(fs.existsSync(path.join(transaction.sandbox_root, "gone.txt")), true);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("offset search is off by default and opt-in", () => {
  const shifted = "pre1\npre2\none\ntwo\nthree\n";
  const patch = unified.split("diff --git a/new.txt")[0]!;
  assert.throws(() => buildPatchOperations(patch, () => shifted), /does not apply/u);
  const { operations } = buildPatchOperations(patch, () => shifted, { maxOffset: 5 });
  assert.equal((operations[0] as { content: string }).content, "pre1\npre2\none\nTWO\nthree\n");
});

test("path escape is rejected before any write", async () => {
  const { root, session } = fixture({ "a.txt": "x\n" });
  try {
    const patch = "*** Begin Patch\n*** Add File: ../escape.txt\n+bad\n*** End Patch";
    await assert.rejects(applyConversationWorkspacePatchAsync({ session, idempotencyKey: "p4", patch }));
    assert.equal(fs.existsSync(path.join(path.dirname(root), "escape.txt")), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
