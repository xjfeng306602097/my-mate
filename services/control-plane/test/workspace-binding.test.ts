import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  recordProviderConnectionVerification,
  upsertProviderConnection,
} from "../src/provider-connection-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { createAgentBindingSnapshot, getPublishedAgentVersion, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { acquireConversationTurnLease, releaseConversationTurnLease } from "../src/conversation-turn-lease-store.js";
import { createAgentDag } from "../src/agent-orchestration-store.js";
import { getLocalProject, registerLocalProject } from "../src/local-project-store.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { getBrowserPreview } from "../src/browser-preview-store.js";
import { getRun } from "../src/run-store.js";
import {
  getActiveSessionWorkspaceBinding,
  getWorkspaceBinding,
  registerWorkspaceBinding,
  revokeWorkspaceBinding,
} from "../src/workspace-binding-store.js";
import {
  createStubExecutionAdapter,
  getJson,
  postJson,
  putJson,
  resetTestRoot,
  seedAgentProfile,
  seedSkill,
  seedTemplate,
  startTestServer,
} from "./helpers.js";

test("local Project registrations stay isolated by Control Plane Workspace", () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-project-workspace-"));
  try {
    const first = runWithSystemWorkspaceContext("workspace-a", () => registerLocalProject({
      workspaceId: "workspace-a",
      desktopInstanceId: "desktop-shared",
      capabilityId: "capability-a",
      rootPath: root,
    }));
    const second = runWithSystemWorkspaceContext("workspace-b", () => registerLocalProject({
      workspaceId: "workspace-b",
      desktopInstanceId: "desktop-shared",
      capabilityId: "capability-b",
      rootPath: root,
    }));
    assert.notEqual(second.project_id, first.project_id);
    assert.equal(first.workspace_id, "workspace-a");
    assert.equal(second.workspace_id, "workspace-b");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const scenario of ["write", "read", "denied", "user", "current-user", "other-gate", "active-turn", "active-dag"] as const) {
  test(`trusted Desktop grant repairs only idle legacy bootstrap capabilities (${scenario})`, async () => {
    resetTestRoot();
    getCapabilityPluginHost().resetForTests();
    getCapabilityRegistry().clear();
    getCapabilityPluginHost().discover();
    const connection = upsertProviderConnection({ connection_id: "workspace-repair", name: "Repair", agent_runtime: "glm",
      protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["pro"], default_model: "pro",
      api_key: "test-secret", status: "active" });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
      detail: "fixture", duration_ms: 1, model: "pro" });
    const initial = createAgentBindingSnapshot({ providerConnectionId: connection.connection_id });
    const version = getPublishedAgentVersion(initial.agent_id)!;
    const legacy = upsertAgentDefinition({ agentId: initial.agent_id, name: "Legacy", createdBy: scenario === "user" ? "user" : "system", version: {
      ...version, tool_policy: { ...version.tool_policy,
        allowed_tools: version.tool_policy.allowed_tools.filter(tool => !["workspace_apply_operations", "workspace_run_command"].includes(tool)),
        denied_tools: scenario === "denied" ? ["workspace_apply_operations"] : [] },
      metadata: { ...version.metadata, bootstrap_tool_policy: "registered_v5" },
    } }).version;
    const pinned = createAgentBindingSnapshot({ agentId: initial.agent_id, agentVersion: legacy.version });
    if (scenario === "current-user") upsertAgentDefinition({ agentId: initial.agent_id, name: "User restricted", createdBy: "user", version: {
      ...legacy, tool_policy: { ...legacy.tool_policy, denied_tools: ["workspace_apply_operations"] },
    } });
    const session = createSession({ provider_connection_id: connection.connection_id, model: "pro" });
    session.metadata.agent_binding_snapshot = pinned;
    if (scenario === "other-gate") {
      session.status = "waiting_human";
      session.metadata.pending_gate = "budget_exhausted";
      session.metadata.pending_decision = "Budget approval required.";
    }
    saveSession(session);
    const lease = scenario === "active-turn" ? acquireConversationTurnLease({ workspaceId: "default", sessionId: session.session_id, ownerId: "test" }) : null;
    const dag = scenario === "active-dag" ? createAgentDag({ workspaceId: "default", sessionId: session.session_id,
      idempotencyKey: "active", title: "Active", objective: "Keep pinned", orchestratorBinding: pinned, createdBy: "test" }) : null;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-explicit-repair-"));
    const server = await startTestServer({ desktopBridgeToken: "repair-secret" });
    try {
      const body = { session_id: session.session_id, desktop_instance_id: "desktop", capability_id: "capability",
        root_path: root, access: scenario === "read" ? "snapshot-read" : "sandbox-write", scope: "session" };
      assert.equal((await postJson(`${server.baseUrl}/api/internal/desktop/workspace-bindings`, body)).status, 401);
      assert.equal((getSession(session.session_id)!.metadata.agent_binding_snapshot as typeof pinned).binding_id, pinned.binding_id);
      const response = await postJson(`${server.baseUrl}/api/internal/desktop/workspace-bindings`, body, { authorization: "Bearer repair-secret" });
      assert.equal(response.status, 201, JSON.stringify(response.body));
      const repaired = getSession(session.session_id)!.metadata.agent_binding_snapshot as typeof pinned;
      assert.equal(repaired.tool_policy.allowed_tools.includes("workspace_apply_operations"), scenario === "write" || scenario === "other-gate");
      assert.equal(repaired.provider_connection_id, pinned.provider_connection_id);
      assert.equal(repaired.model, "pro");
      assert.deepEqual(repaired.resolved_route, pinned.resolved_route);
      assert.deepEqual(repaired.workspace_policy, pinned.workspace_policy);
      assert.equal(createAgentBindingSnapshot({ agentId: initial.agent_id, agentVersion: legacy.version }).tool_policy.allowed_tools.includes("workspace_apply_operations"), false);
      if (dag) assert.equal(dag.orchestrator_binding.binding_id, pinned.binding_id);
      if (scenario === "other-gate") {
        const persisted = getSession(session.session_id)!;
        assert.equal(persisted.status, "waiting_human");
        assert.equal(persisted.metadata.pending_gate, "budget_exhausted");
        assert.equal(persisted.metadata.pending_decision, "Budget approval required.");
      }
    } finally {
      if (lease) releaseConversationTurnLease(lease);
      await server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("Desktop binding creates the Project in the Session Workspace", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-project-binding-workspace-"));
  const server = await startTestServer({ desktopBridgeToken: "desktop-workspace-secret" });
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Use this Workspace",
      created_by: "test",
      defer_conversation_reply: true,
    }, { "x-my-mate-workspace-id": "workspace-custom" });
    assert.equal(created.status, 201);
    const sessionId = created.body.session.session_id as string;
    const bound = await postJson(`${server.baseUrl}/api/internal/desktop/workspace-bindings`, {
      session_id: sessionId,
      desktop_instance_id: "desktop-custom",
      capability_id: "capability-custom",
      root_path: root,
      access: "snapshot-read",
      scope: "session",
    }, { authorization: "Bearer desktop-workspace-secret" });
    assert.equal(bound.status, 201, JSON.stringify(bound.body));
    const projectId = bound.body.project.project_id as string;
    assert.equal(getLocalProject(projectId)?.workspace_id, "workspace-custom");
    assert.equal(getSession(sessionId)?.metadata.local_project_id, projectId);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Desktop Workspace Bindings upgrade access in place and never silently downgrade", () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-binding-"));
  try {
    const session = createSession({
      initial_message: "Modify this project",
      created_by: "test",
      autonomy_mode: "autopilot",
    });
    assert.equal(session.metadata.autonomy_mode, "autopilot");
    const readBinding = registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-test",
      capabilityId: "capability-test",
      rootPath: root,
      access: "snapshot-read",
      scope: "session",
    });
    assert.equal(getActiveSessionWorkspaceBinding(session.session_id)?.binding_id, readBinding.binding_id);
    const writeBinding = registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-test",
      capabilityId: "capability-test",
      rootPath: root,
      access: "sandbox-write",
      scope: "session",
    });
    assert.equal(writeBinding.binding_id, readBinding.binding_id);
    assert.equal(writeBinding.access, "sandbox-write");
    assert.equal(getActiveSessionWorkspaceBinding(session.session_id)?.binding_id, writeBinding.binding_id);
    assert.equal(getWorkspaceBinding(readBinding.binding_id)?.status, "active");
    const readAgain = registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-test",
      capabilityId: "capability-test",
      rootPath: root,
      access: "snapshot-read",
      scope: "session",
    });
    assert.equal(readAgain.binding_id, readBinding.binding_id);
    assert.equal(readAgain.access, "sandbox-write");
    assert.equal(revokeWorkspaceBinding(writeBinding.binding_id).status, "revoked");
    assert.equal(getActiveSessionWorkspaceBinding(session.session_id), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("re-registering an identical Desktop Workspace Binding preserves the active authorization", () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-binding-idempotent-"));
  try {
    const session = createSession({
      initial_message: "Edit this project",
      created_by: "test",
    });
    const first = registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-idempotent-test",
      capabilityId: "capability-idempotent-test",
      rootPath: root,
      access: "sandbox-write",
      scope: "session",
    });
    const repeated = registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-idempotent-test",
      capabilityId: "capability-idempotent-test",
      rootPath: root,
      access: "sandbox-write",
      scope: "session",
    });

    assert.equal(repeated.binding_id, first.binding_id);
    assert.equal(getWorkspaceBinding(first.binding_id)?.status, "active");
    assert.equal(getActiveSessionWorkspaceBinding(session.session_id)?.binding_id, first.binding_id);

    const rotated = registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-idempotent-test",
      capabilityId: "capability-rotated-test",
      rootPath: root,
      access: "sandbox-write",
      scope: "session",
    });
    assert.notEqual(rotated.binding_id, first.binding_id);
    assert.equal(getWorkspaceBinding(first.binding_id)?.status, "revoked");
    assert.equal(getActiveSessionWorkspaceBinding(session.session_id)?.binding_id, rotated.binding_id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Desktop bridge authentication registers a public Binding and Session mode remains stable", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-binding-api-"));
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "index.html"), "<!doctype html><title>Preview</title>");
  const server = await startTestServer({ desktopBridgeToken: "desktop-secret" });
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare project work",
      created_by: "test",
      defer_conversation_reply: true,
      autonomy_mode: "review_first",
    });
    const sessionId = created.body.session.session_id as string;
    const rejected = await postJson(`${server.baseUrl}/api/internal/desktop/workspace-bindings`, {
      session_id: sessionId,
      desktop_instance_id: "desktop-test",
      capability_id: "capability-test",
      root_path: root,
      access: "snapshot-read",
      scope: "session",
    });
    assert.equal(rejected.status, 401);
    const registered = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-bindings`,
      {
        session_id: sessionId,
        desktop_instance_id: "desktop-test",
        capability_id: "capability-test",
        root_path: root,
        access: "snapshot-read",
        scope: "session",
      },
      { authorization: "Bearer desktop-secret" },
    );
    assert.equal(registered.status, 201);
    assert.equal(registered.body.binding.access, "snapshot-read");
    assert.equal("root_path" in registered.body.binding, false);
    const publicBinding = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/workspace-binding`);
    assert.equal(publicBinding.body.binding.binding_id, registered.body.binding.binding_id);
    assert.equal(getSession(sessionId)?.metadata.autonomy_mode, "review_first");

    const rejectedPreview = await postJson(
      `${server.baseUrl}/api/internal/desktop/sessions/${sessionId}/browser-previews`,
      {
        preview_session_id: "preview_wrong_capability",
        allowed_origin: "http://127.0.0.1:4321",
        entry_relative_path: "dist/index.html",
        root_relative_path: "dist",
        desktop_instance_id: "desktop-test",
        desktop_runtime_id: "runtime-test",
        workspace_capability_id: "forged-capability",
        status: "ready",
      },
      { authorization: "Bearer desktop-secret" },
    );
    assert.equal(rejectedPreview.status, 409);
    assert.equal(rejectedPreview.body.code, "workspace_binding_invalid");

    const registeredPreview = await postJson(
      `${server.baseUrl}/api/internal/desktop/sessions/${sessionId}/browser-previews`,
      {
        preview_session_id: "preview_bound-workspace",
        allowed_origin: "http://127.0.0.1:4321",
        entry_relative_path: "dist/index.html",
        root_relative_path: "dist",
        desktop_instance_id: "desktop-test",
        desktop_runtime_id: "runtime-test",
        workspace_capability_id: "capability-test",
        status: "ready",
      },
      { authorization: "Bearer desktop-secret" },
    );
    assert.equal(registeredPreview.status, 201);
    assert.equal(registeredPreview.body.preview.session_id, sessionId);
    assert.equal("source_root" in registeredPreview.body.preview, false);
    assert.equal("workspace_capability_digest" in registeredPreview.body.preview, false);
    assert.equal(getBrowserPreview(sessionId, "preview_bound-workspace")?.workspace_binding_id, registered.body.binding.binding_id);
    assert.match(getBrowserPreview(sessionId, "preview_bound-workspace")?.preview_root_fingerprint || "", /^[a-f0-9]{64}$/u);

    const patchUrl = `${server.baseUrl}/api/internal/desktop/sessions/${sessionId}/browser-previews/preview_bound-workspace`;
    const missingAttestation = await fetch(patchUrl, {
      method: "PATCH",
      headers: { authorization: "Bearer desktop-secret", "content-type": "application/json" },
      body: JSON.stringify({ status: "ready" }),
    });
    assert.equal(missingAttestation.status, 400);
    const patched = await fetch(patchUrl, {
      method: "PATCH",
      headers: { authorization: "Bearer desktop-secret", "content-type": "application/json" },
      body: JSON.stringify({
        expected_revision: registeredPreview.body.desktop_preview.state_revision,
        desktop_runtime_id: "runtime-test",
        workspace_binding_id: registered.body.binding.binding_id,
        workspace_capability_id: "capability-test",
        status: "ready",
        mounted: true,
      }),
    });
    assert.equal(patched.status, 200);
    const stalePatch = await fetch(patchUrl, {
      method: "PATCH",
      headers: { authorization: "Bearer desktop-secret", "content-type": "application/json" },
      body: JSON.stringify({
        expected_revision: registeredPreview.body.desktop_preview.state_revision,
        desktop_runtime_id: "runtime-test",
        workspace_binding_id: registered.body.binding.binding_id,
        workspace_capability_id: "capability-test",
        status: "loading",
      }),
    });
    assert.equal(stalePatch.status, 409);

    const revoked = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-bindings/${encodeURIComponent(registered.body.binding.binding_id)}/revoke`,
      {},
      { authorization: "Bearer desktop-secret" },
    );
    assert.equal(revoked.status, 200);
    assert.deepEqual(revoked.body.closed_preview_session_ids, ["preview_bound-workspace"]);
    assert.equal(getBrowserPreview(sessionId, "preview_bound-workspace")?.status, "closed");

    const updated = await putJson(`${server.baseUrl}/api/sessions/${sessionId}/autopilot`, {
      mode: "assisted",
    });
    assert.equal(updated.status, 200);
    assert.equal(getSession(sessionId)?.metadata.autonomy_mode, "assisted");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a read-only Desktop Binding gates mutable Runs and a write Binding routes by trusted id", async () => {
  resetTestRoot();
  seedSkill({ skill_id: "coding-agent", name: "Coding Agent" });
  seedSkill({ skill_id: "artifact-code", name: "Code Artifact" });
  seedSkill({ skill_id: "test-driven-development", name: "Test Driven Development" });
  const connection = upsertProviderConnection({
    connection_id: "workspace-binding-provider",
    name: "Workspace Binding Provider",
    agent_runtime: "codex",
    provider: "openai",
    protocol: "codex-appserver",
    base_url: null,
    models: ["gpt-test"],
    default_model: "gpt-test",
    credential_source: "managed",
    api_key: "workspace-binding-test-secret",
    credential_env: "OPENAI_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: "2026-07-21T00:00:00.000Z",
    detail: "verified for test",
    duration_ms: 1,
    model: "gpt-test",
  });
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend",
    runtime_agent_ref: "backend",
    agent_runtime: "codex",
    provider_connection_id: connection.connection_id,
    default_skills: ["coding-agent"],
  });
  seedAgentProfile({
    profile_id: "default-agent",
    name: "Default Agent",
    runtime_agent_ref: "default",
    agent_runtime: "codex",
    provider_connection_id: connection.connection_id,
  });
  seedTemplate();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-binding-run-"));
  const server = await startTestServer({
    executionAdapter: createStubExecutionAdapter(),
    desktopBridgeToken: "desktop-run-secret",
  });
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Modify the selected project",
      created_by: "test",
      defer_conversation_reply: true,
      autonomy_mode: "assisted",
    });
    const sessionId = created.body.session.session_id as string;
    registerWorkspaceBinding({
      workspaceId: "default",
      sessionId,
      desktopInstanceId: "desktop-test",
      capabilityId: "capability-test",
      rootPath: root,
      access: "snapshot-read",
      scope: "session",
    });
    const gated = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      template_id: "mobile-test-template",
      inputs: { goal: "Modify the selected project" },
      validation_mode: "strict",
    });
    assert.equal(gated.status, 409);
    assert.equal(gated.body.code, "workspace_authorization_required");
    assert.equal(getSession(sessionId)?.metadata.pending_gate, "workspace_authorization");

    const authorized = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-bindings`,
      {
        session_id: sessionId,
        desktop_instance_id: "desktop-test",
        capability_id: "capability-test",
        root_path: root,
        access: "sandbox-write",
        scope: "session",
      },
      { authorization: "Bearer desktop-run-secret" },
    );
    const writeBinding = authorized.body.binding;
    assert.equal(getSession(sessionId)?.metadata.pending_gate, null);
    const started = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/runs`, {
      template_id: "mobile-test-template",
      inputs: { goal: "Modify the selected project", project_local_repo: "C:/forged/path" },
      validation_mode: "strict",
    });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.equal(started.body.messages?.[1]?.content?.execution_kind, "legacy_test_harness");
    const run = getRun(String(started.body.run_id));
    assert.equal(run?.workspace_binding_id, writeBinding.binding_id);
    assert.equal(run?.inputs.project_local_repo, undefined);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
