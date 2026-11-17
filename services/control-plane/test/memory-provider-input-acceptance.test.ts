import assert from "node:assert/strict";
import { providerInstructionText } from "./provider-instruction-text.js";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const acceptanceDirectory = path.join(process.cwd(), "tmp", "review-current", "memory-acceptance-0916");
fs.mkdirSync(acceptanceDirectory, { recursive: true });
const root = fs.mkdtempSync(path.join(acceptanceDirectory, "run-"));
process.env.MY_MATE_DATA_DIR = root;
process.env.MY_MATE_SQLITE_PATH = path.join(root, "_storage", "control-plane.sqlite3");
process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
process.env.MY_MATE_MEMORY_EMBEDDING_PROVIDER = "disabled";
process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
process.env.MY_MATE_PROVIDER_SECRET_KEY = "test-provider-secret-key-with-at-least-32-characters";

const store = await import("../src/memory-store.js");
const primary = await import("../src/relational/memory/primary-store.js");
const { RelationalDatabase } = await import("../src/db/sqlite-database.js");
const { runRelationalCutover } = await import("../src/relational-cutover.js");
const { runWithRequestContext, runWithSystemWorkspaceContext } = await import("../src/request-security.js");
const { createSession } = await import("../src/session-store.js");
const { createSessionMessage } = await import("../src/session-message-store.js");
const { createMemoryOverlay, listTurnMemoryContexts } = await import("../src/memory-activation-store.js");
const { buildAutomaticMemoryRecallContext } = await import("../src/memory-auto-recall.js");
const { upsertProviderConnection, recordProviderConnectionVerification } = await import("../src/provider-connection-store.js");
const { streamProviderConversationReply } = await import("../src/conversation-provider.js");
const { updateMemorySettings } = await import("../src/memory-settings-store.js");
const { hardPurgeMemory } = await import("../src/memory-operations.js");
const { getSession } = await import("../src/session-store.js");

runRelationalCutover({
  databasePath: process.env.MY_MATE_SQLITE_PATH!,
  dataDir: root,
  domains: ["memory"],
  targetPhase: "relational_primary",
  updatedBy: "memory-provider-input-acceptance",
  runtimeCapabilities: {
    memory: {
      reader: true,
      writer: true,
      isActive: ({ database }) => primary.isMemoryRelationalPrimaryAdapterActive({ database }),
      evidence: "provider input acceptance",
    },
  },
});

test("approved Memory is recalled into a new Session's Provider request without scope or expiry leaks", async () => {
  const owner = "memory-acceptance-owner";
  const allowed = "memory acceptance unique approved release procedure";
  const foreign = "memory acceptance forbidden foreign workspace procedure";
  const agentOnly = "memory acceptance forbidden agent procedure";
  const expired = "memory acceptance forbidden expired procedure";
  const sessionA = createSession({ title: "Memory producer", created_by: owner });
  const candidate = store.createMemoryCandidate({
    proposed_memory: {
      scope_kind: "user",
      scope_id: owner,
      kind: "fact",
      content: allowed,
      source: { origin: "inferred", session_id: sessionA.session_id, action_id: null, provider_id: null, message_ids: [], note: null },
    },
  });
  const approved = store.approveMemoryCandidate(candidate.candidate_id)!;
  assert.equal(approved.memory.content, allowed);
  assert.throws(() => store.approveMemoryCandidate(candidate.candidate_id), /already been resolved/);

  const database = new RelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
  try {
    assert.equal((database.prepare("SELECT count(*) AS count FROM memories WHERE memory_id=?").get(approved.memory.memory_id) as { count: number }).count, 1);
    assert.equal((database.prepare("SELECT count(*) AS count FROM memory_versions WHERE memory_id=?").get(approved.memory.memory_id) as { count: number }).count, 1);
    assert.equal((database.prepare("SELECT count(*) AS count FROM memory_sources WHERE memory_id=?").get(approved.memory.memory_id) as { count: number }).count, 1);
    assert.equal((database.prepare("SELECT status FROM memory_candidates WHERE candidate_id=?").get(candidate.candidate_id) as { status: string }).status, "approved");
  } finally {
    database.close();
  }

  runWithSystemWorkspaceContext("memory-acceptance-foreign", () => {
    store.createMemory({ scope_kind: "workspace", kind: "fact", content: foreign });
  });
  store.createMemory({ scope_kind: "agent", scope_id: "memory-acceptance-agent", kind: "fact", content: agentOnly });
  store.createMemory({ scope_kind: "user", scope_id: owner, kind: "fact", content: expired, expires_at: "2020-01-01T00:00:00.000Z" });

  const connection = upsertProviderConnection({
    connection_id: "memory-input-acceptance",
    name: "Memory Input Acceptance",
    agent_runtime: "glm",
    provider: "anthropic-compatible",
    protocol: "anthropic-messages",
    base_url: "https://memory-input-acceptance.example",
    models: ["memory-input-model"],
    default_model: "memory-input-model",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    api_key: "memory-input-acceptance-secret",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "acceptance fixture",
    duration_ms: 1,
    model: "memory-input-model",
  });

  const sessionB = createSession({
    title: "Memory consumer",
    created_by: owner,
    provider_connection_id: connection.connection_id,
    model: "memory-input-model",
  });
  const userMessage = createSessionMessage({
    session_id: sessionB.session_id,
    role: "user",
    kind: "text",
    content: { text: "What is the memory acceptance unique approved release procedure?" },
  });
  let providerSystem = "";
  const reply = await runWithRequestContext({
    schema_version: 1,
    principal: { principal_id: owner, display_name: "Memory acceptance owner", principal_type: "user" },
    memberships: [{ workspace_id: "default", workspace_name: "Default", role: "owner" }],
    selected_workspace: { workspace_id: "default", workspace_name: "Default", role: "owner" },
    permissions: ["memory.read"],
    auth_method: "bearer",
    issued_at: new Date().toISOString(),
    request_id: "memory-input-acceptance",
  }, () => streamProviderConversationReply({
    session: sessionB,
    messages: [userMessage],
    toolsEnabled: false,
    fetchImpl: async (_url, init) => {
      providerSystem = providerInstructionText(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
      return new Response([
        'data: {"type":"message_start","message":{"model":"memory-input-model","usage":{"input_tokens":1}}}\n\n',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"fixed mock Provider reply"}}\n\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    onDelta: () => {},
  }));

  assert.equal(reply.text, "fixed mock Provider reply");
  assert.equal(reply.evidence.memory_recall?.status, "available");
  assert.match(reply.evidence.memory_context_id || "", /^memctx_/);
  assert.match(providerSystem, /Additional memory activated for this provider turn/);
  assert.match(providerSystem, new RegExp(allowed));
  assert.doesNotMatch(providerSystem, new RegExp(foreign));
  assert.doesNotMatch(providerSystem, new RegExp(agentOnly));
  assert.doesNotMatch(providerSystem, new RegExp(expired));
  assert.ok(listTurnMemoryContexts(sessionB.session_id).some((context) =>
    context.context_id === reply.evidence.memory_context_id &&
    context.entries.some((entry) => entry.memory_id === approved.memory.memory_id && entry.source === "automatic_recall"),
  ));
});

test("automatic Memory recall fails closed without an explicit caller identity", async () => {
  const session = createSession({ title: "Untrusted recall", created_by: "untrusted-session-owner" });
  const message = createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "Recall the approved release procedure." },
  });
  const recall = await buildAutomaticMemoryRecallContext(session, [message]);
  assert.equal(recall.status, "unavailable");
  assert.equal(recall.error_code, "memory_recall_identity_required");
  assert.deepEqual(recall.entries, []);
  assert.equal(recall.text, null);
});

test("a later Provider turn cannot replay purged private recall after Memory is disabled", async () => {
  const owner = "recall-purge-owner";
  const canary = "quasar rollout lesson PRIVATE_RECALL_PURGE_CANARY";
  const memory = store.createMemory({ kind: "lesson", scope_kind: "user", scope_id: owner, sensitivity: "private", content: canary });
  const connection = upsertProviderConnection({
    connection_id: "recall-purge", name: "Recall purge", agent_runtime: "glm", provider: "anthropic-compatible",
    protocol: "anthropic-messages", base_url: "https://purge.example", models: ["memory-input-model"], default_model: "memory-input-model",
    credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "isolated-test-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "mock", duration_ms: 1, model: "memory-input-model" });
  let session = createSession({ title: "Private recall", created_by: owner, provider_connection_id: connection.connection_id, model: "memory-input-model" });
  const messages = [createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Tell me the quasar rollout lesson." } })];
  const caller = {
    schema_version: 1 as const, principal: { principal_id: owner, display_name: owner, principal_type: "user" as const },
    memberships: [{ workspace_id: "default", workspace_name: "Default", role: "owner" as const }],
    selected_workspace: { workspace_id: "default", workspace_name: "Default", role: "owner" as const },
    permissions: ["memory.read", "memory.write", "memory.manage"] as const, auth_method: "bearer" as const,
    issued_at: new Date().toISOString(), request_id: "recall-purge",
  };
  const capture = () => runWithRequestContext(caller, async () => {
    let body = "";
    await streamProviderConversationReply({ session, messages, toolsEnabled: false, onDelta: () => {}, fetchImpl: async (_url, init) => {
      body = String(init?.body);
      return new Response('data: {"type":"message_start","message":{"model":"memory-input-model","usage":{"input_tokens":1}}}\n\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Done."}}\n\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n', { headers: { "content-type": "text/event-stream" } });
    } });
    return body;
  });
  assert.ok((await capture()).includes(canary));
  session = getSession(session.session_id)!;
  try {
    runWithRequestContext(caller, () => { store.deleteMemory(memory.memory_id, owner, memory.version); hardPurgeMemory(memory.memory_id); updateMemorySettings({ enabled: false }); });
    messages.push(createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "What next?" } }));
    assert.ok(!(await capture()).includes(canary), "purged recall must not survive in a historical turn block");
    assert.ok(!JSON.stringify(getSession(session.session_id)?.metadata).includes(canary), "private recall must not be copied into Session metadata");
  } finally { runWithRequestContext(caller, () => updateMemorySettings({ enabled: true })); }
});

test("Provider requests recheck caller identity for frozen core and reused overlay memory", async () => {
  const owner = "frozen-memory-owner";
  const coreText = "Frozen owner private Vega acceptance convention.";
  const overlayText = "Overlay owner private Vega acceptance preference.";
  const workspaceText = "Workspace Vega acceptance reference.";
  store.createMemory({ kind: "preference", scope_kind: "user", scope_id: owner, sensitivity: "private", content: coreText });
  store.createMemory({ kind: "convention", content: workspaceText });
  const connection = upsertProviderConnection({
    connection_id: "frozen-memory-identity", name: "Frozen Memory Identity",
    agent_runtime: "glm", provider: "anthropic-compatible", protocol: "anthropic-messages",
    base_url: "https://frozen-memory.example", models: ["memory-input-model"], default_model: "memory-input-model",
    credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "isolated-memory-test-secret",
    status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "memory-input-model",
  });
  const session = createSession({ title: "Frozen identity", created_by: owner, provider_connection_id: connection.connection_id, model: "memory-input-model" });
  const memory = store.createMemory({ scope_kind: "user", scope_id: owner, sensitivity: "private", content: overlayText });
  createMemoryOverlay({ session, memoryId: memory.memory_id, mode: "session" });
  const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Recall Vega acceptance references." } });
  const capture = async () => {
    let system = "";
    const reply = await streamProviderConversationReply({
      session, messages: [message], toolsEnabled: false, onDelta: () => {},
      fetchImpl: async (_url, init) => {
        system = providerInstructionText(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
        return new Response([
          'data: {"type":"message_start","message":{"model":"memory-input-model","usage":{"input_tokens":1}}}\n\n',
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Reference received."}}\n\n',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });
    return { system, reply };
  };
  const asCaller = (principalId: string) => runWithRequestContext({
    schema_version: 1,
    principal: { principal_id: principalId, display_name: principalId, principal_type: "user" },
    memberships: [{ workspace_id: "default", workspace_name: "Default", role: "owner" }],
    selected_workspace: { workspace_id: "default", workspace_name: "Default", role: "owner" },
    permissions: ["memory.read"], auth_method: "bearer", issued_at: new Date().toISOString(), request_id: `frozen-${principalId}`,
  }, capture);
  const owned = await asCaller(owner);
  assert.ok(owned.system.includes(coreText));
  assert.ok(owned.system.includes(overlayText));

  const anonymous = await capture();
  assert.equal(anonymous.reply.evidence.memory_recall?.error_code, "memory_recall_identity_required");
  assert.equal(anonymous.reply.evidence.memory_context_id, null);
  assert.ok(!anonymous.system.includes(coreText));
  assert.ok(!anonymous.system.includes(overlayText));
  assert.ok(!anonymous.system.includes(workspaceText));

  // Reuse the same source message to exercise the frozen-turn reuse path.
  const foreign = await asCaller("different-memory-reader");
  assert.ok(!foreign.system.includes(coreText));
  assert.ok(!foreign.system.includes(overlayText));
  assert.ok(foreign.system.includes(workspaceText));
  assert.notEqual(foreign.reply.evidence.memory_context_id, owned.reply.evidence.memory_context_id);
  const foreignContext = listTurnMemoryContexts(session.session_id).find((item) => item.context_id === foreign.reply.evidence.memory_context_id);
  assert.ok(foreignContext);
  assert.ok(foreignContext.entries.every((entry) => entry.scope_kind !== "user" || entry.scope_id === "different-memory-reader"));

  // The local development identity does not inherit another user's private data
  // merely because that user authored the session.
  const local = await runWithSystemWorkspaceContext("default", capture);
  assert.ok(!local.system.includes(coreText));
  assert.ok(!local.system.includes(overlayText));
  assert.ok(local.system.includes(workspaceText));
});
