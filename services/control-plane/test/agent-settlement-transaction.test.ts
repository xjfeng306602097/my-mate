import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-settlement-"));
process.env.MY_MATE_DATA_DIR = root;
process.env.MY_MATE_SQLITE_PATH = path.join(root, "_storage", "control-plane.sqlite3");
process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
process.env.MY_MATE_PROVIDER_SECRET_KEY = "settlement-test-secret-key-at-least-32";

const { overrideDataDir } = await import("../src/config.js");
const storage = await import("../src/storage-backend.js");
const { createSession, getSession, saveSession } = await import("../src/session-store.js");
const { listSessionMessages, saveSessionMessage } = await import("../src/session-message-store.js");
const { runRelationalCutover } = await import("../src/relational-cutover.js");
const { isConversationRelationalPrimaryAdapterActive } = await import("../src/relational/conversation/primary-store.js");
const { isWorkflowRuntimeRelationalPrimaryAdapterActive } = await import("../src/relational/workflow/primary-store.js");
const { createAgentRun, getAgentRun, saveAgentRun, createAgentBindingSnapshot, upsertAgentDefinition } = await import("../src/agent-runtime-store.js");
const { recordProviderConnectionVerification, upsertProviderConnection } = await import("../src/provider-connection-store.js");

test("Agent settlement atomically commits or rolls back relational usage, Session state and its published message", () => {
  overrideDataDir(root);
  storage.setJsonStorageBackend(storage.createJsonStorageBackend("sqlite"));
  const provider = upsertProviderConnection({ connection_id: "settlement", name: "Settlement", agent_runtime: "glm",
    provider: "glm", protocol: "openai-compatible", base_url: "https://provider.example", models: ["settlement-model"],
    default_model: "settlement-model", api_key: "fixture-secret", credential_source: "managed", credential_env: "GLM_API_KEY",
    status: "active", metadata: {} });
  recordProviderConnectionVerification(provider.connection_id, { status: "verified", tested_at: new Date().toISOString(),
    model: "settlement-model", detail: "fixture", duration_ms: 1 });
  upsertAgentDefinition({ agentId: "settlement", name: "Settlement", createdBy: "test", version: {
    model_policy: { deployment_id: null, provider_connection_id: provider.connection_id, model: "settlement-model", allow_runtime_override: false },
  } });
  const binding = createAgentBindingSnapshot({ agentId: "settlement" });
  const session = createSession({ title: "Settlement", created_by: "test", defer_conversation_reply: true });
  const run = createAgentRun({ workspaceId: "default", kind: "continuation", bindingSnapshot: binding, sessionId: session.session_id });
  runRelationalCutover({ databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir: root,
    domains: ["conversation", "workflow-runtime"], targetPhase: "relational_primary", updatedBy: "test",
    runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: isConversationRelationalPrimaryAdapterActive, evidence: "settlement" },
      "workflow-runtime": { reader: true, writer: true, isActive: isWorkflowRuntimeRelationalPrimaryAdapterActive, evidence: "settlement" },
    } });
  const settle = () => {
    const currentSession = getSession(session.session_id)!;
    currentSession.current_plan_summary = "Settled";
    saveSession(currentSession);
    const currentRun = getAgentRun(run.agent_run_id)!;
    currentRun.status = "completed";
    currentRun.finished_at = new Date().toISOString();
    currentRun.metadata = { usage_summary: { total_tokens: 123, input_token_accounting: "reported" } };
    saveAgentRun(currentRun);
    saveSessionMessage({ message_id: "settlement-receipt", session_id: session.session_id, role: "orchestrator",
      kind: "text", created_at: new Date().toISOString(), linked_run_id: null, linked_node_run_id: null,
      content: { text: "Settled", usage_receipt_run_id: run.agent_run_id } });
  };
  assert.throws(() => storage.runJsonStorageTransaction(() => {
    settle();
    assert.equal(listSessionMessages(session.session_id).length, 1);
    throw new Error("Fault before settlement commit");
  }), /Fault before settlement commit/);
  assert.equal(getSession(session.session_id)?.current_plan_summary, session.current_plan_summary);
  assert.equal(getAgentRun(run.agent_run_id)?.status, "running");
  assert.equal(getAgentRun(run.agent_run_id)?.metadata.usage_summary, undefined);
  assert.equal(listSessionMessages(session.session_id).length, 0);
  let invocations = 0;
  storage.runJsonStorageTransaction(() => {
    invocations += 1;
    settle();
  });
  assert.equal(invocations, 1);
  assert.equal(getAgentRun(run.agent_run_id)?.status, "completed");
  assert.equal((getAgentRun(run.agent_run_id)?.metadata.usage_summary as Record<string, unknown>).total_tokens, 123);
  assert.equal(listSessionMessages(session.session_id).length, 1);
});
