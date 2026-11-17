import assert from "node:assert/strict";
import vm from "node:vm";
import test from "node:test";
import { indexAppFunctions } from "./helpers/app-render-harness.mjs";

const functions = indexAppFunctions();

for (const decision of ["approve", "reject"]) {
  test(`unknown action ${decision} records reconciliation, not execution authorization`, async () => {
    const calls = [];
    const approval = { approval_id: "unknown/action", reconciliation_type: "conversation_action", desktop_required: true };
    const resolve = vm.runInNewContext(`(${functions.get("resolveApproval").source})`, {
      state: { inbox: { approvals: [approval] } },
      performWorkspaceAction: async (action, id, work) => work(),
      studioPrompt: async () => "  No execution receipt; effects inspected.  ",
      request: async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); },
      loadInbox: async () => {},
      desktopHost: { capability: { approve: () => { throw new Error("Reconciliation must not grant permission"); } } },
    });
    await resolve(approval.approval_id, decision);
    assert.deepEqual(calls, [{ url: "/api/approvals/unknown%2Faction/reconcile", body: {
      outcome: decision === "approve" ? "retry" : "failed", response: { comment: "No execution receipt; effects inspected." },
    } }]);
  });
}

for (const comment of [null, "  "]) {
  test(`cancelled or empty reconciliation evidence (${JSON.stringify(comment)}) does nothing`, async () => {
    const resolve = vm.runInNewContext(`(${functions.get("resolveApproval").source})`, {
      state: { workspaceDetail: { pending_approvals: [{ approval_id: "unknown", reconciliation_type: "conversation_action" }] } },
      performWorkspaceAction: async (action, id, work) => work(),
      studioPrompt: async () => comment,
      request: async () => { throw new Error("No reconciliation without a reason"); },
    });
    await resolve("unknown", "approve");
  });
}

test("ordinary approval still requires native Desktop authorization", async () => {
  let granted;
  const approval = { approval_id: "conversation_action", source: "conversation_action", desktop_required: true,
    session_id: "child", action_id: "action", capability_id: "workspace_run_command", arguments: { command: "npm test" } };
  const resolve = vm.runInNewContext(`(${functions.get("resolveApproval").source})`, {
    state: { inbox: { approvals: [approval] } },
    performWorkspaceAction: async (action, id, work) => work(),
    desktopHost: { capability: { approve: async value => { granted = value; return { status: "approved" }; } } },
    loadInbox: async () => {},
    request: async () => { throw new Error("Desktop authorization must not use generic approval"); },
  });
  await resolve(approval.approval_id, "approve");
  assert.equal(granted.sessionId, "child");
  assert.equal(granted.decision, "approve");
  assert.equal(granted.arguments.command, "npm test");
});
