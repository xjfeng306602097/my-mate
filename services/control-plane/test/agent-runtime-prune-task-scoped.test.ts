import assert from "node:assert/strict";
import test from "node:test";
import { resetTestRoot } from "./helpers.js";
import {
  createAgentBindingSnapshot,
  getAgentDefinition,
  getPublishedAgentVersion,
  listAgentDefinitions,
  pruneTaskScopedAgents,
  upsertAgentDefinition,
} from "../src/agent-runtime-store.js";
import { deletePrimaryAgentDefinition } from "../src/relational/registry/primary-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runTaskScopedAgentMaintenance } from "../src/startup-migrations.js";

test("pruneTaskScopedAgents preserves regular, active-session, and referenced agents while archiving and deleting stale orphans", () => {
  resetTestRoot();

  const regular = upsertAgentDefinition({
    workspaceId: "default",
    agentId: "regular-persistent-agent",
    name: "Regular Persistent Agent",
    description: "Must never be pruned",
    version: {
      role: "worker",
      model_policy: { routing_mode: "inherit", deployment_id: null, provider_connection_id: null, model: null, allow_runtime_override: true },
    },
  });

  const activeSessionAgent = upsertAgentDefinition({
    workspaceId: "default",
    agentId: "task-agent-active-session",
    name: "Active Session Agent",
    metadata: { task_scoped: true, task_session_id: "sess-active" },
    version: {
      role: "worker",
      model_policy: { routing_mode: "inherit", deployment_id: null, provider_connection_id: null, model: null, allow_runtime_override: true },
    },
  });

  const referencedAgent = upsertAgentDefinition({
    workspaceId: "default",
    agentId: "task-agent-referenced-dag",
    name: "Referenced DAG Agent",
    metadata: { task_scoped: true, task_session_id: "sess-old-referenced" },
    version: {
      role: "worker",
      model_policy: { routing_mode: "inherit", deployment_id: null, provider_connection_id: null, model: null, allow_runtime_override: true },
    },
  });

  const orphanAgent = upsertAgentDefinition({
    workspaceId: "default",
    agentId: "task-agent-orphan-stale",
    name: "Orphan Stale Agent",
    metadata: { task_scoped: true, task_session_id: "sess-completed-orphan" },
    version: {
      role: "worker",
      model_policy: { routing_mode: "inherit", deployment_id: null, provider_connection_id: null, model: null, allow_runtime_override: true },
    },
  });

  const createdMs = Date.parse(orphanAgent.definition.updated_at);
  const hourMs = 60 * 60 * 1000;
  const dayMs = 24 * hourMs;

  // Before archiveAfterMs: nothing is archived or deleted
  const early = pruneTaskScopedAgents({
    workspaceId: "default",
    activeSessionIds: new Set(["sess-active"]),
    referencedAgentIds: new Set([referencedAgent.definition.agent_id]),
    nowMs: createdMs + 12 * hourMs,
  });
  assert.deepEqual(early, { archived: [], deleted: [] });
  assert.equal(getAgentDefinition(orphanAgent.definition.agent_id, "default")?.status, "active");

  // Stage 1 (>= 24h and < 7d): orphan is archived (status = "disabled"), all others untouched
  const stage1 = pruneTaskScopedAgents({
    workspaceId: "default",
    activeSessionIds: new Set(["sess-active"]),
    referencedAgentIds: new Set([referencedAgent.definition.agent_id]),
    nowMs: createdMs + 2 * dayMs,
  });
  assert.deepEqual(stage1, { archived: [orphanAgent.definition.agent_id], deleted: [] });
  assert.equal(getAgentDefinition(orphanAgent.definition.agent_id, "default")?.status, "disabled");
  assert.equal(getAgentDefinition(regular.definition.agent_id, "default")?.status, "active");
  assert.equal(getAgentDefinition(activeSessionAgent.definition.agent_id, "default")?.status, "active");
  assert.equal(getAgentDefinition(referencedAgent.definition.agent_id, "default")?.status, "active");

  // Re-running Stage 1 is idempotent (already disabled)
  const stage1Repeat = pruneTaskScopedAgents({
    workspaceId: "default",
    activeSessionIds: new Set(["sess-active"]),
    referencedAgentIds: new Set([referencedAgent.definition.agent_id]),
    nowMs: createdMs + 3 * dayMs,
  });
  assert.deepEqual(stage1Repeat, { archived: [], deleted: [] });

  // Stage 2 (>= 7d): orphan is completely removed from store and versions; others remain intact
  const stage2 = pruneTaskScopedAgents({
    workspaceId: "default",
    activeSessionIds: new Set(["sess-active"]),
    referencedAgentIds: new Set([referencedAgent.definition.agent_id]),
    nowMs: createdMs + 8 * dayMs,
  });
  assert.deepEqual(stage2, { archived: [], deleted: [orphanAgent.definition.agent_id] });
  assert.equal(getAgentDefinition(orphanAgent.definition.agent_id, "default"), null);
  assert.equal(getPublishedAgentVersion(orphanAgent.definition.agent_id, "default"), null);
  assert.equal(
    listAgentDefinitions("default").some((item) => item.agent_id === orphanAgent.definition.agent_id),
    false,
  );
  assert.ok(getAgentDefinition(regular.definition.agent_id, "default"));
  assert.ok(getAgentDefinition(activeSessionAgent.definition.agent_id, "default"));
  assert.ok(getAgentDefinition(referencedAgent.definition.agent_id, "default"));
});

test("deletePrimaryAgentDefinition rejects wrong workspace and runTaskScopedAgentMaintenance preserves snapshot-bound agents", () => {
  resetTestRoot();
  upsertProviderConnection({
    connection_id: "prune-conn",
    name: "Prune Conn",
    agent_runtime: "codex",
    protocol: "openai-compatible",
    base_url: "http://127.0.0.1:19890/v1",
    models: ["prune-model"],
    default_model: "prune-model",
    api_key: "fake-local-test-key",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification("prune-conn", {
    status: "verified",
    tested_at: new Date().toISOString(),
    model: "prune-model",
    duration_ms: 1,
    detail: "ok",
    capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
  });

  const boundOrphan = upsertAgentDefinition({
    workspaceId: "default",
    agentId: "task-agent-with-snapshot",
    name: "Snapshot Bound Orphan",
    metadata: { task_scoped: true, task_session_id: "sess-historical" },
    version: {
      role: "worker",
      model_policy: { routing_mode: "pinned", deployment_id: null, provider_connection_id: "prune-conn", model: "prune-model", allow_runtime_override: false },
    },
  });
  // Persist a historical binding snapshot referencing this agent
  createAgentBindingSnapshot({
    workspaceId: "default",
    agentId: boundOrphan.definition.agent_id,
    providerConnectionId: "prune-conn",
    model: "prune-model",
  });

  // Wrong workspace delete must return false and leave the agent intact
  assert.equal(deletePrimaryAgentDefinition(boundOrphan.definition.agent_id, "wrong-workspace"), false);
  assert.ok(getAgentDefinition(boundOrphan.definition.agent_id, "default"));

  const createdMs = Date.parse(boundOrphan.definition.updated_at);
  const dayMs = 24 * 60 * 60 * 1000;

  // Even past deleteAfterMs, an agent with historical binding snapshots is archived (disabled) instead of hard-deleted
  const maintenance = runTaskScopedAgentMaintenance({
    workspaceId: "default",
    nowMs: createdMs + 10 * dayMs,
    force: true,
  });
  assert.equal(maintenance.skipped, false);
  assert.equal(maintenance.deleted.includes(boundOrphan.definition.agent_id), false);
  assert.ok(getAgentDefinition(boundOrphan.definition.agent_id, "default"));

  // Immediate second call without force is throttled
  const throttled = runTaskScopedAgentMaintenance({
    workspaceId: "default",
    nowMs: createdMs + 10 * dayMs + 1_000,
  });
  assert.equal(throttled.skipped, true);
});
