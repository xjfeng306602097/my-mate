import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { createAgentBindingSnapshot } from "../src/agent-runtime-store.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask } from "../src/agent-orchestration-store.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { resolveDelegationCapabilities } from "../src/delegation-capabilities.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { resetTestRoot } from "./helpers.js";

// A separate Node process deliberately shares only the SQLite profile. No
// in-memory binding, Skill cache, or runner is carried across this boundary.
const restart = `
import { AgentDagRunner } from './src/agent-dag-runner.ts';
import { getCapabilityRegistry } from './src/capability-registry.ts';
import { getCapabilityPluginHost } from './src/plugin-host.ts';
import { getSession } from './src/session-store.ts';
import { createSessionMessage } from './src/session-message-store.ts';
getCapabilityRegistry().clear();
getCapabilityPluginHost().discover();
let turns = 0;
const runner = new AgentDagRunner({ turnHandler: async input => {
  turns++;
  const session = getSession(input.sessionId);
  return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: 'orchestrator', kind: 'text', content: { text: 'The persisted capability task completed.' } }) };
}});
const result = await runner.run({ workspaceId: 'default', dagId: process.env.CAPABILITY_RESTART_DAG_ID });
console.log(JSON.stringify({ status: result.status, turns }));
`;

for (const stalePin of [false, true]) {
  test(`a new process resumes persisted capability bindings and settles ${stalePin ? "a stale Skill pin" : "the valid task"}`, () => {
    resetTestRoot();
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_SQLITE_PATH = path.join(process.env.MY_MATE_DATA_DIR!, "_storage", "control-plane.sqlite3");
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    getCapabilityPluginHost().resetForTests();
    getCapabilityRegistry().clear();
    getCapabilityPluginHost().discover();
    const connection = upsertProviderConnection({ connection_id: "capability-restart", name: "Restart fixture", agent_runtime: "glm", provider: "fixture", protocol: "openai-compatible", base_url: "https://fixture.example", models: ["fixture"], default_model: "fixture", api_key: "fixture-key", status: "active" });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "fixture" });
    const parent = createAgentBindingSnapshot({ providerConnectionId: connection.connection_id });
    parent.skill_policy = { locked_skills: [], denied_skills: [], dynamic_activation: true };
    const binding = resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent, selection: { tools: [], skills: ["code-review"], plugins: [] } });
    if (stalePin) binding.capability_selection!.skills[0]!.package_digest = "0".repeat(64);
    const session = createSession({ title: "Capability restart", provider_connection_id: connection.connection_id, model: "fixture" });
    const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "capability-restart", title: "Capability restart", objective: "Return the supplied text note.", orchestratorBinding: parent, createdBy: "test" });
    const added = addAgentDagTask({ dag, name: "Persisted helper", objective: "Return the supplied text note.", binding, idempotencyKey: "persisted-helper" });
    const child = spawnSync(process.execPath, ["--experimental-sqlite", "--import", "tsx", "--input-type=module", "--eval", restart], {
      cwd: path.resolve(import.meta.dirname, ".."), env: { ...process.env, CAPABILITY_RESTART_DAG_ID: dag.dag_id }, encoding: "utf8", timeout: 30_000, windowsHide: true,
    });
    assert.equal(child.status, 0, `${child.error || ""}\n${child.stderr}\n${child.stdout}`);
    const report = JSON.parse(child.stdout.trim().split(/\r?\n/u).at(-1)!);
    assert.equal(report.turns, stalePin ? 0 : 1, "A stale package must fail before any model or tool is invoked");
    assert.equal(report.status, stalePin ? "failed" : "completed");
    const restored = getAgentDag("default", dag.dag_id)!;
    assert.ok(restored.nodes.every(node => !["queued", "running"].includes(node.status)), "A pin failure must not leave the DAG spinning");
    const task = getAgentTask("default", added.task.task_id)!;
    assert.equal(task.status, stalePin ? "failed" : "completed");
    assert.deepEqual(task.binding_snapshot.capability_selection, binding.capability_selection);
  });
}
