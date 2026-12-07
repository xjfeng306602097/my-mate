import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { createApprovalRecord, getApproval, saveApproval } from "../src/approval-store.js";
import { AgentDesktopBridge } from "../src/computer-use-agent-desktop.js";
import { ImBridgeCore } from "../src/im/im-bridge-core.js";
import {
  createControlPlaneImCallbacks,
  type ImRunSessionTurnInput,
  type ImRunSessionTurnResult,
} from "../src/im/im-control-plane-wiring.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import {
  getSharedAgentDesktopBridge,
  registerComputerUseRoutes,
} from "../src/routes/computer-use-routes.js";
import { createRun } from "../src/run-store.js";
import { getSession, saveSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startExpressServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = await new Promise<ReturnType<express.Express["listen"]>>((resolve) => {
    const started = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function seedPendingApproval(input: {
  workspaceId: string;
  sessionId?: string;
  kind: string;
  summary: string;
  capabilityId?: string;
  riskLevel?: "T0" | "T1" | "T2" | "T3";
}): { approvalId: string; runId: string } {
  return runWithSystemWorkspaceContext(input.workspaceId, () => {
    const run = createRun(
      {
        template_id: "tpl_im_test",
        intent: "IM approval test run",
        inputs: {},
      },
      { workspaceId: input.workspaceId },
    );
    const base = createApprovalRecord({
      runId: run.run_id,
      nodeRunId: null,
      kind: input.kind,
      summary: input.summary,
    });
    const saved = saveApproval({
      ...base,
      ...(input.sessionId ? { session_id: input.sessionId } : {}),
      ...(input.capabilityId ? { capability_id: input.capabilityId } : {}),
      ...(input.riskLevel ? { risk_level: input.riskLevel } : {}),
    });
    return { approvalId: saved.approval_id, runId: run.run_id };
  });
}

test("createControlPlaneImCallbacks implements all 6 callbacks against real stores", async () => {
  resetTestRoot();

  const fixedNow = "2026-12-01T10:00:00.000Z";
  const interruptedSessions: string[] = [];
  const turnCalls: ImRunSessionTurnInput[] = [];
  let nextTurnResult: ImRunSessionTurnResult = {
    replyText: "Completed task turn.",
  };

  const callbacks = createControlPlaneImCallbacks({
    now: () => fixedNow,
    interruptSession: async (sessionId) => {
      interruptedSessions.push(sessionId);
      return { ok: true, interrupted: true, message: `Interrupted active turn on ${sessionId}.` };
    },
    runSessionTurn: async (input) => {
      turnCalls.push(input);
      return nextTurnResult;
    },
  });

  // 1. onCreateSession — default title + IM metadata persistence + workspace scoping
  const createdDefault = await callbacks.onCreateSession({
    workspace_id: "ws-alpha",
    platform: "feishu",
    external_user_id: "ou_alice",
    chat_id: "oc_chat_1",
  });
  assert.equal(createdDefault.title, "IM Task (feishu)");
  assert.ok(createdDefault.session_id.startsWith("sess_"));

  const persistedDefault = runWithSystemWorkspaceContext("ws-alpha", () =>
    getSession(createdDefault.session_id),
  );
  assert.ok(persistedDefault);
  assert.equal(persistedDefault.workspace_id, "ws-alpha");
  assert.equal(persistedDefault.title, "IM Task (feishu)");
  assert.equal(persistedDefault.metadata.source, "im");
  assert.equal(persistedDefault.metadata.im_platform, "feishu");
  assert.equal(persistedDefault.metadata.im_external_user_id, "ou_alice");
  assert.equal(persistedDefault.metadata.im_chat_id, "oc_chat_1");

  // Not visible from another workspace
  const crossWorkspaceLookup = runWithSystemWorkspaceContext("ws-beta", () =>
    getSession(createdDefault.session_id),
  );
  assert.equal(crossWorkspaceLookup, null);

  // Explicit title without chat_id
  const createdNamed = await callbacks.onCreateSession({
    workspace_id: "ws-alpha",
    platform: "wecom",
    external_user_id: "zhangsan",
    title: "Q4 Financial Review",
  });
  assert.equal(createdNamed.title, "Q4 Financial Review");
  const persistedNamed = runWithSystemWorkspaceContext("ws-alpha", () =>
    getSession(createdNamed.session_id),
  );
  assert.ok(persistedNamed);
  assert.equal(persistedNamed.metadata.im_platform, "wecom");
  assert.equal("im_chat_id" in persistedNamed.metadata, false);

  // 2. Seed approvals: one linked by session_id, one linked via latest_run_id, one for another session
  const directApproval = seedPendingApproval({
    workspaceId: "ws-alpha",
    sessionId: createdDefault.session_id,
    kind: "Shell Command",
    summary: "Run npm run build in workspace",
    capabilityId: "workspace_run_command",
    riskLevel: "T2",
  });
  const runLinkedApproval = seedPendingApproval({
    workspaceId: "ws-alpha",
    kind: "File Publish",
    summary: "Publish report artifact",
    capabilityId: "artifact_publish",
    riskLevel: "T1",
  });
  runWithSystemWorkspaceContext("ws-alpha", () => {
    const sess = getSession(createdDefault.session_id);
    assert.ok(sess);
    saveSession({
      ...sess,
      latest_run_id: runLinkedApproval.runId,
      active_run_ids: [runLinkedApproval.runId],
      current_goal: "Prepare weekly engineering update",
    });
  });
  const otherSessionApproval = seedPendingApproval({
    workspaceId: "ws-alpha",
    sessionId: createdNamed.session_id,
    kind: "External API Call",
    summary: "Notify billing webhook",
    riskLevel: "T3",
  });

  // 3. onGetSessionStatus — returns null for missing/cross-workspace, accurate approval count otherwise
  const missingStatus = await callbacks.onGetSessionStatus({
    workspace_id: "ws-alpha",
    session_id: "sess_does_not_exist",
    external_user_id: "ou_alice",
  });
  assert.equal(missingStatus, null);

  const crossWorkspaceStatus = await callbacks.onGetSessionStatus({
    workspace_id: "ws-beta",
    session_id: createdDefault.session_id,
    external_user_id: "ou_alice",
  });
  assert.equal(crossWorkspaceStatus, null);

  const statusSnapshot = await callbacks.onGetSessionStatus({
    workspace_id: "ws-alpha",
    session_id: createdDefault.session_id,
    external_user_id: "ou_alice",
  });
  assert.ok(statusSnapshot);
  assert.equal(statusSnapshot.session_id, createdDefault.session_id);
  assert.equal(statusSnapshot.title, "IM Task (feishu)");
  assert.equal(statusSnapshot.status, "draft");
  assert.equal(statusSnapshot.pending_approvals, 2);
  assert.equal(statusSnapshot.summary, "Prepare weekly engineering update");

  // 4. onListApprovals — all pending vs filtered by session_id
  const allPending = await callbacks.onListApprovals({
    workspace_id: "ws-alpha",
    external_user_id: "ou_alice",
  });
  assert.equal(allPending.length, 3);

  const scopedPending = await callbacks.onListApprovals({
    workspace_id: "ws-alpha",
    session_id: createdDefault.session_id,
    external_user_id: "ou_alice",
  });
  assert.equal(scopedPending.length, 2);
  assert.deepEqual(
    scopedPending.map((item) => item.approval_id).sort(),
    [directApproval.approvalId, runLinkedApproval.approvalId].sort(),
  );
  const directMapped = scopedPending.find((item) => item.approval_id === directApproval.approvalId);
  assert.ok(directMapped);
  assert.equal(directMapped.title, "Shell Command");
  assert.equal(directMapped.tool_name, "workspace_run_command");
  assert.equal(directMapped.risk_level, "T2");
  assert.equal(directMapped.summary, "Run npm run build in workspace");
  assert.equal(directMapped.session_id, createdDefault.session_id);

  // 5. onResolveApproval — approve, reject, already resolved, not found
  const approveRes = await callbacks.onResolveApproval({
    workspace_id: "ws-alpha",
    approval_id: directApproval.approvalId,
    decision: "approve",
    external_user_id: "ou_alice",
    platform: "feishu",
  });
  assert.equal(approveRes.ok, true);
  assert.equal(approveRes.status, "approved");
  assert.match(approveRes.message || "", /approved by ou_alice/u);

  const persistedApproved = runWithSystemWorkspaceContext("ws-alpha", () =>
    getApproval(directApproval.approvalId),
  );
  assert.ok(persistedApproved);
  assert.equal(persistedApproved.status, "approved");
  assert.equal(persistedApproved.resolved_at, fixedNow);

  // Second resolve on same approval fails cleanly
  const duplicateResolve = await callbacks.onResolveApproval({
    workspace_id: "ws-alpha",
    approval_id: directApproval.approvalId,
    decision: "reject",
    external_user_id: "ou_alice",
    platform: "feishu",
  });
  assert.equal(duplicateResolve.ok, false);
  assert.equal(duplicateResolve.status, "approved");
  assert.match(duplicateResolve.message || "", /already approved/u);

  const rejectRes = await callbacks.onResolveApproval({
    workspace_id: "ws-alpha",
    approval_id: otherSessionApproval.approvalId,
    decision: "reject",
    external_user_id: "zhangsan",
    platform: "wecom",
    reason: "Wait for finance sign-off",
  });
  assert.equal(rejectRes.ok, true);
  assert.equal(rejectRes.status, "rejected");
  assert.match(rejectRes.message || "", /Wait for finance sign-off/u);

  const missingResolve = await callbacks.onResolveApproval({
    workspace_id: "ws-alpha",
    approval_id: "apr_nonexistent",
    decision: "approve",
    external_user_id: "ou_alice",
    platform: "feishu",
  });
  assert.equal(missingResolve.ok, false);
  assert.match(missingResolve.message || "", /not found/u);

  // Verify pending count dropped from 2 -> 1 for createdDefault
  const updatedStatus = await callbacks.onGetSessionStatus({
    workspace_id: "ws-alpha",
    session_id: createdDefault.session_id,
    external_user_id: "ou_alice",
  });
  assert.equal(updatedStatus?.pending_approvals, 1);

  // 6. onDispatchMessage — with approval_card & deliverable_summary, plus auto-create session
  nextTurnResult = {
    replyText: "Drafted the report and requested permission to publish.",
    pendingApproval: {
      approval_id: "apr_turn_1",
      title: "Publish weekly report",
      tool_name: "workspace_publish",
      risk_level: "T2",
      summary: "Upload report.md to shared folder",
      details: { target: "docs/report.md" },
    },
    deliverables: [
      {
        name: "weekly-report.md",
        kind: "document",
        path: "outputs/weekly-report.md",
        summary: "Executive summary and metrics",
      },
    ],
  };

  const dispatched = await callbacks.onDispatchMessage({
    workspace_id: "ws-alpha",
    platform: "feishu",
    session_id: createdDefault.session_id,
    external_user_id: "ou_alice",
    chat_id: "oc_chat_1",
    text: "Generate the weekly report",
    message_id: "om_msg_1",
  });
  assert.equal(turnCalls.length, 1);
  assert.equal(turnCalls[0].sessionId, createdDefault.session_id);
  assert.equal(turnCalls[0].content, "Generate the weekly report");
  assert.equal(turnCalls[0].platform, "feishu");
  assert.equal(turnCalls[0].externalUserId, "ou_alice");
  assert.equal(dispatched.session_id, createdDefault.session_id);
  assert.equal(dispatched.reply_text, "Drafted the report and requested permission to publish.");
  assert.ok(dispatched.approval_card);
  assert.equal(dispatched.approval_card.approval_id, "apr_turn_1");
  assert.equal(dispatched.approval_card.session_id, createdDefault.session_id);
  assert.equal(dispatched.approval_card.tool_name, "workspace_publish");
  assert.equal(dispatched.approval_card.risk_level, "T2");
  assert.deepEqual(dispatched.approval_card.details, { target: "docs/report.md" });
  assert.ok(dispatched.deliverable_summary);
  assert.equal(dispatched.deliverable_summary.status, "waiting_approval");
  assert.equal(dispatched.deliverable_summary.deliverables?.length, 1);
  assert.equal(dispatched.deliverable_summary.deliverables?.[0].name, "weekly-report.md");

  // Dispatch against a nonexistent session_id automatically creates a persisted session
  nextTurnResult = {
    replyText: "Fresh session created automatically.",
    deliverables: {
      title: "Architecture Brief",
      status: "completed",
      summary: "Created architecture brief.",
      items: [{ name: "brief.md", kind: "markdown", path: "brief.md" }],
    },
  };
  const autoCreatedDispatch = await callbacks.onDispatchMessage({
    workspace_id: "ws-alpha",
    platform: "wecom",
    session_id: "sess_missing_from_store",
    external_user_id: "zhangsan",
    text: "Write an architecture brief",
    message_id: "wx_msg_2",
  });
  assert.ok(autoCreatedDispatch.session_id);
  assert.notEqual(autoCreatedDispatch.session_id, "sess_missing_from_store");
  assert.equal(autoCreatedDispatch.deliverable_summary?.title, "Architecture Brief");
  assert.equal(autoCreatedDispatch.deliverable_summary?.status, "completed");
  assert.equal(autoCreatedDispatch.deliverable_summary?.deliverables?.[0].name, "brief.md");
  const autoCreatedRecord = runWithSystemWorkspaceContext("ws-alpha", () =>
    getSession(autoCreatedDispatch.session_id!),
  );
  assert.ok(autoCreatedRecord);
  assert.equal(autoCreatedRecord.metadata.source, "im");
  assert.equal(autoCreatedRecord.metadata.im_platform, "wecom");

  // 7. onStopSession — invokes injected interruptSession, and idle/fallback marks session cancelled
  const stopWithInterrupt = await callbacks.onStopSession({
    workspace_id: "ws-alpha",
    session_id: createdDefault.session_id,
    external_user_id: "ou_alice",
  });
  assert.equal(stopWithInterrupt.ok, true);
  assert.deepEqual(interruptedSessions, [createdDefault.session_id]);
  assert.match(stopWithInterrupt.message || "", /Interrupted active turn/u);

  const missingStop = await callbacks.onStopSession({
    workspace_id: "ws-alpha",
    session_id: "sess_nonexistent",
    external_user_id: "ou_alice",
  });
  assert.equal(missingStop.ok, false);

  // Without interruptSession, onStopSession transitions an idle session to cancelled cleanly
  const idleCallbacks = createControlPlaneImCallbacks({ now: () => fixedNow });
  const stopIdle = await idleCallbacks.onStopSession({
    workspace_id: "ws-alpha",
    session_id: createdNamed.session_id,
    external_user_id: "zhangsan",
  });
  assert.equal(stopIdle.ok, true);
  const cancelledRecord = runWithSystemWorkspaceContext("ws-alpha", () =>
    getSession(createdNamed.session_id),
  );
  assert.equal(cancelledRecord?.status, "cancelled");
  assert.equal(cancelledRecord?.metadata.stopped_by_im_user_id, "zhangsan");

  // Stopping an already-cancelled session succeeds idempotently without throwing
  const stopAlreadyCancelled = await idleCallbacks.onStopSession({
    workspace_id: "ws-alpha",
    session_id: createdNamed.session_id,
    external_user_id: "zhangsan",
  });
  assert.equal(stopAlreadyCancelled.ok, true);
  assert.match(stopAlreadyCancelled.message || "", /already cancelled/u);
});

test("createControlPlaneImCallbacks integrates end-to-end with ImBridgeCore", async (t) => {
  resetTestRoot();
  const tempDir = createTempDir("im-wiring-e2e-");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const callbacks = createControlPlaneImCallbacks({
    runSessionTurn: async ({ content, sessionId }) => ({
      replyText: `Processed: ${content}`,
      sessionId,
      deliverables: [{ name: "summary.txt", kind: "text", path: "summary.txt" }],
    }),
  });

  const bridge = new ImBridgeCore({ dataDir: tempDir, callbacks });
  const pairing = bridge.issuePairingCode("ws-e2e", "feishu");

  const paired = await bridge.handleInboundMessage({
    platform: "feishu",
    workspace_id: "ws-e2e",
    message_id: "m_pair",
    external_user_id: "ou_bob",
    text: `/pair ${pairing.code}`,
  });
  assert.equal(paired.ok, true);
  assert.equal(paired.kind, "paired");

  const reply = await bridge.handleInboundMessage({
    platform: "feishu",
    workspace_id: "ws-e2e",
    message_id: "m_task",
    external_user_id: "ou_bob",
    chat_id: "oc_bob_1",
    text: "Summarize today's commits",
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.kind, "reply");
  assert.ok(reply.session_id);
  assert.match(reply.text, /Processed: Summarize today's commits/u);
  assert.equal(reply.deliverable_summary?.deliverables?.[0].name, "summary.txt");

  const statusReply = await bridge.handleInboundMessage({
    platform: "feishu",
    workspace_id: "ws-e2e",
    message_id: "m_status",
    external_user_id: "ou_bob",
    chat_id: "oc_bob_1",
    text: "/status",
  });
  assert.equal(statusReply.ok, true);
  assert.match(statusReply.text, new RegExp(reply.session_id!, "u"));
  assert.match(statusReply.text, /Pending approvals: 0/u);

  const stopReply = await bridge.handleInboundMessage({
    platform: "feishu",
    workspace_id: "ws-e2e",
    message_id: "m_stop",
    external_user_id: "ou_bob",
    chat_id: "oc_bob_1",
    text: "/stop",
  });
  assert.equal(stopReply.ok, true);
  assert.match(stopReply.text, /Stopped session/u);
});

test("registerComputerUseRoutes handles status, consent validation/toggling, and lock release ownership", async (t) => {
  const tempDir = createTempDir("computer-use-routes-");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const fakeBinaryPath = "/opt/my-mate/bin/agent-desktop";
  const bridge = new AgentDesktopBridge({
    dataDir: tempDir,
    platform: "linux",
    findBinaryImpl: () => fakeBinaryPath,
  });

  const app = express();
  app.use(express.json());
  registerComputerUseRoutes(app, { bridge });

  const server = await startExpressServer(app);
  t.after(() => server.close());

  // 1. GET /api/computer-use/status
  const initialStatusRes = await fetch(`${server.baseUrl}/api/computer-use/status`);
  assert.equal(initialStatusRes.status, 200);
  assert.equal(initialStatusRes.headers.get("cache-control"), "no-store");
  const initialStatus = (await initialStatusRes.json()) as Record<string, unknown>;
  assert.equal(initialStatus.ready, true);
  assert.equal(initialStatus.engine, "agent-desktop");
  assert.equal(initialStatus.platform, "linux");
  assert.equal(initialStatus.binary_path, fakeBinaryPath);
  assert.equal(initialStatus.requires_python, false);
  assert.equal(initialStatus.global_consent, false);
  assert.equal(initialStatus.active_lock_session_id, null);

  // 2. PUT /api/computer-use/consent — invalid bodies rejected with 400
  for (const invalidPayload of [{}, { granted: "true" }, { granted: 1 }, { granted: null }]) {
    const badRes = await fetch(`${server.baseUrl}/api/computer-use/consent`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(invalidPayload),
    });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.headers.get("cache-control"), "no-store");
    const badJson = (await badRes.json()) as Record<string, unknown>;
    assert.equal(badJson.code, "invalid_request");
  }

  // Toggle consent true -> false
  const grantRes = await fetch(`${server.baseUrl}/api/computer-use/consent`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ granted: true }),
  });
  assert.equal(grantRes.status, 200);
  assert.equal(grantRes.headers.get("cache-control"), "no-store");
  const grantedStatus = (await grantRes.json()) as Record<string, unknown>;
  assert.equal(grantedStatus.global_consent, true);
  assert.equal(bridge.hasGlobalConsent(), true);

  const verifyGrantRes = await fetch(`${server.baseUrl}/api/computer-use/status`);
  const verifyGrantJson = (await verifyGrantRes.json()) as Record<string, unknown>;
  assert.equal(verifyGrantJson.global_consent, true);

  const revokeRes = await fetch(`${server.baseUrl}/api/computer-use/consent`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ granted: false }),
  });
  assert.equal(revokeRes.status, 200);
  const revokedStatus = (await revokeRes.json()) as Record<string, unknown>;
  assert.equal(revokedStatus.global_consent, false);
  assert.equal(bridge.hasGlobalConsent(), false);

  // 3. POST /api/computer-use/release-lock — validation, unlocked idempotency, 409 for non-owner, 200 for owner
  for (const invalidLockPayload of [{}, { session_id: "" }, { session_id: "   " }, { session_id: 123 }]) {
    const badLockRes = await fetch(`${server.baseUrl}/api/computer-use/release-lock`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(invalidLockPayload),
    });
    assert.equal(badLockRes.status, 400);
  }

  // Unlocked release succeeds idempotently
  const unlockedRes = await fetch(`${server.baseUrl}/api/computer-use/release-lock`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session_id: "sess_owner_1" }),
  });
  assert.equal(unlockedRes.status, 200);
  const unlockedJson = (await unlockedRes.json()) as {
    ok: boolean;
    released: boolean;
    status: { active_lock_session_id: string | null };
  };
  assert.equal(unlockedJson.ok, true);
  assert.equal(unlockedJson.released, false);
  assert.equal(unlockedJson.status.active_lock_session_id, null);

  // Acquire exclusive lock for sess_owner_1
  bridge.acquireLock("sess_owner_1");
  const lockedStatusRes = await fetch(`${server.baseUrl}/api/computer-use/status`);
  const lockedStatus = (await lockedStatusRes.json()) as Record<string, unknown>;
  assert.equal(lockedStatus.active_lock_session_id, "sess_owner_1");

  // Non-owner receives 409 and lock stays held
  const nonOwnerRes = await fetch(`${server.baseUrl}/api/computer-use/release-lock`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session_id: "sess_other_2" }),
  });
  assert.equal(nonOwnerRes.status, 409);
  const nonOwnerJson = (await nonOwnerRes.json()) as {
    ok: boolean;
    code: string;
    active_lock_session_id: string;
    status: { active_lock_session_id: string | null };
  };
  assert.equal(nonOwnerJson.ok, false);
  assert.equal(nonOwnerJson.code, "computer_use_locked_by_other_session");
  assert.equal(nonOwnerJson.active_lock_session_id, "sess_owner_1");
  assert.equal(nonOwnerJson.status.active_lock_session_id, "sess_owner_1");
  assert.equal(bridge.getActiveLockSessionId(), "sess_owner_1");

  // Owner releases lock successfully
  const ownerReleaseRes = await fetch(`${server.baseUrl}/api/computer-use/release-lock`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session_id: "sess_owner_1" }),
  });
  assert.equal(ownerReleaseRes.status, 200);
  const ownerReleaseJson = (await ownerReleaseRes.json()) as {
    ok: boolean;
    released: boolean;
    status: { active_lock_session_id: string | null };
  };
  assert.equal(ownerReleaseJson.ok, true);
  assert.equal(ownerReleaseJson.released, true);
  assert.equal(ownerReleaseJson.status.active_lock_session_id, null);
  assert.equal(bridge.getActiveLockSessionId(), null);
});

test("getSharedAgentDesktopBridge returns a lazy singleton bound to current DATA_DIR", () => {
  resetTestRoot();
  const first = getSharedAgentDesktopBridge();
  const second = getSharedAgentDesktopBridge();
  assert.equal(first, second);
  assert.equal(first.probeReadiness().engine, "agent-desktop");
  assert.equal(first.probeReadiness().requires_python, false);
});
