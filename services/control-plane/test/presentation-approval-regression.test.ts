import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createConversationAction,
  getConversationAction,
  markConversationActionApproved,
  markConversationActionPendingApproval,
} from "../src/conversation-action-store.js";
import { executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { createSession } from "../src/session-store.js";
import { getSkillHost } from "../src/skill-host.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

test("Presentation Skill exposes the governed presentation_create tool", () => {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityPluginHost().discover();
  const presentationTool = getConversationToolDefinitions("default")
    .find((definition) => definition.name === "presentation_create");
  assert.ok(presentationTool);
  const required = Array.isArray(presentationTool.input_schema.required)
    ? presentationTool.input_schema.required as string[]
    : [];
  assert.equal(required.includes("presentation"), true);

  const presentationSkill = getSkillHost().discover()
    .find((item) => item.skill_id === "artifact-presentation");
  assert.equal(presentationSkill?.status, "ready");
  assert.equal(presentationSkill?.allowed_tools.includes("presentation_create"), true);
  const session = createSession({ initial_message: "Create a deck", created_by: "test" });
  const loaded = getSkillHost().load({
    workspaceId: "default",
    session,
    skillId: "artifact-presentation",
    actionId: "presentation-skill-load",
  });
  assert.match(loaded.instructions, /Never hand-write OOXML/u);
});

test("public sandbox commands persist a durable Desktop approval request before waiting", async () => {
  resetTestRoot();
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-public-approval-"));
  try {
    const session = createSession({ initial_message: "Run one public network command", created_by: "test" });
    registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-public-approval",
      capabilityId: "workspace-public-approval",
      rootPath: workspaceRoot,
      access: "sandbox-write",
      scope: "session",
    });
    let approvalObserved = false;
    const result = await executeConversationTool({
      session,
      call: {
        id: "public-command-call",
        name: "workspace_run_command",
        arguments: {
          idempotency_key: "public-command-approval-1",
          command: "node",
          args: ["--version"],
          network: "public",
        },
      },
      onDesktopCapability: async (request) => {
        const pending = getConversationAction(session.session_id, request.action_id);
        assert.equal(pending?.status, "pending_approval");
        assert.equal(pending?.approval_id, `conversation_${request.action_id}`);
        assert.deepEqual(pending?.approval_request, {
          type: "capability.approve",
          capability_id: "workspace_run_command",
          executor: "worker",
          risk_level: "T2",
          arguments: {
            idempotency_key: "public-command-approval-1",
            command: "node",
            args: ["--version"],
            network: "public",
          },
        });
        approvalObserved = true;
        markConversationActionApproved(pending!);
      },
      runWorkspaceCommand: async () => ({ ok: true, exit_code: 0, stdout: "v-test" }) as never,
    });
    assert.equal(approvalObserved, true);
    assert.equal(result.is_error, false);
  } finally {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test("Conversation approvals appear in Inbox APIs but cannot bypass Desktop attestation", async () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Create a presentation", created_by: "test" });
  const pending = markConversationActionPendingApproval(createConversationAction({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    toolCallId: "presentation-call",
    toolName: "presentation_create",
    arguments: { output_name: "research.pptx" },
    riskLevel: "T2",
    executor: "runtime-worker",
  }), {
    type: "capability.approve",
    capability_id: "presentation_create",
    executor: "worker",
    risk_level: "T2",
    arguments: { output_name: "research.pptx" },
  });
  const server = await startTestServer();
  try {
    const approvals = await getJson(`${server.baseUrl}/api/approvals`);
    assert.equal(approvals.status, 200);
    const item = (approvals.body.items as Array<Record<string, unknown>>)
      .find((approval) => approval.approval_id === pending.approval_id);
    assert.equal(item?.source, "conversation_action");
    assert.equal(item?.session_id, session.session_id);
    assert.equal(item?.action_id, pending.action_id);
    assert.equal(item?.desktop_required, true);
    assert.equal(item?.kind, "Presentation generation");

    const detail = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(
      detail.body.pending_approvals.some((approval: Record<string, unknown>) => approval.approval_id === pending.approval_id),
      true,
    );

    assert.equal(getConversationAction(session.session_id, pending.action_id)?.status, "pending_approval");
    const beforeBypass = await getJson(`${server.baseUrl}/api/approvals`);
    assert.equal(
      beforeBypass.body.items.some((approval: Record<string, unknown>) => approval.approval_id === pending.approval_id),
      true,
    );
    const bypass = await postJson(
      `${server.baseUrl}/api/approvals/${encodeURIComponent(pending.approval_id!)}/approve`,
      {},
    );
    assert.equal(bypass.status, 409, `${pending.approval_id}: ${JSON.stringify(bypass.body)}`);
    assert.equal(bypass.body.code, "desktop_attestation_required");
  } finally {
    await server.close();
  }
});
