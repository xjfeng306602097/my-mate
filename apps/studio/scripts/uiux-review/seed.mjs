// Seeds an isolated Control Plane data dir for the UI/UX review: one workspace,
// a verified Provider Connection pointing at the local review provider, and a
// Main Agent plus Researcher / Writer / Reviewer.
import fs from "node:fs";
import path from "node:path";

const dataDir = process.env.MY_MATE_DATA_DIR;
if (!dataDir) throw new Error("MY_MATE_DATA_DIR is required");
fs.mkdirSync(dataDir, { recursive: true });
process.env.MY_MATE_SQLITE_PATH ||= path.join(dataDir, "_storage", "control-plane.sqlite3");
process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
// MY_MATE_SEED_FROM_SOURCE=1 imports the Control Plane sources (run with
// `node --import tsx`) so no build is needed; otherwise the built dist is used.
const fromSource = process.env.MY_MATE_SEED_FROM_SOURCE === "1";
const dist = new URL(`../../../../services/control-plane/${fromSource ? "src" : "dist/src"}`, import.meta.url).href;
const ext = fromSource ? ".ts" : ".js";
const port = Number(process.env.REVIEW_PROVIDER_PORT || 4741);
const model = "review-model-1";
const [config, storage, workspaces, requestSecurity, providers, agents] = await Promise.all([
  import(`${dist}/config${ext}`), import(`${dist}/storage-backend${ext}`), import(`${dist}/workspace-store${ext}`),
  import(`${dist}/request-security${ext}`), import(`${dist}/provider-connection-store${ext}`), import(`${dist}/agent-runtime-store${ext}`),
]);
config.overrideDataDir(dataDir);
storage.setJsonStorageBackend(storage.createJsonStorageBackend("sqlite"));
const workspaceId = "default";
requestSecurity.runWithSystemWorkspaceContext(workspaceId, () => {
  workspaces.ensureWorkspace({ workspaceId, name: "Runwise", createdBy: "uiux-review" });
  const connection = providers.upsertProviderConnection({
    connection_id: "review-provider", name: "Review Provider", agent_runtime: "glm", provider: "fixture",
    protocol: "openai-compatible", base_url: `http://127.0.0.1:${port}/v1`, models: [model], default_model: model,
    credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "review-only-not-a-secret", status: "active",
    metadata: { network_scope: "loopback" },
  });
  providers.recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "Local review provider.", duration_ms: 12, model,
  });
  const roster = {
    "default-agent": { name: "Main Agent", role: "orchestrator", tools: ["dag_propose"], tags: [] },
    "researcher": { name: "Researcher", role: "worker", tools: [], tags: ["research"] },
    "writer": { name: "Writer", role: "worker", tools: [], tags: ["writing"] },
    "reviewer": { name: "Reviewer", role: "reviewer", tools: [], tags: ["review"] },
  };
  for (const [agentId, spec] of Object.entries(roster)) {
    agents.upsertAgentDefinition({
      workspaceId, agentId, name: spec.name, createdBy: "uiux-review",
      version: {
        role: spec.role,
        model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model, allow_runtime_override: false },
        capability_policy: { capability_tags: spec.tags, allow_delegation: spec.role === "orchestrator", input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] },
        tool_policy: { allowed_tools: spec.tools, denied_tools: [], max_tool_rounds: 4 },
        workspace_policy: { read: true, write: spec.role !== "reviewer", allowed_project_ids: [] },
      },
    });
    agents.createAgentBindingSnapshot({ workspaceId, agentId });
  }
});
console.log(JSON.stringify({ ok: true, dataDir, port, model }));
