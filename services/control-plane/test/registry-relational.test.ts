import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { WorkspaceRecord } from "@my-mate/shared-types/identity";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { applySchemaMigrations } from "../src/db/migration-runner.js";
import { backfillRegistryDomain, compareRegistryParity, type RegistryBackfillRecord } from "../src/data-migrations/domain-backfills/registry-backfill.js";
import { RegistryRepository } from "../src/relational/registry/repository.js";
import type { AgentDefinitionRecord, AgentVersionRecord, ProviderConnectionRecord, SkillRecord } from "../src/types.js";

function withRegistry(callback: (repository: RegistryRepository, root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-registry-"));
  const database = openRelationalDatabase(path.join(root, "control-plane.sqlite3"));
  try { callback(new RegistryRepository(database), root); }
  finally { database.close(); fs.rmSync(root, { recursive: true, force: true }); }
}

const workspace: WorkspaceRecord = {
  workspace_id: "workspace-test", name: "Test Workspace", status: "active", created_by: "principal-test",
  created_at: "2026-08-18T00:00:00.000Z", updated_at: "2026-08-18T00:00:00.000Z",
};

const provider: ProviderConnectionRecord = {
  connection_id: "connection-test", workspace_id: workspace.workspace_id, name: "Test Provider", agent_runtime: "kimi", provider: "quya",
  protocol: "openai-compatible", base_url: "https://api.example.test", models: ["model-test"], default_model: "model-test",
  model_descriptors: [{ model: "model-test", context_window: 16_384, max_output_tokens: 4_096 }], max_input_tokens: 16_384,
  max_output_tokens: 4_096, context_compression_enabled: true, context_compression_threshold_percent: 75,
  max_continuation_rounds: 8, max_tool_rounds: 16, credential_source: "environment", credential_env: "TEST_PROVIDER_KEY",
  verification: null, status: "active", metadata: {}, created_at: workspace.created_at, updated_at: workspace.updated_at,
};

const skill: SkillRecord = {
  skill_id: "web-research", workspace_id: workspace.workspace_id, name: "Web Research", description: "Research",
  category: "research", allowed_tools: ["web_search"], input_schema: {}, output_contract: {}, tags: ["web"], status: "active",
  metadata: {}, created_at: workspace.created_at, updated_at: workspace.updated_at,
};

const definition: AgentDefinitionRecord = {
  agent_id: "agent-test", workspace_id: workspace.workspace_id, name: "Test Agent", description: "Agent",
  latest_version: 1, published_version: 1, status: "active", metadata: {}, created_at: workspace.created_at, updated_at: workspace.updated_at,
};

const version: AgentVersionRecord = {
  agent_id: definition.agent_id, workspace_id: workspace.workspace_id, version: 1, status: "published", role: "worker",
  responsibility: "Do work", system_prompt: "Be reliable.",
  model_policy: { routing_mode: "preferred", deployment_id: null, provider_connection_id: provider.connection_id, model: provider.default_model, allow_runtime_override: true, routing_preference: "balanced", fallback_models: [], allow_model_escalation: true },
  capability_policy: { capability_tags: ["research"], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: ["done"], verification_steps: [] },
  tool_policy: { allowed_tools: ["web_search"], denied_tools: [], max_tool_rounds: 16 },
  skill_policy: { locked_skills: [{ skill_id: skill.skill_id, version: null }], denied_skills: ["dangerous-skill"], dynamic_activation: true },
  memory_policy: { enabled: true, automatic_recall: true, write_mode: "review" }, context_policy: { compression_enabled: true, compression_threshold_percent: 80, max_continuation_rounds: 8 },
  runtime_policy: { runtime: "native", sandbox: "auto", timeout_seconds: 600 }, workspace_policy: { read: true, write: false, allowed_project_ids: [], read_globs: ["**/*"], write_globs: [], deny_globs: [] },
  autonomy_ceiling: "assisted", artifact_policy: {}, delivery_policy: {}, metadata: {}, created_by: "test", created_at: workspace.created_at, published_at: workspace.updated_at,
};

test("registry relation schema enforces workspace/provider/agent foreign keys and stores no provider secret", () => {
  withRegistry((repository) => {
    repository.upsertWorkspace(workspace);
    repository.upsertProviderConnection(provider);
    repository.upsertSkill(skill);
    repository.insertAgentDefinition(definition);
    repository.insertAgentVersion(version);
    repository.applyAgentSkillPolicies({ agentId: version.agent_id, version: version.version, allowed: version.skill_policy.locked_skills, denied: version.skill_policy.denied_skills });
    const row = repository.database.prepare("SELECT credential_source, credential_env, secret_present, metadata_json FROM provider_connections WHERE connection_id=?").get(provider.connection_id) as { credential_source: string; credential_env: string; secret_present: number; metadata_json: string };
    assert.deepEqual({ credential_source: row.credential_source, credential_env: row.credential_env, secret_present: row.secret_present }, { credential_source: "environment", credential_env: "TEST_PROVIDER_KEY", secret_present: 0 });
    assert.equal(row.metadata_json, "{}");
    assert.equal((repository.database.prepare("PRAGMA foreign_key_check").all()).length, 0);
  });
});

test("published Agent versions and binding snapshots are immutable; denied skills only narrow", () => {
  withRegistry((repository) => {
    repository.upsertWorkspace(workspace); repository.upsertProviderConnection(provider); repository.upsertSkill(skill); repository.insertAgentDefinition(definition); repository.insertAgentVersion(version);
    repository.insertAgentVersion(version);
    assert.throws(() => repository.insertAgentVersion({ ...version, system_prompt: "changed" }), /IMMUTABLE_AGENT_VERSION/u);
    repository.applyAgentSkillPolicies({ agentId: version.agent_id, version: 1, allowed: version.skill_policy.locked_skills, denied: version.skill_policy.denied_skills });
    assert.throws(() => repository.applyAgentSkillPolicies({ agentId: version.agent_id, version: 1, allowed: version.skill_policy.locked_skills, denied: [] }), /DENYLIST_WIDENING/u);
    const snapshot = {
      schema_version: 2 as const, binding_id: "binding-snapshot-test", binding_mode: "pinned" as const, agent_id: version.agent_id, agent_version: 1,
      agent_name: definition.name, agent_role: version.role, provider_id: "provider_quya", provider_connection_id: provider.connection_id,
      connection_revision: "a".repeat(64), model_deployment_id: "deployment-test", model: "model-test", system_prompt: version.system_prompt,
      tool_policy: version.tool_policy, skill_policy: version.skill_policy, capability_policy: version.capability_policy!, memory_policy: version.memory_policy,
      context_policy: version.context_policy, runtime_policy: version.runtime_policy, workspace_policy: version.workspace_policy, autonomy_ceiling: version.autonomy_ceiling,
      artifact_policy: {}, delivery_policy: {}, snapshot_digest: "b".repeat(64), created_at: workspace.created_at,
    };
    repository.insertAgentBindingSnapshot(snapshot);
    repository.insertAgentBindingSnapshot(snapshot);
    assert.throws(() => repository.insertAgentBindingSnapshot({ ...snapshot, model: "other" }), /IMMUTABLE_BINDING_SNAPSHOT/u);
  });
});

test("registry backfill quarantines unsupported secret records and parity detects changed source digest", () => {
  withRegistry((repository) => {
    applySchemaMigrations(repository.database);
    const unsupported = { ...provider, metadata: { api_key: "must-not-persist" } } as ProviderConnectionRecord;
    const records: RegistryBackfillRecord[] = [
      { kind: "workspace", record: workspace }, { kind: "provider_connection", record: unsupported },
    ];
    const result = backfillRegistryDomain({ database: repository.database, readerVersion: "registry-v1", workspaces: [workspace], providerConnections: [unsupported] });
    assert.equal(result.reusedCompletedRun, false);
    assert.equal((repository.database.prepare("SELECT COUNT(*) AS count FROM registry_quarantine").get() as { count: number }).count, 1);
    assert.equal((repository.database.prepare("SELECT payload_json FROM registry_quarantine").get() as { payload_json: string }).payload_json.includes("must-not-persist"), false);
    const parity = compareRegistryParity(repository.database, records);
    assert.equal(parity.quarantined, 1);
    const valid = backfillRegistryDomain({ database: repository.database, readerVersion: "registry-v1", workspaces: [workspace], skills: [skill], providerConnections: [provider], agentDefinitions: [definition], agentVersions: [version] });
    assert.equal(valid.targetCount, 5);
    const digestRow = repository.database.prepare("SELECT target_digest FROM registry_entity_digests WHERE domain='registry' AND entity_key=?").get(skill.skill_id) as { target_digest: string };
    repository.database.prepare("UPDATE registry_entity_digests SET target_digest=? WHERE domain='registry' AND entity_key=?").run("c".repeat(64), skill.skill_id);
    const changed = compareRegistryParity(repository.database, [{ kind: "skill", record: skill }]);
    assert.equal(changed.mismatches.length, 1);
    assert.notEqual(digestRow.target_digest, "c".repeat(64));
  });
});
