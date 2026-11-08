import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { registerBrowserPreview, updateBrowserPreviewState } from "../src/browser-preview-store.js";
import { DefaultContextEngine } from "../src/context-engine.js";
import { buildConversationWorldState } from "../src/context-world-state.js";
import {
  getMemoryTierState,
  maintainMemoryTiers,
  recordMemoryAccesses,
} from "../src/memory-tier-store.js";
import { createMemory } from "../src/memory-store.js";
import { createSession } from "../src/session-store.js";
import { addAgentDagTask, createAgentDag, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { resetTestRoot, TEST_ROOT, seedAgentProfile } from "./helpers.js";

const estimate = (value: string): number => Math.ceil(value.length / 4);
const truncate = (value: string, tokens: number): string => value.slice(0, tokens * 4);

test("Context Engine builds a bounded working set and omits cold low-priority segments", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Build a release report.", created_by: "context-owner" });
  const engine = new DefaultContextEngine();
  const result = engine.assemble({
    session,
    messages: [],
    segments: [
      { id: "authority", content: "authoritative mission state", priority: 100, required: true },
      { id: "working_memory", content: "W".repeat(480), priority: 80, max_token_share: 0.6 },
      { id: "peripheral_memory", content: "P".repeat(480), priority: 5, max_token_share: 0.6 },
    ],
    maxInputTokens: 200,
    reservedTokens: 0,
    estimateTokens: estimate,
    selectHistory: (budget) => budget >= 20 ? [{ role: "user", content: "latest user turn" }] : [],
    truncate,
    textOf: () => "",
  });
  assert.match(result.system, /authoritative mission state/u);
  assert.ok(result.metrics.included_segments.includes("working_memory"));
  assert.ok(result.metrics.omitted_segments.includes("peripheral_memory"));
  assert.equal(result.history.at(-1)?.content, "latest user turn");
});

test("Context Engine serializes compaction for the same Session", async () => {
  resetTestRoot();
  const engine = new DefaultContextEngine();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const first = engine.compact({
    workspaceId: "default",
    sessionId: "session-lock",
    execute: async () => {
      await blocked;
      return "summary";
    },
  });
  const second = await engine.compact({
    workspaceId: "default",
    sessionId: "session-lock",
    execute: async () => "duplicate",
  });
  assert.equal(second.acquired, false);
  release();
  assert.deepEqual(await first, { acquired: true, value: "summary" });
});

test("Memory tier state promotes repeated relevant access and decays when cold", () => {
  resetTestRoot();
  const memory = createMemory({
    content: "Release reports must include rollback evidence.",
    kind: "convention",
    importance: 0.7,
    confidence: 0.8,
  });
  assert.equal(getMemoryTierState(memory).tier, "working");
  recordMemoryAccesses([memory], "2026-01-01T00:00:00.000Z");
  const [promoted] = recordMemoryAccesses([memory], "2026-01-01T00:01:00.000Z");
  assert.equal(promoted?.tier, "core");
  const [cooled] = maintainMemoryTiers([memory], "2027-01-01T00:00:00.000Z");
  assert.equal(cooled?.tier, "working");
  assert.equal(cooled?.last_demoted_at, "2027-01-01T00:00:00.000Z");
});

test("World State remains authoritative and valid without a DAG or Checkpoint", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Implement the desktop export flow.", created_by: "world-owner" });
  session.current_plan_summary = "Inspect, implement, test, and review.";
  const state = buildConversationWorldState(session);
  assert.match(state.text, /Authoritative World State/u);
  assert.match(state.text, /Implement the desktop export flow/u);
  assert.match(state.text, /Inspect, implement, test, and review/u);
  assert.equal(state.dag_id, null);
  assert.equal(state.checkpoint_id, null);
});

test("World State ignores a stale latest DAG pointer when a newer related DAG exists", () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "world-provider", name: "World Provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://world.invalid", models: ["world-model"], default_model: "world-model", credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "world-secret", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "world-model" });
  seedAgentProfile({ profile_id: "default-agent", name: "Default Agent", provider_connection_id: connection.connection_id });
  const session = createSession({ initial_message: "Retry workflow", created_by: "world-owner" });
  const binding = createAgentBindingSnapshot({ agentId: "default-agent" });
  const oldDag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "old", title: "Old", objective: "Old", orchestratorBinding: binding, createdBy: "test" });
  oldDag.created_at = "2026-01-01T00:00:00.000Z";
  oldDag.updated_at = "2026-01-03T00:00:00.000Z";
  const newDag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "new", title: "New", objective: "New", orchestratorBinding: binding, createdBy: "test" });
  newDag.created_at = "2026-01-02T00:00:00.000Z";
  newDag.updated_at = "2026-01-02T00:00:00.000Z";
  saveAgentDag(oldDag);
  saveAgentDag(newDag);
  session.metadata = { ...session.metadata, latest_agent_dag_id: oldDag.dag_id };
  const state = buildConversationWorldState(session);
  assert.equal(state.dag_id, newDag.dag_id);
});

test("child World State keeps the local assignment and dependencies without the parent mission or siblings", () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "scoped-world", name: "Scoped World", agent_runtime: "glm", protocol: "openai-compatible",
    base_url: "https://world.invalid", models: ["world-model"], default_model: "world-model", api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "world-model" });
  const binding = createAgentBindingSnapshot({ providerConnectionId: connection.connection_id });
  const root = createSession({ initial_message: "PARENT_GOAL_SENTINEL" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: root.session_id, idempotencyKey: "scoped-world", title: "Local flow",
    objective: "GLOBAL_MISSION_SENTINEL", orchestratorBinding: binding, createdBy: "test" });
  const dependency = addAgentDagTask({ dag, name: "DEPENDENCY_SENTINEL", objective: "Collect inputs", binding, idempotencyKey: "dependency" });
  const own = addAgentDagTask({ dag, name: "LOCAL_TITLE", objective: "LOCAL_OBJECTIVE", binding, dependsOn: [dependency.node.node_id],
    context: { mission_inputs: { goal: "GLOBAL_CONTEXT_SENTINEL" } }, idempotencyKey: "own" });
  addAgentDagTask({ dag, name: "SIBLING_SENTINEL", objective: "Unrelated work", binding, idempotencyKey: "sibling" });
  const child = createSession({ initial_message: "PARENT_GOAL_SENTINEL" });
  child.metadata = { agent_task_id: own.task.task_id, agent_dag_id: dag.dag_id };
  const projected = buildConversationWorldState(child).text;
  assert.match(projected, /LOCAL_OBJECTIVE/);
  assert.match(projected, /DEPENDENCY_SENTINEL/);
  assert.doesNotMatch(projected, /PARENT_GOAL_SENTINEL|GLOBAL_MISSION_SENTINEL|GLOBAL_CONTEXT_SENTINEL|SIBLING_SENTINEL/);
  assert.match(buildConversationWorldState(root).text, /GLOBAL_MISSION_SENTINEL/);
  assert.match(buildConversationWorldState(root).text, /SIBLING_SENTINEL/);
});

test("World State exposes only ready browser Previews with an active Workspace Binding", () => {
  resetTestRoot();
  const workspaceRoot = path.join(TEST_ROOT, "world-state-preview");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const session = createSession({ initial_message: "Review the local site.", created_by: "world-owner" });
  const capabilityId = "workspace-capability-world-state";
  const binding = registerWorkspaceBinding({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    desktopInstanceId: "desktop-world-state",
    capabilityId,
    rootPath: workspaceRoot,
    access: "snapshot-read",
    scope: "session",
  });
  const preview = registerBrowserPreview({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    previewSessionId: "preview_world-state-ready",
    allowedOrigin: "http://127.0.0.1:4321",
    entryRelativePath: "dist/index.html",
    rootRelativePath: "dist",
    workspaceBindingId: binding.binding_id,
    previewRootFingerprint: "a".repeat(64),
    desktopInstanceId: "desktop-world-state",
    desktopRuntimeId: "runtime-world-state",
    workspaceCapabilityId: capabilityId,
  });

  assert.match(buildConversationWorldState(session).text, /preview_world-state-ready/u);
  updateBrowserPreviewState({ sessionId: session.session_id, previewSessionId: preview.preview_session_id, runtimeState: { url: "http://127.0.0.1:4321/board", active_tab_id: "preview", tabs: [{ tab_id: "preview", url: "http://127.0.0.1:4321/board", title: "Board" }], paused: true } });
  const sharedContext = buildConversationWorldState(session).text;
  assert.match(sharedContext, /"control_owner":"user"/);
  assert.match(sharedContext, /"owner_task_id":/);
  updateBrowserPreviewState({
    sessionId: session.session_id,
    previewSessionId: preview.preview_session_id,
    status: "stale",
    terminalReason: "desktop_heartbeat_timeout",
  });
  assert.doesNotMatch(buildConversationWorldState(session).text, /preview_world-state-ready/u);
  assert.match(buildConversationWorldState(session).text, /desktop_heartbeat_timeout/);
  assert.match(buildConversationWorldState(session).text, /no_ready_preview/);
});
