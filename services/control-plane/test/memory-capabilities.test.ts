import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import {
  approveMemoryCandidate,
  createMemory,
  getMemory,
  listMemories,
  listMemoryCandidates,
} from "../src/memory-store.js";
import { createMemoryOverlay, freezeTurnMemoryContext, revokeMemoryOverlay } from "../src/memory-activation-store.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { updateMemorySettings } from "../src/memory-settings-store.js";
import { ensureCoreMemorySnapshot } from "../src/memory-snapshot-store.js";
import { MEMORY_SNAPSHOTS_DIR } from "../src/config.js";
import { getJsonStorageBackend } from "../src/storage-backend.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { saveTaskWorkspace } from "../src/task-workspace-store.js";
import type { AgentBindingSnapshot, AutopilotMode, SessionRecord } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

function sessionWithUserTurn(mode: AutopilotMode, text: string): SessionRecord {
  const session = createSession({
    initial_message: text,
    created_by: "memory-user",
    autonomy_mode: mode,
  });
  session.metadata.agent_binding_snapshot = {
    memory_policy: {
      enabled: true,
      automatic_recall: true,
      write_mode: "automatic",
    },
  } as AgentBindingSnapshot;
  createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text },
  });
  return session;
}

async function callTool(
  session: SessionRecord,
  name: string,
  args: Record<string, unknown>,
) {
  const callId = `call-${name}-${Math.random().toString(36).slice(2, 8)}`;
  const argumentsWithPolicy = ["memory_remember", "memory_forget"].includes(name)
    ? { ...args, idempotency_key: `${session.session_id}:${callId}` }
    : args;
  return await executeConversationTool({
    session,
    call: {
      id: callId,
      name,
      arguments: argumentsWithPolicy,
    },
  });
}

test("memory.core tools enforce autonomy policy through Conversation Actions", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  try {
    const plugins = host.discover();
    assert.equal(plugins.find((item) => item.plugin_id === "memory.core")?.status, "ready");
    const definitions = getConversationToolDefinitions();
    for (const name of ["memory_search", "memory_remember", "memory_forget"]) {
      assert.equal(definitions.some((tool) => tool.name === name), true);
    }

    const reviewSession = sessionWithUserTurn("review_first", "请记住，我偏好简洁、有证据的技术说明。");
    const reviewWrite = await callTool(reviewSession, "memory_remember", {
      content: "User prefers concise, evidence-backed technical explanations.",
      kind: "preference",
      scope_kind: "user",
      confidence: 1,
      importance: 0.8,
    });
    assert.equal(reviewWrite.is_error, false);
    assert.equal(reviewWrite.content.outcome, "pending_review");
    assert.equal(listMemories().length, 0);
    const reviewCandidate = listMemoryCandidates()[0]!;
    assert.equal(reviewCandidate.operation, "create");
    assert.equal(reviewCandidate.autonomy_mode, "review_first");
    assert.equal(reviewCandidate.proposed_memory?.source.action_id, reviewWrite.action_id);
    const approvedReview = approveMemoryCandidate(reviewCandidate.candidate_id);
    assert.equal(approvedReview?.memory.status, "active");

    const assistedExplicit = sessionWithUserTurn("assisted", "Remember that generated deliverables belong in outputs.");
    const assistedWrite = await callTool(assistedExplicit, "memory_remember", {
      content: "Generated deliverables belong in the outputs directory.",
      kind: "convention",
      confidence: 1,
    });
    assert.equal(assistedWrite.content.outcome, "pending_review");

    const assistedInferred = sessionWithUserTurn("assisted", "I usually prefer TypeScript for services.");
    const inferredWrite = await callTool(assistedInferred, "memory_remember", {
      content: "User usually prefers TypeScript for services.",
      kind: "preference",
      scope_kind: "user",
      confidence: 0.9,
    });
    assert.equal(inferredWrite.content.outcome, "stored");

    const autopilotLowRisk = sessionWithUserTurn("autopilot", "The project uses pnpm workspaces.");
    const autopilotWrite = await callTool(autopilotLowRisk, "memory_remember", {
      content: "The project uses pnpm workspaces.",
      kind: "fact",
      confidence: 0.95,
    });
    assert.equal(autopilotWrite.content.outcome, "stored");

    const autopilotUncertain = sessionWithUserTurn("autopilot", "The deployment might use Kubernetes.");
    const uncertainWrite = await callTool(autopilotUncertain, "memory_remember", {
      content: "The deployment uses Kubernetes.",
      kind: "fact",
      confidence: 0.6,
    });
    assert.equal(uncertainWrite.content.outcome, "pending_review");

    const secretWrite = await callTool(assistedExplicit, "memory_remember", {
      content: "api_key=sk-abcdefghijklmnopqrstuvwxyz123456",
      kind: "fact",
    });
    assert.equal(secretWrite.is_error, true);
    assert.equal(secretWrite.content.code, "memory_sensitive_content");

    // The "outputs directory" convention is team-scoped and now stays reviewed,
    // so seed an equivalent committed memory for the search/privacy/forget coverage.
    createMemory({
      scope_kind: "workspace",
      scope_id: "default",
      content: "Generated deliverables belong in the outputs directory.",
      kind: "convention",
    });

    const search = await callTool(assistedExplicit, "memory_search", {
      query: "outputs directory",
      limit: 10,
    });
    assert.equal(search.is_error, false);
    assert.equal(search.content.count, 1);
    const searchItems = search.content.memories as Array<{ memory_id: string }>;
    const outputMemoryId = searchItems[0]!.memory_id;

    createMemory({
      content: "The outputs directory contains a restricted deployment secret reference.",
      kind: "fact",
      sensitivity: "restricted",
    });
    createMemory({
      content: "Another user prefers the outputs directory for exports.",
      kind: "preference",
      scope_kind: "user",
      scope_id: "another-user",
    });
    const privacySearch = await callTool(assistedExplicit, "memory_search", {
      query: "outputs directory",
      limit: 10,
    });
    assert.equal(privacySearch.content.count, 1);

    const forgetSession = sessionWithUserTurn("review_first", "请删除这条记忆，忘记 outputs 目录约定。");
    const forget = await callTool(forgetSession, "memory_forget", {
      memory_id: outputMemoryId,
      reason: "User explicitly asked to remove it.",
    });
    assert.equal(forget.content.outcome, "pending_review");
    const deleteCandidate = listMemoryCandidates().find((item) => item.operation === "delete");
    assert.ok(deleteCandidate);
    assert.equal(deleteCandidate.source.action_id, forget.action_id);
    assert.equal(getMemory(outputMemoryId)?.status, "active");
    const approvedDelete = approveMemoryCandidate(deleteCandidate.candidate_id);
    assert.equal(approvedDelete?.memory.status, "deleted");
    assert.equal(getMemory(outputMemoryId)?.status, "deleted");
  } finally {
    host.resetForTests();
    registry.clear();
  }
});

test("Agent-scoped Memory requires the Session's bound Agent identity", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  try {
    host.discover();
    updateMemorySettings({ scope_policy: { agent_memory_enabled: true } });
    const alpha = sessionWithUserTurn("assisted", "Find the shared Agent memory.");
    alpha.metadata.agent_binding_snapshot = { agent_id: "agent-alpha", memory_policy: { enabled: true, automatic_recall: true, write_mode: "review" } } as AgentBindingSnapshot;
    const beta = sessionWithUserTurn("assisted", "Find the shared Agent memory.");
    beta.metadata.agent_binding_snapshot = { agent_id: "agent-beta", memory_policy: { enabled: true, automatic_recall: true, write_mode: "review" } } as AgentBindingSnapshot;
    const alphaMemory = createMemory({ scope_kind: "agent", scope_id: "agent-alpha", content: "Agent Alpha owns the Vega deployment lesson." });
    const betaMemory = createMemory({ scope_kind: "agent", scope_id: "agent-beta", content: "Agent Beta owns the Vega deployment lesson." });

    const attemptedWrite = await callTool(alpha, "memory_remember", {
      scope_kind: "agent",
      scope_id: "agent-beta",
      content: "Agent Alpha owns the Vega implementation convention.",
      kind: "convention",
    });
    assert.equal(attemptedWrite.is_error, false);
    assert.equal(listMemoryCandidates().some((candidate) => candidate.proposed_memory?.scope_kind === "agent" && candidate.proposed_memory.scope_id === "agent-beta"), false);

    const betaSearch = await callTool(beta, "memory_search", {
      query: "Vega deployment lesson",
      scope_kind: "agent",
      scope_id: "agent-alpha",
    });
    assert.equal(betaSearch.is_error, false);
    assert.deepEqual((betaSearch.content.memories as Array<{ memory_id: string }>).map((memory) => memory.memory_id), []);

    const ownSearch = await callTool(alpha, "memory_search", {
      query: "Vega deployment lesson",
      scope_kind: "agent",
      scope_id: "agent-alpha",
    });
    assert.deepEqual((ownSearch.content.memories as Array<{ memory_id: string }>).map((memory) => memory.memory_id), [alphaMemory.memory_id]);
    assert.throws(() => createMemoryOverlay({ session: beta, memoryId: alphaMemory.memory_id, mode: "next_turn" }), /not available/u);
    assert.equal(createMemoryOverlay({ session: beta, memoryId: betaMemory.memory_id, mode: "next_turn" }).memory_id, betaMemory.memory_id);

    const snapshot = ensureCoreMemorySnapshot(alpha);
    getJsonStorageBackend().writeJson(
      path.join(MEMORY_SNAPSHOTS_DIR, "default", `${encodeURIComponent(alpha.session_id)}.json`),
      {
        ...snapshot,
        entries: [{
          memory_id: alphaMemory.memory_id,
          memory_version: alphaMemory.version,
          scope_kind: alphaMemory.scope_kind,
          scope_id: alphaMemory.scope_id,
          kind: alphaMemory.kind,
          content: alphaMemory.content,
          confidence: alphaMemory.confidence,
          importance: alphaMemory.importance,
          sensitivity: alphaMemory.sensitivity,
          tags: alphaMemory.tags,
          source: alphaMemory.source,
          updated_at: alphaMemory.updated_at,
        }],
      },
    );
    alpha.metadata.agent_binding_snapshot = { agent_id: "agent-beta" } as AgentBindingSnapshot;
    assert.equal(ensureCoreMemorySnapshot(alpha).entries.some((entry) => entry.memory_id === alphaMemory.memory_id), false);
  } finally {
    host.resetForTests();
    registry.clear();
  }
});

test("memory_search uses the Session Workspace without an ambient request context", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  try {
    host.discover();
    const session = runWithSystemWorkspaceContext("background-workspace", () => createSession({
      workspace_id: "background-workspace",
      initial_message: "Find the background memory.",
      created_by: "memory-user",
    }));
    const memory = runWithSystemWorkspaceContext("background-workspace", () => createMemory({
      scope_kind: "workspace",
      scope_id: "background-workspace",
      content: "Background Workspace contains the Orion operating convention.",
    }));
    const result = await callTool(session, "memory_search", { query: "Orion operating convention" });
    assert.equal(result.is_error, false);
    assert.deepEqual((result.content.memories as Array<{ memory_id: string }>).map((item) => item.memory_id), [memory.memory_id]);
  } finally {
    host.resetForTests();
    registry.clear();
  }
});

test("Session creation freezes core Memory from its explicit Workspace without ambient context", () => {
  resetTestRoot();
  const memory = runWithSystemWorkspaceContext("background-workspace", () => createMemory({
    scope_kind: "workspace",
    scope_id: "background-workspace",
    content: "Background Workspace owns this frozen core convention.",
    kind: "convention",
  }));
  const session = createSession({
    workspace_id: "background-workspace",
    title: "No ambient workspace",
    created_by: "memory-user",
  });
  const snapshot = ensureCoreMemorySnapshot(session);
  assert.equal(snapshot.workspace_id, "background-workspace");
  assert.equal(snapshot.entries.some((entry) => entry.memory_id === memory.memory_id), true);
  assert.throws(() => runWithSystemWorkspaceContext("other-workspace", () => ensureCoreMemorySnapshot(session)), /WORKSPACE_SCOPE_MISMATCH/u);
});

test("Agent rebinding excludes queued overlays and invalidates frozen Agent context", () => {
  resetTestRoot();
  updateMemorySettings({ scope_policy: { agent_memory_enabled: true } });
  const session = createSession({ title: "Agent overlay rebind", created_by: "memory-user" });
  session.metadata.agent_binding_snapshot = { agent_id: "agent-alpha" } as AgentBindingSnapshot;
  const alphaMemory = createMemory({ scope_kind: "agent", scope_id: "agent-alpha", content: "Alpha-only deployment convention." });
  const alphaEntry = {
    memory_id: alphaMemory.memory_id,
    memory_version: alphaMemory.version,
    scope_kind: alphaMemory.scope_kind,
    scope_id: alphaMemory.scope_id,
    kind: alphaMemory.kind,
    sensitivity: alphaMemory.sensitivity as "normal" | "private",
    content: alphaMemory.content,
    content_digest: "alpha-memory",
  };
  createMemoryOverlay({ session, memoryId: alphaMemory.memory_id, mode: "next_turn" });
  createMemoryOverlay({ session, memoryId: alphaMemory.memory_id, mode: "session" });

  const frozen = freezeTurnMemoryContext({
    session,
    sourceUserMessageId: "same-turn",
    providerConnectionId: null,
    model: null,
    coreEntries: [],
    automaticEntries: [{ ...alphaEntry, source: "automatic_recall" }],
    prompt: "test",
  });
  assert.equal(frozen.snapshot.entries.some((entry) => entry.memory_id === alphaMemory.memory_id), true);

  session.metadata.agent_binding_snapshot = { agent_id: "agent-beta" } as AgentBindingSnapshot;
  const rebound = freezeTurnMemoryContext({
    session,
    sourceUserMessageId: "same-turn",
    providerConnectionId: null,
    model: null,
    coreEntries: [],
    automaticEntries: [],
    prompt: "test",
  });
  assert.equal(rebound.reused, false);
  assert.equal(rebound.snapshot.entries.some((entry) => entry.memory_id === alphaMemory.memory_id), false);

  updateMemorySettings({ scope_policy: { agent_memory_enabled: false } });
  const disabled = freezeTurnMemoryContext({
    session,
    sourceUserMessageId: "agent-disabled",
    providerConnectionId: null,
    model: null,
    coreEntries: [],
    automaticEntries: [{ ...alphaEntry, source: "automatic_recall" }],
    prompt: "test",
  });
  assert.equal(disabled.snapshot.entries.some((entry) => entry.memory_id === alphaMemory.memory_id), false);
});

for (const policy of ["workspace", "agent"] as const) test(`disabling ${policy} automatic recall invalidates the same turn without dropping its explicit next-turn overlay`, () => {
  resetTestRoot();
  const session = createSession({ title: "Recall policy change", created_by: "memory-user" });
  const automatic = createMemory({ content: "Recall-only launch lesson.", kind: "lesson" });
  const manual = createMemory({ content: "Explicitly selected launch lesson.", kind: "lesson" });
  createMemoryOverlay({ session, memoryId: manual.memory_id, mode: "next_turn" });
  const input = {
    session, sourceUserMessageId: "same-turn", providerConnectionId: null, model: null, coreEntries: [], prompt: "launch",
    automaticEntries: [{ memory_id: automatic.memory_id, memory_version: automatic.version, source: "automatic_recall" as const,
      scope_kind: automatic.scope_kind, scope_id: automatic.scope_id, kind: automatic.kind, sensitivity: "normal" as const,
      content: automatic.content, content_digest: "launch-lesson" }],
  };
  const first = freezeTurnMemoryContext(input);
  assert.equal(first.snapshot.entries.length, 2);
  if (policy === "workspace") updateMemorySettings({ automatic_recall: { enabled: false } });
  else session.metadata.agent_binding_snapshot = { memory_policy: { enabled: true, automatic_recall: false, write_mode: "review" } } as AgentBindingSnapshot;
  const retry = freezeTurnMemoryContext({ ...input, automaticEntries: [] });
  assert.equal(retry.reused, false);
  assert.deepEqual(retry.snapshot.entries.map((entry) => entry.memory_id), [manual.memory_id]);
  assert.equal(freezeTurnMemoryContext({ ...input, automaticEntries: [] }).reused, true);
  const next = freezeTurnMemoryContext({ ...input, sourceUserMessageId: "next-turn", automaticEntries: [] });
  assert.equal(next.snapshot.entries.length, 0, "one-turn overlays must stay limited to their original user turn");
});

test("disabling project memory invalidates frozen recall and prevents project overlay activation", () => {
  resetTestRoot();
  const session = createSession({ title: "Project memory policy", created_by: "memory-user" });
  const now = new Date().toISOString();
  saveTaskWorkspace({ task_workspace_id: "taskws-policy", workspace_id: "default", session_id: session.session_id,
    project_id: "project-policy", binding_id: "binding-policy", output_relative_path: "outputs", status: "active",
    created_at: now, updated_at: now, archived_at: null, metadata: {} });
  const memory = createMemory({ scope_kind: "project", scope_id: "project-policy", kind: "lesson", content: "Project-specific launch lesson." });
  createMemoryOverlay({ session, memoryId: memory.memory_id, mode: "session" });
  const input = { session, sourceUserMessageId: "project-turn", providerConnectionId: null, model: null,
    coreEntries: [], automaticEntries: [], prompt: "launch" };
  assert.equal(freezeTurnMemoryContext(input).snapshot.entries.length, 1);
  updateMemorySettings({ scope_policy: { project_memory_enabled: false } });
  const retry = freezeTurnMemoryContext(input);
  assert.equal(retry.reused, false);
  assert.equal(retry.snapshot.entries.length, 0);
  assert.throws(() => createMemoryOverlay({ session, memoryId: memory.memory_id, mode: "next_turn" }), /not available/);
});

for (const mode of ["session", "next_turn"] as const) test(`revoking a ${mode} overlay removes it from a retry of the same user turn`, () => {
  resetTestRoot();
  const session = createSession({ title: "Revoke selected memory", created_by: "memory-user" });
  const memory = createMemory({ kind: "lesson", content: "User-selected private launch lesson." });
  const overlay = createMemoryOverlay({ session, memoryId: memory.memory_id, mode });
  const input = { session, sourceUserMessageId: "overlay-turn", providerConnectionId: null, model: null,
    coreEntries: [], automaticEntries: [], prompt: "launch" };
  const original = freezeTurnMemoryContext(input);
  assert.equal(original.snapshot.entries.length, 1);
  assert.equal(freezeTurnMemoryContext(input).reused, true);
  revokeMemoryOverlay(session.session_id, overlay.overlay_id);
  const retried = freezeTurnMemoryContext(input);
  assert.equal(retried.reused, false);
  assert.equal(retried.snapshot.entries.length, 0);
  assert.equal(freezeTurnMemoryContext(input).snapshot.entries.length, 0);
});
