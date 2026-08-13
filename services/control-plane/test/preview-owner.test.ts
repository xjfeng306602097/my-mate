import assert from "node:assert/strict";
import test from "node:test";
import { resolvePreviewOwnerSessionRecord } from "../src/preview-owner.js";
import type { SessionRecord } from "../src/types.js";

function session(sessionId: string, metadata: Record<string, unknown> = {}, workspaceId = "default"): SessionRecord {
  return { session_id: sessionId, workspace_id: workspaceId, metadata } as SessionRecord;
}

test("resolves nested subagents to the root task session", () => {
  const root = session("root");
  const child = session("child", { subagent: true, parent_session_id: "root", coding_workspace_owner_session_id: "root" });
  const nested = session("nested", { subagent: true, parent_session_id: "child", coding_workspace_owner_session_id: "root" });
  const sessions = new Map([root, child, nested].map((item) => [item.session_id, item]));
  assert.equal(resolvePreviewOwnerSessionRecord(nested, {
    getSessionById: (id) => sessions.get(id) || null,
    hasActiveBinding: (id) => id === "root",
  }).session_id, "root");
});

test("rejects forged owners, parent loops, and cross-workspace ancestry", () => {
  const root = session("root");
  const forged = session("forged", { subagent: true, parent_session_id: "root", coding_workspace_owner_session_id: "other" });
  const loopA = session("loop-a", { subagent: true, parent_session_id: "loop-b" });
  const loopB = session("loop-b", { subagent: true, parent_session_id: "loop-a" });
  const foreign = session("foreign", {}, "other");
  const cross = session("cross", { subagent: true, parent_session_id: "foreign" });
  const sessions = new Map([root, forged, loopA, loopB, foreign, cross].map((item) => [item.session_id, item]));
  const dependencies = { getSessionById: (id: string) => sessions.get(id) || null, hasActiveBinding: () => true };
  assert.throws(() => resolvePreviewOwnerSessionRecord(forged, dependencies), /PREVIEW_OWNER_DECLARATION_INVALID/u);
  assert.throws(() => resolvePreviewOwnerSessionRecord(loopA, dependencies), /PREVIEW_OWNER_SESSION_CYCLE/u);
  assert.throws(() => resolvePreviewOwnerSessionRecord(cross, dependencies), /PREVIEW_OWNER_WORKSPACE_MISMATCH/u);
});

test("requires the root task to retain an active workspace binding", () => {
  const root = session("root");
  assert.throws(() => resolvePreviewOwnerSessionRecord(root, {
    getSessionById: () => null,
    hasActiveBinding: () => false,
  }), /PREVIEW_OWNER_WORKSPACE_BINDING_REQUIRED/u);
});
