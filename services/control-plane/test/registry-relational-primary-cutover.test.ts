import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { WorkspaceRecord } from "@my-mate/shared-types/identity";
import { AGENT_BINDING_SNAPSHOTS_DIR, AGENT_DEFINITIONS_DIR, AGENT_VERSIONS_DIR, DATA_DIR, LOCAL_PROJECTS_DIR, PROVIDER_CONNECTIONS_DIR, PROVIDER_SECRETS_DIR, SKILLS_DIR, WORKSPACE_BINDINGS_DIR, WORKSPACE_MEMBERS_DIR, WORKSPACES_DIR, overrideDataDir } from "../src/config.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { ensureWorkspace, getWorkspace, getWorkspaceMember, listWorkspaceMembers, upsertWorkspaceMember } from "../src/workspace-store.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { getLocalProject, registerLocalProject } from "../src/local-project-store.js";
import { getWorkspaceBinding, registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { getProviderConnection, recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { getSkill, upsertSkill } from "../src/registry-store.js";
import { getSkillHost } from "../src/skill-host.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { isRegistryRelationalPrimaryAdapterActive, listPrimaryModelDeployments, listPrimaryProviderDefinitions, listPrimarySkillPackageCatalog, readPrimaryAgentBindingSnapshot, readPrimaryWorkspace } from "../src/relational/registry/primary-store.js";
import { createAgentBindingSnapshot, getAgentDefinition, getAgentVersion, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { getManagedProviderCredential, setManagedProviderCredential } from "../src/provider-secret-store.js";
import { getSkillLockfile, getSkillWorkspaceProfile, listSkillCatalogSources, listSkillEvaluations, recordSkillEvaluation, syncSkillLockfile, updateSkillWorkspaceProfile, upsertSkillCatalogSource } from "../src/skill-platform-store.js";

function restore(value: string | undefined, key: string): void { if (value === undefined) delete process.env[key]; else process.env[key] = value; }

test("registry relational-primary survives compatibility mirror deletion", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-registry-primary-"));
  const projectRoot = path.join(root, "project"); fs.mkdirSync(projectRoot);
  const previousBackend = getJsonStorageBackend(); const previousDataDir = DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH; const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND; const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME; const previousSecretKey = process.env.MY_MATE_PROVIDER_SECRET_KEY;
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root; process.env.MY_MATE_SQLITE_PATH = databasePath; process.env.MY_MATE_STORAGE_BACKEND = "sqlite"; process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root); setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    ensureWorkspace({ workspaceId: "default", name: "Default", createdBy: "test" });
    const records = runWithSystemWorkspaceContext("default", () => {
      const member = upsertWorkspaceMember({ workspaceId: "default", principal: { principal_id: "tester", display_name: "Tester", principal_type: "development" }, role: "owner" });
      const project = registerLocalProject({ workspaceId: "default", desktopInstanceId: "desktop-1", capabilityId: "cap-1", rootPath: projectRoot, name: "Project" });
      const binding = registerWorkspaceBinding({ workspaceId: "default", sessionId: "session-1", desktopInstanceId: "desktop-1", capabilityId: "cap-1", rootPath: projectRoot, access: "sandbox-write", scope: "session" });
      const provider = upsertProviderConnection({ connection_id: "registry-provider", name: "Registry Provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://provider.example", models: ["model-1"], default_model: "model-1", credential_source: "environment", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
      const skill = upsertSkill({ skill_id: "registry-skill", name: "Registry Skill", description: "Relational test", category: "test", allowed_tools: [], input_schema: {}, output_contract: {}, tags: [], status: "active", metadata: {} });
      return { member, project, binding, provider, skill };
    });
    const cutover = runRelationalCutover({ databasePath, dataDir: root, domains: ["registry"], targetPhase: "relational_primary", updatedBy: "registry-primary-e2e", runtimeCapabilities: { registry: { reader: true, writer: true, isActive: ({ database }) => isRegistryRelationalPrimaryAdapterActive({ database }), evidence: "registry production stores" } } });
    assert.equal(cutover.domains[0]?.phase, "relational_primary");
    const legacyWorkspace: WorkspaceRecord = {
      workspace_id: "legacy-workspace", name: "Legacy Workspace", status: "active", created_by: "legacy",
      created_at: "2026-09-17T00:00:00.000Z", updated_at: "2026-09-17T00:00:00.000Z",
    };
    getJsonStorageBackend().writeJson(path.join(WORKSPACES_DIR, "legacy-workspace.json"), legacyWorkspace);
    assert.equal(ensureWorkspace({ workspaceId: legacyWorkspace.workspace_id, name: "Ignored", createdBy: "ignored" }).name, legacyWorkspace.name);
    assert.equal(readPrimaryWorkspace(legacyWorkspace.workspace_id)?.name, legacyWorkspace.name);
    const discoveredSkills = getSkillHost().discover();
    const catalog = listPrimarySkillPackageCatalog("default");
    assert.ok(catalog && catalog.length >= discoveredSkills.length);
    const bundled = catalog?.find((item) => item.skill_id === "web-research");
    assert.equal(bundled?.instructions_digest, discoveredSkills.find((item) => item.skill_id === "web-research")?.instructions_digest);
    assert.equal(bundled?.manifest_digest, createHash("sha256").update(fs.readFileSync(bundled!.manifest_path)).digest("hex"));
    assert.deepEqual(bundled?.resources, discoveredSkills.find((item) => item.skill_id === "web-research")?.resources);
    assert.deepEqual(bundled?.scripts, discoveredSkills.find((item) => item.skill_id === "web-research")?.scripts);
    assert.equal(listPrimaryProviderDefinitions("default")?.[0]?.provider_id, "provider_glm");
    assert.equal(listPrimaryModelDeployments("default")?.[0]?.connection_id, records.provider.connection_id);
    const storage = getJsonStorageBackend();
    const agent = upsertAgentDefinition({ workspaceId: "default", agentId: "registry-agent", name: "Registry Agent", description: "Primary-backed Agent" });
    const profile = updateSkillWorkspaceProfile("default", { auto_activation: false, enabled_categories: ["research"] });
    const lockfile = syncSkillLockfile("default", []);
    const source = upsertSkillCatalogSource({ source_id: "registry-source", name: "Registry source", kind: "official", location: "https://skills.example" });
    const evaluation = recordSkillEvaluation({ workspace_id: "default", skill_id: records.skill.skill_id, skill_version: "1", invocation_id: null, verdict: "passed", output_contract_passed: true, tool_policy_passed: true, latency_ms: 1, tool_rounds: 0, error_code: null });
    process.env.MY_MATE_PROVIDER_SECRET_KEY = "registry-primary-test-key-that-is-long-enough";
    setManagedProviderCredential({ connectionId: records.provider.connection_id, workspaceId: "default", apiKey: "secret-never-in-plain-sqlite" });
    upsertProviderConnection({ connection_id: records.provider.connection_id, name: records.provider.name, agent_runtime: records.provider.agent_runtime, provider: records.provider.provider, protocol: records.provider.protocol, base_url: records.provider.base_url, models: records.provider.models, default_model: records.provider.default_model, api_key: "secret-never-in-plain-sqlite", status: "active", metadata: records.provider.metadata });
    recordProviderConnectionVerification(records.provider.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "model-1" });
    const snapshot = createAgentBindingSnapshot({ workspaceId: "default", agentId: agent.definition.agent_id });
    assert.equal(fs.readFileSync(databasePath).includes("secret-never-in-plain-sqlite"), false);
    for (const target of [
      path.join(WORKSPACES_DIR, "default.json"),
      path.join(WORKSPACE_MEMBERS_DIR, "default", "tester.json"),
      path.join(LOCAL_PROJECTS_DIR, `${encodeURIComponent(records.project.project_id)}.json`),
      path.join(WORKSPACE_BINDINGS_DIR, `${encodeURIComponent(records.binding.binding_id)}.json`),
      path.join(PROVIDER_CONNECTIONS_DIR, `${records.provider.connection_id}.json`),
      path.join(SKILLS_DIR, `${records.skill.skill_id}.json`),
      path.join(AGENT_DEFINITIONS_DIR, "registry-agent.json"),
      path.join(AGENT_VERSIONS_DIR, "registry-agent", "1.json"),
      path.join(AGENT_BINDING_SNAPSHOTS_DIR, `${snapshot.binding_id}.json`),
      path.join(PROVIDER_SECRETS_DIR, `${records.provider.connection_id}.json`),
    ]) storage.removeJson(target);
    runWithSystemWorkspaceContext("default", () => {
      assert.equal(getWorkspace("default")?.name, "Default");
      assert.equal(getWorkspaceMember("default", "tester")?.role, records.member.role);
      assert.equal(listWorkspaceMembers("default").length, 1);
      assert.equal(getLocalProject(records.project.project_id)?.name, "Project");
      assert.equal(getWorkspaceBinding(records.binding.binding_id)?.session_id, "session-1");
      assert.equal(getProviderConnection(records.provider.connection_id)?.default_model, "model-1");
      assert.equal(getSkill(records.skill.skill_id)?.name, "Registry Skill");
      assert.equal(getAgentDefinition(agent.definition.agent_id)?.name, agent.definition.name);
      assert.equal(getAgentVersion(agent.definition.agent_id, agent.version.version)?.system_prompt, agent.version.system_prompt);
      assert.equal(readPrimaryAgentBindingSnapshot(snapshot.binding_id)?.binding_id, snapshot.binding_id);
      assert.equal(getSkillWorkspaceProfile("default").auto_activation, profile.auto_activation);
      assert.deepEqual(getSkillLockfile("default").entries, lockfile.entries);
      assert.equal(listSkillCatalogSources()[0]?.source_id, source.source_id);
      assert.equal(listSkillEvaluations("default")[0]?.evaluation_id, evaluation.evaluation_id);
      assert.equal(getManagedProviderCredential(records.provider.connection_id), "secret-never-in-plain-sqlite");
      const updated = upsertSkill({ ...records.skill, name: "Registry Skill Updated" });
      assert.equal(getSkill(updated.skill_id)?.name, "Registry Skill Updated");
      assert.equal(storage.exists(path.join(SKILLS_DIR, `${updated.skill_id}.json`)), true);
      const runtimeUpdatedProvider = upsertProviderConnection({
        connection_id: records.provider.connection_id,
        name: "Registry Provider Codex",
        agent_runtime: "codex",
        provider: "openai",
        protocol: "codex-appserver",
        base_url: "https://api.openai.com",
        models: ["gpt-5.2-codex"],
        default_model: "gpt-5.2-codex",
        credential_source: "environment",
        credential_env: "OPENAI_API_KEY",
        status: "active",
        metadata: { roundtrip: "runtime-protocol" },
      });
      assert.equal(runtimeUpdatedProvider.agent_runtime, "codex");
      assert.equal(runtimeUpdatedProvider.protocol, "codex-appserver");
      const runtimeRoundTrip = getProviderConnection(records.provider.connection_id);
      assert.equal(runtimeRoundTrip?.agent_runtime, "codex");
      assert.equal(runtimeRoundTrip?.protocol, "codex-appserver");
    });
  } finally {
    restore(previousSecretKey, "MY_MATE_PROVIDER_SECRET_KEY");
    setJsonStorageBackend(previousBackend); restore(previousSqlitePath, "MY_MATE_SQLITE_PATH"); restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND"); restore(previousHelperRuntime, "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME"); overrideDataDir(previousDataDir); fs.rmSync(root, { recursive: true, force: true });
  }
});

test("relational-primary creates and rotates managed Provider credentials atomically", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-provider-credential-primary-"));
  const previousBackend = getJsonStorageBackend(); const previousDataDir = DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH; const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND; const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME; const previousSecretKey = process.env.MY_MATE_PROVIDER_SECRET_KEY;
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root; process.env.MY_MATE_SQLITE_PATH = databasePath; process.env.MY_MATE_STORAGE_BACKEND = "sqlite"; process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    process.env.MY_MATE_PROVIDER_SECRET_KEY = "registry-primary-provider-secret-key-at-least-32";
    overrideDataDir(root); setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    ensureWorkspace({ workspaceId: "default", name: "Default", createdBy: "test" });
    runWithSystemWorkspaceContext("default", () => upsertProviderConnection({ connection_id: "cutover-seed", name: "Cutover seed", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://seed.example", models: ["seed-model"], default_model: "seed-model", credential_source: "environment", credential_env: "GLM_API_KEY", status: "active", metadata: {} }));
    runRelationalCutover({ databasePath, dataDir: root, domains: ["registry"], targetPhase: "relational_primary", updatedBy: "provider-credential-test", runtimeCapabilities: { registry: { reader: true, writer: true, isActive: ({ database }) => isRegistryRelationalPrimaryAdapterActive({ database }) } } });

    const request = { connection_id: "managed-primary", name: "Managed primary", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible" as const, base_url: "https://managed.example", models: ["managed-model"], default_model: "managed-model", credential_source: "managed" as const, credential_env: "GLM_API_KEY", status: "active" as const, metadata: {} };
    const created = runWithSystemWorkspaceContext("default", () => upsertProviderConnection({ ...request, api_key: "initial-managed-secret" }));
    assert.equal(getProviderConnection(created.connection_id)?.connection_id, created.connection_id);
    assert.equal(getManagedProviderCredential(created.connection_id), "initial-managed-secret");
    runWithSystemWorkspaceContext("default", () => upsertProviderConnection({ ...request, api_key: "rotated-managed-secret" }));
    assert.equal(getManagedProviderCredential(created.connection_id), "rotated-managed-secret");

    const database = openRelationalDatabase(databasePath);
    try {
      database.exec("CREATE TRIGGER reject_managed_provider_envelope BEFORE INSERT ON provider_secret_envelopes WHEN NEW.connection_id = 'managed-primary-rollback' BEGIN SELECT RAISE(ABORT, 'injected managed credential failure'); END");
    } finally { database.close(); }
    assert.throws(
      () => runWithSystemWorkspaceContext("default", () => upsertProviderConnection({ ...request, connection_id: "managed-primary-rollback", api_key: "rollback-managed-secret" })),
      /injected managed credential failure/u,
    );
    assert.equal(getProviderConnection("managed-primary-rollback"), null);
    const verificationDatabase = openRelationalDatabase(databasePath);
    try {
      assert.equal(Number((verificationDatabase.prepare("SELECT count(*) AS count FROM provider_secret_envelopes WHERE connection_id=?").get("managed-primary-rollback") as { count: number }).count), 0);
    } finally { verificationDatabase.close(); }
  } finally {
    restore(previousSecretKey, "MY_MATE_PROVIDER_SECRET_KEY");
    setJsonStorageBackend(previousBackend); restore(previousSqlitePath, "MY_MATE_SQLITE_PATH"); restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND"); restore(previousHelperRuntime, "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME"); overrideDataDir(previousDataDir); fs.rmSync(root, { recursive: true, force: true });
  }
});
