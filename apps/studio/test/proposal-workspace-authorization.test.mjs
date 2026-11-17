import test from "node:test";
import assert from "node:assert/strict";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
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

for (const scenario of ["active", "read-only", "revoked", "wrong-workspace", "missing"]) {
  test(`Web checks persisted authorization without inventing a Desktop grant (${scenario})`, async () => {
    const state = createStudioState({ security: { workspaceId: "default" }, workspaceDetail: { session: { session_id: "web-task" } } });
    const binding = scenario === "missing" ? null : { binding_id: "binding", workspace_id: scenario === "wrong-workspace" ? "other" : "default",
      status: scenario === "revoked" ? "revoked" : "active", access: scenario === "read-only" ? "snapshot-read" : "sandbox-write" };
    const calls = [];
    const harness = createAppRenderHarness({ functions: ["ensureDesktopWorkspaceBinding"], exclude: ["request"], state,
      globals: { desktopHost: null, request: async (url) => { calls.push(url); return { binding }; } } });
    if (scenario === "active") {
      assert.equal(await harness.fns.ensureDesktopWorkspaceBinding("web-task", "sandbox-write"), binding);
      assert.equal(state.workspaceDetail.workspace_binding, binding);
    } else {
      await assert.rejects(harness.fns.ensureDesktopWorkspaceBinding("web-task", "sandbox-write"), /My Mate Desktop/);
    }
    assert.deepEqual(calls, ["/api/sessions/web-task/workspace-binding"]);
  });
}

test("explicit refresh never skips the trusted Desktop confirmation", async () => {
  const state = createStudioState({ security: { workspaceId: "default" }, desktop: { workspace: { capabilityId: "cap" } },
    workspaceDetail: { session: { session_id: "desktop-task" } } });
  const binding = { status: "active", access: "sandbox-write", workspace_id: "default" };
  const authorizations = [];
  const harness = createAppRenderHarness({ functions: ["ensureDesktopWorkspaceBinding"], exclude: ["request"], state,
    globals: { request: async () => ({ binding }), desktopHost: { workspace: {
      authorize: async (input) => { authorizations.push(input); return { binding }; },
    } } } });
  assert.equal(await harness.fns.ensureDesktopWorkspaceBinding("desktop-task", "sandbox-write"), binding);
  assert.equal(authorizations.length, 0);
  assert.equal(await harness.fns.ensureDesktopWorkspaceBinding("desktop-task", "sandbox-write", true), binding);
  assert.deepEqual(authorizations.map(input => ({ ...input })), [{ capabilityId: "cap", sessionId: "desktop-task", workspaceId: "default", access: "sandbox-write", scope: "session" }]);
});
