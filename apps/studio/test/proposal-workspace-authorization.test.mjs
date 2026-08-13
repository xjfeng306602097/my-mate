import test from "node:test";
import assert from "node:assert/strict";
import {
  confirmProposalAfterWorkspaceAuthorization,
  proposalRequiresWorkspaceWrite,
} from "../src/proposal-workspace-authorization.js";

test("write-capable Proposal authorizes sandbox-write before save and confirm", async () => {
  const calls = [];
  const response = await confirmProposalAfterWorkspaceAuthorization({
    sessionId: "session-write",
    proposal: {},
    assignments: [{ allowed_tools: ["workspace_apply_operations"] }],
    ensureWorkspaceBinding: async (sessionId, access) => {
      calls.push(["authorize", sessionId, access]);
      return { status: "active", access: "sandbox-write" };
    },
    saveAssignments: async () => { calls.push(["save"]); },
    confirmProposal: async () => { calls.push(["confirm"]); return { ok: true }; },
  });

  assert.deepEqual(response, { ok: true });
  assert.deepEqual(calls, [
    ["authorize", "session-write", "sandbox-write"],
    ["save"],
    ["confirm"],
  ]);
});

test("workspace authorization failure leaves a write-capable Proposal unconfirmed and retryable", async () => {
  const calls = [];
  await assert.rejects(
    confirmProposalAfterWorkspaceAuthorization({
      sessionId: "session-blocked",
      proposal: { capability_plan: { requirements: [{ permission_policy: { workspace_write: true } }] } },
      assignments: [],
      ensureWorkspaceBinding: async () => {
        calls.push("authorize");
        throw new Error("Select a Desktop Workspace.");
      },
      saveAssignments: async () => { calls.push("save"); },
      confirmProposal: async () => { calls.push("confirm"); },
    }),
    (error) => error?.code === "desktop_workspace_write_authorization_required" &&
      error?.stage === "workspace_authorization" && error?.recoverable === true,
  );
  assert.deepEqual(calls, ["authorize"]);
});

test("read-only Proposal skips sandbox-write authorization", async () => {
  const calls = [];
  assert.equal(proposalRequiresWorkspaceWrite({}, [{ allowed_tools: ["workspace_read_text"] }]), false);
  await confirmProposalAfterWorkspaceAuthorization({
    sessionId: "session-read",
    proposal: {},
    assignments: [{ allowed_tools: ["workspace_read_text"] }],
    ensureWorkspaceBinding: async () => { calls.push("authorize"); return null; },
    saveAssignments: async () => { calls.push("save"); },
    confirmProposal: async () => { calls.push("confirm"); },
  });
  assert.deepEqual(calls, ["save", "confirm"]);
});
