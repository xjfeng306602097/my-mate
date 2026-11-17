import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { registerBrowserPreview, updateBrowserPreviewState } from "../src/browser-preview-store.js";
import { DefaultContextEngine } from "../src/context-engine.js";
import { CONTEXT_COMPACTION_LEASES_DIR } from "../src/config.js";
import { DATA_DIR } from "../src/config.js";
import { execFileSync, spawn } from "node:child_process";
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

test("compaction recovers an expired crash-truncated lease and preserves fresh or valid leases", async () => {
  resetTestRoot();
  const engine = new DefaultContextEngine();
  const folder = path.join(CONTEXT_COMPACTION_LEASES_DIR, "default");
  fs.mkdirSync(folder, { recursive: true });
  const deadPid = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { windowsHide: true, encoding: "utf8" }));
  for (const [sessionId, content, old, acquired] of [
    ["truncated-stale", '{"lease_id":', true, true],
    ["truncated-fresh", "", false, false],
    ["valid-live", JSON.stringify({ lease_id: "existing", owner_id: "other", expires_at: new Date(Date.now() + 60_000).toISOString() }), true, false],
    ["local-live-expired", JSON.stringify({ lease_id: "existing-local", owner_id: `${os.hostname()}:${process.pid}`, expires_at: new Date(0).toISOString() }), true, false],
    ["local-dead-expired", JSON.stringify({ lease_id: "existing-dead", owner_id: `${os.hostname()}:${deadPid}`, expires_at: new Date(0).toISOString() }), true, true],
    ["foreign-expired", JSON.stringify({ lease_id: "existing-foreign", owner_id: "foreign-host:123", expires_at: new Date(0).toISOString() }), true, false],
  ] as const) {
    const file = path.join(folder, `${sessionId}.json`);
    fs.writeFileSync(file, content);
    if (old) fs.utimesSync(file, new Date(0), new Date(0));
    let ran = false;
    const result = await engine.compact({ workspaceId: "default", sessionId, execute: async () => { ran = true; return "recovered"; } });
    assert.equal(result.acquired, acquired, sessionId);
    assert.equal(ran, acquired, sessionId);
  }
});

test("separate processes reclaim one expired compaction lease without deleting the winner", { timeout: 30_000 }, async () => {
  resetTestRoot();
  const folder = path.join(CONTEXT_COMPACTION_LEASES_DIR, "default");
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "process-crash.json");
  fs.writeFileSync(file, '{"lease_id":');
  fs.utimesSync(file, new Date(0), new Date(0));
  const script = `import {DefaultContextEngine} from './src/context-engine.ts';
    process.stdout.write('READY:'); await new Promise(resolve=>process.stdin.once('data',resolve));
    const result=await new DefaultContextEngine().compact({workspaceId:'default',sessionId:'process-crash',execute:async()=>{
      await new Promise(resolve=>setTimeout(resolve,600)); return 'only-one';}});
    process.stdout.write(JSON.stringify(result)); process.exit(0);`;
  const children = Array.from({ length: 2 }, () => {
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const child = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, MY_MATE_DATA_DIR: DATA_DIR, OTEL_EXPORTER_OTLP_ENDPOINT: "", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "" },
    });
    let output = "", errors = "";
    const done = new Promise<{ acquired: boolean }>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error("compaction contender timed out")); }, 25_000);
      child.stdout.on("data", chunk => { output += String(chunk); if (output.startsWith("READY:")) ready(); });
      child.stderr.on("data", chunk => { errors += String(chunk); });
      child.once("error", error => { clearTimeout(timer); ready(); reject(error); });
      child.once("close", code => { clearTimeout(timer); ready(); code === 0 ? resolve(JSON.parse(output.replace("READY:", ""))) : reject(new Error(`contender ${code}: ${errors}`)); });
    });
    return { child, started, done };
  });
  try {
    await Promise.all(children.map(child => child.started));
    for (const child of children) child.child.stdin.end("GO");
    const results = await Promise.all(children.map(child => child.done));
    assert.equal(results.filter(result => result.acquired).length, 1);
    assert.equal(fs.readFileSync(file, "utf8"), '{"lease_id":', "reclaimers retain the immutable predecessor");
    assert.deepEqual(fs.readdirSync(folder), ["process-crash.json"], "released successor and temporary publication files are removed");
  } finally { for (const child of children) child.child.kill(); }
});

test("an interrupted lease publication leaves no partial lock to block the next compaction", async () => {
  resetTestRoot();
  const engine = new DefaultContextEngine();
  const originalWrite = fs.writeFileSync;
  fs.writeFileSync = ((file, ...args) => {
    if (String(file).startsWith(CONTEXT_COMPACTION_LEASES_DIR) && String(file).endsWith(".tmp")) {
      originalWrite(file, '{"lease_id":');
      throw new Error("fixture_interrupted_publication");
    }
    return originalWrite(file, ...args);
  }) as typeof fs.writeFileSync;
  try {
    await assert.rejects(engine.compact({ workspaceId: "default", sessionId: "partial-publication", execute: async () => "must not execute" }), /fixture_interrupted_publication/);
  } finally { fs.writeFileSync = originalWrite; }
  const result = await engine.compact({ workspaceId: "default", sessionId: "partial-publication", execute: async () => "recovered" });
  assert.deepEqual(result, { acquired: true, value: "recovered" });
  assert.deepEqual(fs.readdirSync(path.join(CONTEXT_COMPACTION_LEASES_DIR, "default")), []);
});

test("excessive crashed lease generations fail with an actionable reason instead of unbounded traversal", async () => {
  resetTestRoot();
  const engine = new DefaultContextEngine();
  const folder = path.join(CONTEXT_COMPACTION_LEASES_DIR, "default");
  const deadPid = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { windowsHide: true, encoding: "utf8" }));
  for (let count = 0; count < 32; count++) {
    const result = await engine.compact({ workspaceId: "default", sessionId: "bounded-crashes", execute: async () => {
      for (const name of fs.readdirSync(folder).filter(name => name.endsWith(".json"))) {
        const file = path.join(folder, name);
        const lease = JSON.parse(fs.readFileSync(file, "utf8"));
        if (lease.owner_id === `${os.hostname()}:${process.pid}`) fs.writeFileSync(file, JSON.stringify({ ...lease, owner_id: `${os.hostname()}:${deadPid}`, expires_at: new Date(0).toISOString() }));
      }
    } });
    assert.equal(result.acquired, true);
  }
  await assert.rejects(engine.compact({ workspaceId: "default", sessionId: "bounded-crashes", execute: async () => assert.fail("must not bypass exhausted recovery chain") }), { code: "context_compaction_lease_chain_limit" });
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

test("repeated tier maintenance at the same instant is idempotent and cold accessed memories can become peripheral", () => {
  resetTestRoot();
  const memory = createMemory({ content: "A temporary useful investigation lesson.", kind: "lesson", importance: 0.6, confidence: 0.8 });
  recordMemoryAccesses([memory], "2026-01-01T00:00:00.000Z");
  recordMemoryAccesses([memory], "2026-01-01T00:01:00.000Z");
  const first = maintainMemoryTiers([memory], "2026-02-01T00:00:00.000Z")[0]!;
  assert.deepEqual(maintainMemoryTiers([memory], "2026-02-01T00:00:00.000Z")[0], first);
  assert.equal(maintainMemoryTiers([memory], "2027-02-01T00:00:00.000Z")[0]?.tier, "peripheral");
});

test("historical turn blocks count against the assembled context budget", () => {
  resetTestRoot();
  const session = createSession({ title: "Bound historical context" });
  const engine = new DefaultContextEngine();
  const firstUser = { role: "user" as const, content: "First question" };
  const common = { session, messages: [], reservedTokens: 0, estimateTokens: estimate, truncate, textOf: () => "" };
  const first = engine.assemble({ ...common, maxInputTokens: 10_000, segments: [{ id: "world_state", content: "W".repeat(6000), priority: 90, placement: "turn" }], selectHistory: () => [firstUser] });
  engine.afterTurn(session, first);
  const result = engine.assemble({ ...common, maxInputTokens: 256, segments: [], selectHistory: () => [firstUser, { role: "user", content: "Next question" }] });
  const actual = result.history.reduce((total, message) => total + estimate(message.content) + 8, 0);
  assert.ok(actual + estimate(result.system) <= 256);
  assert.equal(result.metrics.history_tokens + result.metrics.turn_context_tokens, actual);
});

test("assembly reserves current block overhead and the latest user before filling segment budgets", () => {
  resetTestRoot();
  const latest = { role: "user" as const, content: "Keep this current user request intact." };
  const result = new DefaultContextEngine().assemble({
    session: createSession({ title: "Small budget" }), messages: [], reservedTokens: 0, maxInputTokens: 256,
    segments: [{ id: "world_state", content: "W".repeat(3000), required: true, priority: 100, placement: "turn" }],
    selectHistory: () => [latest], estimateTokens: estimate, truncate, textOf: () => "",
  });
  assert.deepEqual(result.history.at(-1), latest);
  assert.ok(result.metrics.system_tokens + result.metrics.history_tokens + result.metrics.turn_context_tokens <= 256);
});

test("oversized current input cannot silently remove required system policy", () => {
  resetTestRoot();
  assert.throws(() => new DefaultContextEngine().assemble({
    session: createSession({ title: "Oversized input" }), messages: [], reservedTokens: 0, maxInputTokens: 256,
    segments: [{ id: "base_system", content: "Required policy", required: true, priority: 100 }],
    selectHistory: () => [{ role: "user", content: "U".repeat(1024) }], estimateTokens: estimate, truncate, textOf: () => "",
  }), { code: "context_input_budget_exceeded" });
});

test("World State remains authoritative and valid without a DAG or Checkpoint", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Implement the desktop export flow.", created_by: "world-owner" });
  session.current_plan_summary = "Inspect, implement, test, and review.";
  const state = buildConversationWorldState(session);
  assert.match(state.text, /Authoritative World State/u);
  assert.match(state.text, /Implement the desktop export flow/u);
  assert.match(state.text, /Inspect, implement, test, and review/u);
  const payload = JSON.parse(state.text.slice(state.text.indexOf("\n") + 1));
  assert.ok(Math.abs(Date.parse(payload.clock.now) - Date.now()) < 1000);
  assert.equal(payload.clock.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.match(payload.clock.instruction, /not a forecast/u);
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

test("project instructions degrade by truncation under a tiny budget and never fail the turn", () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-instr-"));
  fs.writeFileSync(path.join(root, "AGENTS.md"), "RULE ".repeat(20_000));
  const session = createSession({ initial_message: "Hi.", created_by: "instr-owner" });
  registerWorkspaceBinding({
    workspaceId: session.workspace_id || "default", sessionId: session.session_id, desktopInstanceId: "desktop-instr",
    capabilityId: "workspace-capability-instr", rootPath: root, access: "snapshot-read", scope: "session",
  });
  const run = (maxInputTokens: number) => new DefaultContextEngine().assemble({
    session, messages: [],
    segments: [],
    maxInputTokens, reservedTokens: 0, estimateTokens: estimate,
    selectHistory: () => [{ role: "user", content: "latest user turn" }], truncate, textOf: () => "",
  });
  const roomy = run(20_000);
  assert.match(roomy.system, /Project instructions from AGENTS\.md/u);
  assert.match(roomy.system, /\[truncated: \d+ bytes omitted from AGENTS\.md\]|\[Context segment truncated\]/u);
  for (const tiny of [30, 50, 100, 200]) assert.doesNotThrow(() => run(tiny), `budget ${tiny}`);
  assert.equal(run(20_000).system, roomy.system);
});
