import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getConversationCodingTransaction } from "../src/conversation-coding-workspace.js";
import { getConversationAction, markConversationActionApproved } from "../src/conversation-action-store.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { createSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { resetTestRoot } from "./helpers.js";

const gitAvailable = (() => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const git = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim();

function fixture() {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-gitw-e2e-"));
  git(root, "init", "-q");
  git(root, "config", "user.name", "Dev");
  git(root, "config", "user.email", "dev@example.com");
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  const session = createSession({ initial_message: "git", created_by: "test" });
  registerWorkspaceBinding({ workspaceId: session.workspace_id || "default", sessionId: session.session_id, desktopInstanceId: "d", capabilityId: "c", rootPath: root, access: "sandbox-write", scope: "session" });
  return { root, session };
}

test("git write tools need approval in Review First and run only after it", { skip: !gitAvailable }, async () => {
  const { root, session } = fixture();
  try {
    session.metadata = { ...session.metadata, autonomy_mode: "review_first" };
    const call = { id: "c1", name: "workspace_git_commit", arguments: { idempotency_key: "k1", message: "first", paths: ["a.txt"] } };
    const denied = await executeConversationTool({ session, call });
    assert.equal(denied.is_error, true);
    assert.equal(denied.content.code, "desktop_approval_unavailable");
    assert.throws(() => git(root, "rev-parse", "HEAD"), "no commit before approval");

    let approvedBeforeRun = false;
    const ok = await executeConversationTool({
      session, call: { ...call, id: "c1b", arguments: { ...call.arguments, idempotency_key: "k1b" } },
      onDesktopCapability: async (request) => {
        assert.equal(request.type, "capability.approve");
        assert.equal(request.risk_level, "T2");
        markConversationActionApproved(getConversationAction(session.session_id, request.action_id)!);
        approvedBeforeRun = true;
      },
    });
    assert.equal(ok.is_error, false, JSON.stringify(ok.content));
    assert.equal(approvedBeforeRun, true);
    assert.equal(git(root, "log", "-1", "--format=%s"), "first");

    const branch = await executeConversationTool({
      session, call: { id: "c2", name: "workspace_git_branch", arguments: { idempotency_key: "k2", action: "create", name: "feature/e2e" } },
      onDesktopCapability: async (request) => { markConversationActionApproved(getConversationAction(session.session_id, request.action_id)!); },
    });
    assert.equal(branch.is_error, false, JSON.stringify(branch.content));
    assert.equal(git(root, "rev-parse", "--abbrev-ref", "HEAD"), "feature/e2e");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("git write tools refuse while sandbox edits are unapplied; workspace_apply_patch goes through the same path", { skip: !gitAvailable }, async () => {
  const { root, session } = fixture();
  try {
    const patch = "*** Begin Patch\n*** Update File: a.txt\n@@\n-one\n+ONE\n*** End Patch";
    const patched = await executeConversationTool({ session, call: { id: "p1", name: "workspace_apply_patch", arguments: { idempotency_key: "kp", patch } } });
    assert.equal(patched.is_error, false, JSON.stringify(patched.content));
    const sandbox = getConversationCodingTransaction(session.session_id)!.sandbox_root;
    assert.equal(fs.readFileSync(path.join(sandbox, "a.txt"), "utf8"), "ONE\n");
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "one\n");

    for (const [name, args] of [["workspace_git_commit", { message: "m", paths: ["a.txt"] }], ["workspace_git_branch", { action: "create", name: "b" }], ["workspace_git_stash", { action: "list" }]] as const) {
      const refused = await executeConversationTool({ session, call: { id: `r-${name}`, name, arguments: { idempotency_key: `k-${name}`, ...args } } });
      assert.equal(refused.is_error, true);
      assert.equal(refused.content.code, "workspace_git_pending_sandbox_changes", name);
    }
    assert.throws(() => git(root, "rev-parse", "HEAD"));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
