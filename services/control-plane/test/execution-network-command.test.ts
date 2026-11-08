import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { runConversationWorkspaceCommand } from "../src/conversation-coding-workspace.js";
import { resetTestRoot } from "./helpers.js";

test("Command public permission joins the shared firewall and records cleanup failure as a failed operation", async () => {
  resetTestRoot(); const root = fs.mkdtempSync(path.join(os.tmpdir(), "restricted-command-"));
  const session = createSession({});
  registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "network-test", capabilityId: "network-test", rootPath: root, access: "sandbox-write", scope: "session" });
  const oldProfile = process.env.MY_MATE_EXECUTION_PROFILE, oldAllowlist = process.env.MY_MATE_EXECUTION_EGRESS_ALLOWLIST;
  process.env.MY_MATE_EXECUTION_PROFILE = "restricted"; process.env.MY_MATE_EXECUTION_EGRESS_ALLOWLIST = "203.0.113.10:443";
  try {
    for (const failedCleanup of [false, true]) {
      const calls: string[][] = [];
      const result = await runConversationWorkspaceCommand({ session, command: "node", network: "public", idempotencyKey: `restricted-${failedCleanup}`, execDocker: async (_bin, args) => {
        calls.push(args); if (args[0] === "rm" && failedCleanup) throw new Error("daemon disconnected");
        return { stdout: args[0] === "ps" ? "" : "output", stderr: "" };
      } });
      assert.equal(result.ok, !failedCleanup);
      assert.equal((result.effective_execution_contract as { network: { effective: string } }).network.effective, "firewall_allowlist");
      const workload = calls.find(args => args.includes("my-mate.runtime=conversation-command"))!;
      assert.match(workload[workload.indexOf("--network") + 1]!, /^container:my-mate-exec-egress-/u);
      assert.ok(!workload.includes("NET_ADMIN")); assert.ok(workload.some(arg => arg.includes("target=/etc/hosts,readonly")));
    }
  } finally {
    if (oldProfile === undefined) delete process.env.MY_MATE_EXECUTION_PROFILE; else process.env.MY_MATE_EXECUTION_PROFILE = oldProfile;
    if (oldAllowlist === undefined) delete process.env.MY_MATE_EXECUTION_EGRESS_ALLOWLIST; else process.env.MY_MATE_EXECUTION_EGRESS_ALLOWLIST = oldAllowlist;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
